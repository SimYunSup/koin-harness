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
const PROVIDER_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const PROVIDER_PROJECTS = {
  cloudflare: { web: 'koin-web', api: 'koin-api' },
  sentry: new Set(['koin-united-prod', 'koin-united-preview']),
};
const PROVIDER_HEADINGS = new Set([
  '## Cloudflare Workers Issues · koin-web',
  '## Cloudflare Workers Issues · koin-api',
  '## Sentry · koin-united-prod',
  '## Sentry · koin-united-preview',
]);
const PROVIDER_ISSUE_STATE = `query($owner:String!,$repo:String!,$number:Int!) {
  repository(owner:$owner,name:$repo) {
    issue(number:$number) {
      timelineItems(last:100,itemTypes:REOPENED_EVENT) {
        nodes { ... on ReopenedEvent { createdAt } }
        pageInfo { hasPreviousPage }
      }
      closedByPullRequestsReferences(first:100,includeClosedPrs:true) {
        nodes { state }
        pageInfo { hasNextPage }
      }
    }
  }
}`;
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

function appPatch(patch, app) {
  if (!['web', 'api'].includes(app)) errors('Only web or api fixes are permitted');
  const prefix = `apps/${app}/`;
  const manifest = validateManifest(
    JSON.parse(patch),
    (name) => webPolicy(name) && name.startsWith(prefix) && (requestSourcePath(name) || requestRegressionPath(name)),
  );
  if (
    !manifest.files.some((file) => file.path.startsWith(`${prefix}src/`) && requestSourcePath(file.path)) ||
    !manifest.files.some((file) => requestRegressionPath(file.path) && file.before === null && file.content !== null) ||
    manifest.files.some((file) => requestRegressionPath(file.path) && (file.before !== null || file.content === null))
  )
    errors(`${app} source and a new native fail-to-pass regression are required`);
  return manifest;
}

export function webPatch(patch) {
  return appPatch(patch, 'web');
}

/**
 * A fix written in a scratch checkout of `baseSha` as patch bytes: only the selected app's
 * source and native regression paths are collected (tracked edits, deletions and new unignored files).
 */
export async function collectWebPatch(worktree, baseSha, app = 'web') {
  if (!SHA.test(baseSha)) errors('A pinned base SHA is required');
  if (!['web', 'api'].includes(app)) errors('Only web or api fixes are permitted');
  const scope = [
    '--',
    `apps/${app}/src`,
    `apps/${app}/test`,
    ...(app === 'api' ? ['apps/api/tests', 'apps/api/scripts'] : []),
  ];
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
  appPatch(patch, app);
  return patch;
}

export function checkedPatch(baseSha, patch, verified, proof, app = 'web') {
  if (
    !SHA.test(baseSha) ||
    !patch.equals(verified) ||
    proof?.baseSha !== baseSha ||
    proof.sha256 !== hash(verified) ||
    JSON.stringify(proof.checks) !== JSON.stringify(REQUEST_CHECKS)
  )
    errors('Independent verifier receipt does not match the candidate');
  return appPatch(verified, app);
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
  const base = objectSha(api('GET', `repos/${UPSTREAM}/git/ref/heads/${BASE}`)?.object?.sha);
  if (report.appSha !== base) errors('Evidence does not match the current develop commit');
  return base;
}

/** The immutable scheduler receipt is metadata only; never trust it as issue text or verification proof. */
export function providerReport(report) {
  if (
    !report ||
    Object.keys(report).sort().join(',') !== 'app,appSha,bodySha256,kind,number,project,source' ||
    report.kind !== 'provider-issue' ||
    !SHA.test(report.appSha ?? '') ||
    !Number.isSafeInteger(report.number) ||
    report.number < 1 ||
    !/^[a-f0-9]{64}$/.test(report.bodySha256 ?? '') ||
    !['web', 'api'].includes(report.app) ||
    !['cloudflare', 'sentry'].includes(report.source) ||
    (report.source === 'cloudflare'
      ? report.project !== PROVIDER_PROJECTS.cloudflare[report.app]
      : report.app !== 'web' || !PROVIDER_PROJECTS.sentry.has(report.project))
  )
    errors('Invalid provider issue receipt');
  return { branch: `fix/provider-issue-${report.number}`, app: report.app };
}

function providerIssue(api, report) {
  const issue = api('GET', `repos/${UPSTREAM}/issues/${report.number}`);
  const heading =
    report.source === 'cloudflare'
      ? `## Cloudflare Workers Issues · ${report.project}`
      : `## Sentry · ${report.project}`;
  const body = issue?.body;
  const headings = typeof body === 'string' ? body.split(/\r?\n/).filter((line) => PROVIDER_HEADINGS.has(line)) : [];
  if (
    issue?.number !== report.number ||
    issue.pull_request ||
    issue.state !== 'open' ||
    issue.user?.login !== ACCOUNT ||
    !Array.isArray(issue.assignees) ||
    issue.assignees.length ||
    typeof body !== 'string' ||
    hash(body) !== report.bodySha256 ||
    headings.length !== 1 ||
    headings[0] !== heading
  )
    errors('Provider issue does not match the open, unassigned bot issue and exact receipt');
  const [owner, repo] = UPSTREAM.split('/');
  const response = api('POST', 'graphql', {
    query: PROVIDER_ISSUE_STATE,
    variables: { owner, repo, number: report.number },
  });
  const state = response?.data?.repository?.issue;
  const timeline = state?.timelineItems;
  const linked = state?.closedByPullRequestsReferences;
  if (
    (response?.errors !== undefined && (!Array.isArray(response.errors) || response.errors.length > 0)) ||
    !Array.isArray(timeline?.nodes) ||
    timeline.pageInfo?.hasPreviousPage !== false ||
    !Array.isArray(linked?.nodes) ||
    linked.pageInfo?.hasNextPage !== false ||
    linked.nodes.some((pull) => !pull || !['CLOSED', 'OPEN', 'MERGED'].includes(pull.state))
  )
    errors('Provider issue history or linked pull requests could not be verified');
  if (linked.nodes.some((pull) => pull.state !== 'CLOSED'))
    errors('Provider issue already has an active or merged linked fix');
  const timestamps = [issue.created_at, ...timeline.nodes.map((event) => event?.createdAt)].map(Date.parse);
  const now = Date.now();
  if (
    timestamps.some((time) => !Number.isFinite(time) || time > now) ||
    now - Math.max(...timestamps) < PROVIDER_AGE_MS
  )
    errors('Provider issue has not remained open for fourteen days');
}

function providerPriorPull(api, candidate) {
  const head = encodeURIComponent(`${ACCOUNT}:${candidate.branch}`);
  const pulls = api('GET', `repos/${UPSTREAM}/pulls?state=all&head=${head}&per_page=100`);
  if (!Array.isArray(pulls) || pulls.length >= 100 || pulls.some((pull) => !pull || !Number.isSafeInteger(pull.number)))
    errors('Prior provider fix pull requests could not be verified');
  if (pulls.length) errors('A fix pull request already used the provider issue branch');
}

export function publishStageFix({ api, verify, report, patch, issue, index }) {
  const candidate = stageCandidate(report, index);
  webPatch(patch);
  checkPublisher(api);
  findingIssue(api, issue, candidate);
  const upstream = `repos/${UPSTREAM}`;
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
  return publishVerifiedTree(
    api,
    candidate,
    issue,
    baseSha,
    treeBase,
    manifest,
    pullRequestText(candidate, issue, baseSha, proof.checks),
  );
}

function publishVerifiedTree(api, candidate, issue, baseSha, treeBase, manifest, { title, body }, recheck) {
  const upstream = `repos/${UPSTREAM}`;
  const repository = `repos/${FORK}`;
  const tree = manifest.files.map((file) => ({
    path: file.path,
    mode: '100644',
    type: 'blob',
    ...(file.content === null ? { sha: null } : { content: file.content }),
  }));
  const resultTree = objectSha(api('POST', `${repository}/git/trees`, { base_tree: treeBase, tree }).sha);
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
    if (recheck) errors('Provider fix branch already exists; refusing to overwrite it');
    const current = objectSha(api('GET', `${repository}/git/ref/heads/${candidate.branch}`).object.sha);
    const commit = api('GET', `${repository}/git/commits/${current}`);
    if (commit.tree?.sha !== resultTree || commit.parents?.length !== 1 || commit.parents[0].sha !== baseSha)
      errors('Refusing to overwrite an existing fork branch');
  }
  if (api('GET', `${upstream}/git/ref/heads/${BASE}`).object.sha !== baseSha)
    errors('Develop changed before publication');
  recheck?.();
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

/** Publish only independently verified bytes against the still-current pinned develop tree. */
export function publishProviderFix({ api, verify, report, patch }) {
  const candidate = providerReport(report);
  appPatch(patch, candidate.app);
  checkPublisher(api);
  providerIssue(api, report);
  providerPriorPull(api, candidate);
  const upstream = `repos/${UPSTREAM}`;
  const baseSha = verifiedBase(api, report);
  const { verified, proof } = verify(baseSha, patch);
  const manifest = checkedPatch(baseSha, patch, verified, proof, candidate.app);
  const treeBase = objectSha(api('GET', `${upstream}/git/commits/${baseSha}`)?.tree?.sha);
  if (api('GET', `${upstream}/git/ref/heads/${BASE}`)?.object?.sha !== baseSha)
    errors('Develop changed during verification');
  providerIssue(api, report);
  providerPriorPull(api, candidate);
  const title = `fix(${candidate.app}): 제공자 오류 이슈 #${report.number} 수정`;
  const body = [
    `Fixes #${report.number}`,
    '',
    `제공자 오류 이슈 #${report.number}의 수정 사항과 새 네이티브 회귀 테스트를 포함한다.`,
    `독립 검증기가 \`${BASE}\` \`${baseSha}\`에서 확인한 항목:`,
    ...proof.checks.map((check) => `- [x] ${check}`),
    '',
    '자동 병합하지 않는다. 사람이 리뷰한 뒤 병합한다.',
  ].join('\n');
  return publishVerifiedTree(api, candidate, report.number, baseSha, treeBase, manifest, { title, body }, () => {
    providerIssue(api, report);
    providerPriorPull(api, candidate);
  });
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
  const provider = report?.kind === 'provider-issue';
  const candidate = provider ? providerReport(report) : stageCandidate(report, index);
  checkPublisher(api);
  if (provider) {
    providerIssue(api, report);
    providerPriorPull(api, candidate);
    appPatch(patch, candidate.app);
  } else {
    findingIssue(api, issue, candidate);
    webPatch(patch);
    // An existing PR for this Stage finding ends the attempt before costly verification.
    const existing = existingPull(api, candidate);
    if (existing) return { status: 'already-reported', url: existing.html_url };
  }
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
    checkedPatch(baseSha, patch, verified, proof, candidate.app);
    const options = {
      api,
      report,
      patch,
      verify: (current) => {
        if (current !== baseSha) errors('Develop changed after verification');
        return { verified, proof };
      },
    };
    return provider ? publishProviderFix(options) : publishStageFix({ ...options, issue, index });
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
  'Usage: stage-gh-pr.mjs --check-auth | --collect --checkout PATH --base SHA --patch OUT [--app web|api] | --publish --checkout PATH --report JSON --patch JSON [--candidate INDEX --issue N (Stage only)]';

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      checkout: { type: 'string' },
      report: { type: 'string' },
      patch: { type: 'string' },
      issue: { type: 'string' },
      candidate: { type: 'string' },
      base: { type: 'string' },
      app: { type: 'string' },
      publish: { type: 'boolean' },
      collect: { type: 'boolean' },
      'check-auth': { type: 'boolean' },
    },
  });
  const given = Object.keys(values).sort().join(',');
  if (given === 'check-auth') console.log(JSON.stringify(checkPublisher(ghClient())));
  else if (['base,checkout,collect,patch', 'app,base,checkout,collect,patch'].includes(given)) {
    const patch = await collectWebPatch(await realpath(values.checkout), values.base, values.app);
    await writeFile(values.patch, patch, { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ status: 'collected', files: JSON.parse(patch).files.map((file) => file.path) }));
  } else if (
    [
      'checkout,patch,publish,report',
      'checkout,issue,patch,publish,report',
      'candidate,checkout,issue,patch,publish,report',
    ].includes(given)
  ) {
    const report = JSON.parse(await inputFile(values.report, 2 * 1024 * 1024));
    if (
      report?.kind === 'provider-issue'
        ? given !== 'checkout,patch,publish,report'
        : given === 'checkout,patch,publish,report'
    )
      errors(USAGE);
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
