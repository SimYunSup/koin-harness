import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  pullRequestPolicy,
  REQUEST_CHECKS,
  REQUEST_SCOPE,
  requestRegressionPath,
  requestSourcePath,
  SHA,
} from './common.mjs';
import { validateManifest } from './patch.mjs';

export const ACCOUNT = 'whatever-thinking-ai';
const UPSTREAM = 'BCSDLab/BCSD_united';
const FORK = `${ACCOUNT}/BCSD_united`;
const BASE = 'develop';
const TARGET = 'https://stage.koreatech.in';
const VERIFY = fileURLToPath(new URL('./verify.mjs', import.meta.url));
const MARKER = 'koin-stage-qa:';
const ISSUE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const LINKED_PULLS = `query($owner:String!,$repo:String!,$number:Int!) {
  repository(owner:$owner,name:$repo) {
    issue(number:$number) {
      closedByPullRequestsReferences(first:100,includeClosedPrs:true) {
        nodes { state }
        pageInfo { hasNextPage }
      }
    }
  }
}`;
// Korean pull-request summaries per finding signature; `{view}` is the explorer's normalized route shape.
const SUMMARIES = {
  'anonymous-protected-screen': '비로그인 사용자가 {view} 화면을 열지 못하게 한다',
  'rendered-error-boundary': '{view} 화면에 오류 화면이 표시되지 않게 한다',
  'uncaught-error-reported': '{view} 화면에서 처리되지 않은 오류가 나지 않게 한다',
  'horizontal-page-overflow': '{view} 화면이 가로로 넘치지 않게 한다',
  'intent-destination-mismatch': '{view} 화면의 메뉴가 의도한 화면으로 이동하게 한다',
  'navigation-did-not-complete': '{view} 화면의 이동이 끝나게 한다',
  'announced-control-state-unchanged': '{view} 화면 컨트롤의 상태가 조작대로 바뀌게 한다',
};
const hash = (value) => createHash('sha256').update(value).digest('hex');
const webPolicy = pullRequestPolicy(REQUEST_SCOPE);
const errors = (message) => {
  throw new Error(message);
};

const TERMINATIONS = new Set([
  'step-budget',
  'candidate-budget',
  'entries-complete',
  'planner-stopped',
  'planner-rejected',
  'no-controls',
  'policy-blocked',
  'timeout',
]);

/** The Stage issue publisher's key: one issue and one fix branch per signature and view. */
export const findingKey = (signature, view) => hash(`${signature}\n${view}`).slice(0, 16);

/**
 * One report holds a bounded list of candidates; pick the replayed one at `index` (default: first replayed).
 * Signed-in reports carry the same normalized fields and no account data, so they are eligible too;
 * a missing login guard can only be observed anonymously.
 */
export function stageCandidate(report, index) {
  const candidates = Array.isArray(report?.candidates) ? report.candidates : [];
  const position = index ?? candidates.findIndex((item) => item?.status === 'reproduced' && item.replay === 'matched');
  const candidate = candidates[position];
  if (
    report?.target !== TARGET ||
    report.environment !== 'stage' ||
    !['anonymous', 'authenticated'].includes(report.access) ||
    !['mobile', 'desktop'].includes(report.viewport) ||
    !SHA.test(report.harnessSha ?? '') ||
    !SHA.test(report.appSha ?? '') ||
    report.status !== 'reproduced' ||
    !TERMINATIONS.has(report.termination) ||
    candidates.length < 1 ||
    candidates.length > 40 ||
    candidate?.status !== 'reproduced' ||
    candidate.replay !== 'matched' ||
    !Object.hasOwn(SUMMARIES, candidate.signature) ||
    (candidate.signature === 'anonymous-protected-screen' && report.access !== 'anonymous') ||
    typeof candidate.view !== 'string' ||
    !/^\/(?:[a-z0-9:/-]{0,150})$/.test(candidate.view) ||
    ![null, 'password-change-form', 'search-field', 'login-form', 'expanded', 'collapsed', 'selected'].includes(
      candidate.expected,
    )
  )
    errors('Only a replayed, normalized Stage finding is eligible');
  const { signature, view, expected } = candidate;
  const key = findingKey(signature, view);
  return {
    signature,
    view,
    expected,
    access: report.access,
    viewport: report.viewport,
    key,
    branch: `fix/stage-qa-${key}`,
  };
}

export function webPatch(patch) {
  const manifest = validateManifest(
    JSON.parse(patch),
    (name) =>
      webPolicy(name) &&
      ((name.startsWith('apps/web/src/') && requestSourcePath(name)) ||
        (name.startsWith('apps/web/test/') && requestRegressionPath(name))),
  );
  if (
    !manifest.files.some((file) => requestSourcePath(file.path)) ||
    !manifest.files.some((file) => requestRegressionPath(file.path) && file.before === null && file.content !== null) ||
    manifest.files.some((file) => requestRegressionPath(file.path) && (file.before !== null || file.content === null))
  )
    errors('Web source and a new native fail-to-pass regression are required');
  return manifest;
}

/**
 * A fix written in a scratch checkout of `baseSha` as patch bytes: only web source and web test
 * paths are collected (tracked edits, deletions and new unignored files), then held to `webPatch`.
 */
export async function collectWebPatch(worktree, baseSha) {
  if (!SHA.test(baseSha)) errors('A pinned base SHA is required');
  const scope = ['--', 'apps/web/src', 'apps/web/test'];
  const git = (...args) => spawnSync('git', ['-C', worktree, ...args], { maxBuffer: 20 * 1024 * 1024 });
  const list = (...args) => {
    const result = git(...args);
    if (result.error || result.status !== 0) errors('Unable to list the fix');
    return result.stdout.toString().split('\0').filter(Boolean);
  };
  const names = new Set([
    ...list('diff', '--name-only', '-z', baseSha, ...scope),
    ...list('ls-files', '--others', '--exclude-standard', '-z', ...scope),
  ]);
  const files = [];
  for (const name of [...names].sort()) {
    const base = git('show', `${baseSha}:${name}`);
    const target = path.join(worktree, name);
    const stat = await lstat(target).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (stat && !stat.isFile()) errors(`Only regular files can be collected: ${name}`);
    files.push({
      path: name,
      before: base.status === 0 ? hash(base.stdout) : null,
      content: stat ? await readFile(target, 'utf8') : null,
    });
  }
  const patch = Buffer.from(JSON.stringify({ version: 1, files }));
  webPatch(patch);
  return patch;
}

export function checkedPatch(baseSha, patch, verified, proof) {
  if (
    !SHA.test(baseSha) ||
    !patch.equals(verified) ||
    proof?.baseSha !== baseSha ||
    proof.sha256 !== hash(verified) ||
    JSON.stringify(proof.checks) !== JSON.stringify(REQUEST_CHECKS)
  )
    errors('Independent verifier receipt does not match the candidate');
  return webPatch(verified);
}

/** Title and body of the fix PR; the body closes the bot's Stage issue. */
export function pullRequestText(candidate, issue, baseSha, checks) {
  const access = candidate.access === 'anonymous' ? '비로그인' : '로그인';
  return {
    title: `fix(web): ${SUMMARIES[candidate.signature].replace('{view}', candidate.view)} (fixes #${issue})`,
    body: [
      `Fixes #${issue}`,
      '',
      `Stage 자동 탐색이 ${access} ${candidate.viewport} 브라우저에서 찾은 \`${candidate.signature}\`(\`${candidate.view}\`)를 고친다. 새 브라우저에서 같은 조작을 다시 실행해 같은 결과를 확인했다.`,
      '',
      `독립 검증기가 \`${BASE}\` \`${baseSha}\`에서 확인한 항목:`,
      ...checks.map((check) => `- [x] ${check}`),
      '',
      '자동 병합하지 않는다. 사람이 리뷰한 뒤 병합한다.',
    ].join('\n'),
  };
}

function objectSha(value) {
  if (!SHA.test(value ?? '')) errors('GitHub did not return a valid object SHA');
  return value;
}

function checkPublisher(api) {
  const login = api('GET', 'user')?.login;
  if (login !== ACCOUNT) errors('GitHub CLI is not authenticated as the fix bot');
  const fork = api('GET', `repos/${FORK}`);
  if (fork?.full_name !== FORK || fork.parent?.full_name !== UPSTREAM || fork.permissions?.push !== true)
    errors('Expected writable bot fork of the fixed upstream');
  return { login, fork: FORK, upstream: UPSTREAM, base: BASE };
}

/** The fix must close the open issue the bot filed for this exact finding. */
function findingIssue(api, number, candidate) {
  if (!Number.isSafeInteger(number) || number < 1) errors('A Stage issue number is required');
  const issue = api('GET', `repos/${UPSTREAM}/issues/${number}`);
  if (
    issue?.number !== number ||
    issue.pull_request ||
    issue.state !== 'open' ||
    issue.user?.login !== ACCOUNT ||
    !String(issue.body ?? '').includes(`<!-- ${MARKER}${candidate.key} -->`)
  )
    errors('The issue is not the open Stage issue for this finding');
  const created = Date.parse(issue.created_at);
  if (!Number.isFinite(created) || Date.now() - created < ISSUE_AGE_MS)
    errors('The Stage issue has not been open for seven days since creation');
  if (!Array.isArray(issue.assignees) || issue.assignees.length)
    errors('The Stage issue is assigned or its assignment could not be verified');
}

function requireNoLinkedFix(api, number) {
  const [owner, repo] = UPSTREAM.split('/');
  const response = api('POST', 'graphql', { query: LINKED_PULLS, variables: { owner, repo, number } });
  const pulls = response?.data?.repository?.issue?.closedByPullRequestsReferences;
  if (
    response?.errors?.length ||
    !Array.isArray(pulls?.nodes) ||
    pulls.pageInfo?.hasNextPage !== false ||
    pulls.nodes.some((pull) => pull?.state !== 'CLOSED')
  )
    errors('The Stage issue has a linked fix or its linked pull requests could not be verified');
}

function existingPull(api, candidate) {
  const head = encodeURIComponent(`${ACCOUNT}:${candidate.branch}`);
  return api('GET', `repos/${UPSTREAM}/pulls?state=all&head=${head}&base=${BASE}`)[0];
}

function verifiedBase(api, report) {
  const base = objectSha(api('GET', `repos/${UPSTREAM}/git/ref/heads/${BASE}`).object.sha);
  if (report.appSha !== base) errors('Stage evidence does not match the current develop commit');
  return base;
}

export function publishStageFix({ api, verify, report, patch, issue, index }) {
  const candidate = stageCandidate(report, index);
  webPatch(patch);
  checkPublisher(api);
  findingIssue(api, issue, candidate);
  const upstream = `repos/${UPSTREAM}`;
  const repository = `repos/${FORK}`;
  const existing = existingPull(api, candidate);
  if (existing) return { status: 'already-reported', url: existing.html_url };
  const baseSha = verifiedBase(api, report);
  const { verified, proof } = verify(baseSha, patch);
  const manifest = checkedPatch(baseSha, patch, verified, proof);
  const treeBase = objectSha(api('GET', `${upstream}/git/commits/${baseSha}`).tree.sha);
  if (api('GET', `${upstream}/git/ref/heads/${BASE}`).object.sha !== baseSha)
    errors('Develop changed during verification');
  findingIssue(api, issue, candidate);
  requireNoLinkedFix(api, issue);
  const tree = manifest.files.map((file) => ({
    path: file.path,
    mode: '100644',
    type: 'blob',
    ...(file.content === null ? { sha: null } : { content: file.content }),
  }));
  const resultTree = objectSha(api('POST', `${repository}/git/trees`, { base_tree: treeBase, tree }).sha);
  const { title, body } = pullRequestText(candidate, issue, baseSha, proof.checks);
  const newHead = objectSha(
    api('POST', `${repository}/git/commits`, {
      message: `${title}\n\nFixes #${issue}`,
      tree: resultTree,
      parents: [baseSha],
    }).sha,
  );
  try {
    api('POST', `${repository}/git/refs`, { ref: `refs/heads/${candidate.branch}`, sha: newHead });
  } catch (error) {
    if (error?.status !== 422) throw error;
    const current = objectSha(api('GET', `${repository}/git/ref/heads/${candidate.branch}`).object.sha);
    const commit = api('GET', `${repository}/git/commits/${current}`);
    if (commit.tree?.sha !== resultTree || commit.parents?.length !== 1 || commit.parents[0].sha !== baseSha)
      errors('Refusing to overwrite an existing fork branch');
  }
  if (api('GET', `${upstream}/git/ref/heads/${BASE}`).object.sha !== baseSha)
    errors('Develop changed before publication');
  const pr = api('POST', `${upstream}/pulls`, {
    title,
    head: `${ACCOUNT}:${candidate.branch}`,
    base: BASE,
    draft: false,
    maintainer_can_modify: false,
    body,
  });
  return { status: 'published', url: pr.html_url };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  });
  if (result.error || result.status !== 0) {
    const status = /\bHTTP (\d{3})\b/.exec(result.stderr ?? '')?.[1];
    throw Object.assign(new Error(`${path.basename(command)} failed`), { status: status ? Number(status) : undefined });
  }
  return result.stdout;
}

function ghClient() {
  const config = process.env.STAGE_QA_GH_CONFIG;
  const executable = process.env.STAGE_QA_GH_BIN ?? 'gh';
  if (!config || !path.isAbsolute(config))
    errors('Set STAGE_QA_GH_CONFIG to the dedicated account’s absolute configuration directory');
  const env = { ...process.env, GH_CONFIG_DIR: config, GH_PROMPT_DISABLED: '1' };
  for (const key of Object.keys(env))
    if (/^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GH_HOST|GH_DEBUG)$/i.test(key))
      delete env[key];
  return (method, endpoint, body) =>
    JSON.parse(
      run(
        executable,
        [
          'api',
          '--hostname',
          'github.com',
          '--method',
          method,
          endpoint,
          ...(body === undefined ? [] : ['--input', '-']),
        ],
        { env, input: body === undefined ? undefined : JSON.stringify(body) },
      ),
    );
}

// The publisher runs the verifier itself in a fresh pinned checkout. A caller or
// the editing model may supply a patch, but never a verification receipt.
async function verifiedWorktree(checkout, report, patch, issue, index) {
  const api = ghClient();
  const candidate = stageCandidate(report, index);
  checkPublisher(api);
  findingIssue(api, issue, candidate);
  webPatch(patch);
  // An existing PR for this finding ends the attempt before the costly verification.
  const existing = existingPull(api, candidate);
  if (existing) return { status: 'already-reported', url: existing.html_url };
  const root = await mkdtemp(path.join(tmpdir(), 'koin-stage-fix-'));
  const worktree = path.join(root, 'current');
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(?:GIT_|GH_|GITHUB_TOKEN$)/i.test(key)),
  );
  const git = (...args) => run('git', ['-C', checkout, ...args], { env: gitEnv });
  let made = false;
  try {
    const baseSha = verifiedBase(api, report);
    git('fetch', '--no-tags', 'https://github.com/BCSDLab/BCSD_united.git', 'refs/heads/develop');
    if (git('rev-parse', 'FETCH_HEAD').trim() !== baseSha) errors('Develop changed while preparing verification');
    git('worktree', 'add', '--detach', worktree, baseSha);
    made = true;
    for (const dir of ['error-input', 'error-patch']) await mkdir(path.join(worktree, dir));
    await writeFile(
      path.join(worktree, 'error-input/context.json'),
      JSON.stringify({ mode: 'request', baseSha, changedFiles: REQUEST_SCOPE }),
    );
    await writeFile(path.join(worktree, 'error-patch/patch.json'), patch);
    run(process.execPath, [VERIFY], {
      cwd: worktree,
      env: gitEnv,
      timeout: 60 * 60_000,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    const verified = await readFile(path.join(worktree, 'error-verified/patch.json'));
    const proof = JSON.parse(await readFile(path.join(worktree, 'error-verified/verification.json'), 'utf8'));
    checkedPatch(baseSha, patch, verified, proof);
    return publishStageFix({
      api,
      report,
      patch,
      issue,
      index,
      verify: (current) => {
        if (current !== baseSha) errors('Develop changed after verification');
        return { verified, proof };
      },
    });
  } finally {
    try {
      if (made) git('worktree', 'remove', '--force', worktree);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

async function inputFile(filename, limit) {
  const stat = await lstat(filename);
  if (!stat.isFile() || stat.size > limit) errors('Invalid repair input file');
  const bytes = await readFile(filename);
  if (bytes.length > limit) errors('Repair input exceeds the allowed size');
  return bytes;
}

const position = (value) => (value === undefined ? undefined : /^[1-9]\d{0,8}$|^0$/.test(value) ? Number(value) : NaN);

const USAGE =
  'Usage: stage-gh-pr.mjs --check-auth | --collect --checkout PATH --base SHA --patch OUT | --publish --checkout PATH --report JSON [--candidate INDEX] --patch JSON --issue N';

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      checkout: { type: 'string' },
      report: { type: 'string' },
      patch: { type: 'string' },
      issue: { type: 'string' },
      candidate: { type: 'string' },
      base: { type: 'string' },
      publish: { type: 'boolean' },
      collect: { type: 'boolean' },
      'check-auth': { type: 'boolean' },
    },
  });
  const given = Object.keys(values).sort().join(',');
  if (given === 'check-auth') console.log(JSON.stringify(checkPublisher(ghClient())));
  else if (given === 'base,checkout,collect,patch') {
    const patch = await collectWebPatch(await realpath(values.checkout), values.base);
    await writeFile(values.patch, patch, { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ status: 'collected', files: JSON.parse(patch).files.map((file) => file.path) }));
  } else if (['checkout,issue,patch,publish,report', 'candidate,checkout,issue,patch,publish,report'].includes(given)) {
    const report = JSON.parse(await inputFile(values.report, 2 * 1024 * 1024));
    const patch = await inputFile(values.patch, 2 * 1024 * 1024);
    console.log(
      JSON.stringify(
        await verifiedWorktree(
          await realpath(values.checkout),
          report,
          patch,
          position(values.issue),
          position(values.candidate),
        ),
      ),
    );
  } else errors(USAGE);
}
