import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ACCOUNT,
  checkedPatch,
  collectWebPatch,
  findingKey,
  publishStageFix,
  stageCandidate,
  webPatch,
} from './stage-gh-pr.mjs';
import { REQUEST_CHECKS } from './common.mjs';

const sha = (c) => c.repeat(40);
const upstream = 'repos/BCSDLab/BCSD_united';
const fork = `repos/${ACCOUNT}/BCSD_united`;
const report = {
  target: 'https://stage.koreatech.in',
  environment: 'stage',
  access: 'anonymous',
  viewport: 'mobile',
  harnessSha: sha('5'),
  appSha: sha('1'),
  status: 'reproduced',
  termination: 'step-budget',
  candidates: [
    {
      status: 'reproduced',
      replay: 'matched',
      signature: 'intent-destination-mismatch',
      view: '/auth/modifyinfo',
      expected: 'password-change-form',
    },
  ],
};
const patch = Buffer.from(
  JSON.stringify({
    version: 1,
    files: [
      {
        path: 'apps/web/src/routes/setting.index.tsx',
        before: 'e'.repeat(64),
        content: 'export const changed = true;\n',
      },
      { path: 'apps/web/test/setting.test.ts', before: null, content: 'test("changed", () => {});\n' },
    ],
  }),
);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ISSUE = 184;
const DAY_MS = 24 * 60 * 60 * 1000;
const issueFor = (candidate, changes = {}) => ({
  number: ISSUE,
  state: 'open',
  user: { login: ACCOUNT },
  created_at: new Date(Date.now() - 8 * DAY_MS).toISOString(),
  assignees: [],
  body: `Stage 탐색\n\n<!-- koin-stage-qa:${findingKey(candidate.signature, candidate.view)} -->`,
  ...changes,
});
function remote({
  login = ACCOUNT,
  changed = false,
  existing = false,
  conflict = false,
  issue = {},
  linked = [],
} = {}) {
  const writes = [];
  let refs = 0;
  const branch = stageCandidate(report).branch;
  const api = (method, endpoint, body) => {
    if (method === 'GET') {
      if (endpoint === 'user') return { login };
      if (endpoint === `${upstream}/issues/${ISSUE}`) return issueFor(report.candidates[0], issue);
      if (endpoint === fork)
        return {
          full_name: `${ACCOUNT}/BCSD_united`,
          parent: { full_name: 'BCSDLab/BCSD_united' },
          permissions: { push: true },
        };
      if (endpoint === `${upstream}/git/ref/heads/develop`)
        return { object: { sha: sha(changed && refs++ ? '0' : '1') } };
      if (endpoint.startsWith(`${upstream}/pulls?`))
        return existing ? [{ html_url: 'https://github.com/BCSDLab/BCSD_united/pull/10' }] : [];
      if (endpoint === `${upstream}/git/commits/${sha('1')}`) return { tree: { sha: sha('2') } };
      if (conflict && endpoint === `${fork}/git/ref/heads/${branch}`) return { object: { sha: sha('8') } };
      if (conflict && endpoint === `${fork}/git/commits/${sha('8')}`)
        return { tree: { sha: sha('9') }, parents: [{ sha: sha('1') }] };
    }
    if (method === 'POST' && endpoint === 'graphql')
      return {
        data: {
          repository: {
            issue: {
              closedByPullRequestsReferences: {
                nodes: linked.map((state) => ({ state })),
                pageInfo: { hasNextPage: false },
              },
            },
          },
        },
      };
    writes.push({ method, endpoint, body });
    if (endpoint === `${fork}/git/trees`) return { sha: sha('3') };
    if (endpoint === `${fork}/git/commits`) return { sha: sha('4') };
    if (endpoint === `${fork}/git/refs`) {
      if (conflict) throw Object.assign(new Error('existing'), { status: 422 });
      return {};
    }
    if (endpoint === `${upstream}/pulls`) return { html_url: 'https://github.com/BCSDLab/BCSD_united/pull/99' };
    assert.fail(`Unexpected ${method} ${endpoint}`);
  };
  return { api, writes, branch };
}
const verify = (baseSha, bytes) => ({
  verified: bytes,
  proof: { baseSha, sha256: digest(bytes), checks: REQUEST_CHECKS },
});

test('Stage candidates and patch bytes must stay in replayed web-only scope', () => {
  assert.throws(() => stageCandidate({ ...report, status: 'suspected' }), /replayed/);
  assert.throws(() => stageCandidate({ ...report, target: 'https://koreatech.in' }), /replayed/);
  const suspected = { ...report.candidates[0], status: 'suspected', replay: 'diverged', view: '/bus' };
  const mixed = { ...report, candidates: [suspected, report.candidates[0]] };
  assert.equal(stageCandidate(mixed).view, '/auth/modifyinfo', 'the first replayed candidate is chosen');
  assert.throws(() => stageCandidate(mixed, 0), /replayed/, 'an unreplayed candidate is never eligible');
  assert.notEqual(
    stageCandidate(mixed).branch,
    stageCandidate({ ...mixed, candidates: [{ ...suspected, status: 'reproduced', replay: 'matched' }] }).branch,
  );
  const changed = JSON.parse(patch);
  changed.files[0].path = 'apps/api/src/index.ts';
  assert.throws(() => webPatch(Buffer.from(JSON.stringify(changed))), /forbidden/);
  changed.files[0].path = 'apps/web/src/routes/setting.index.tsx';
  changed.files[1].before = '0'.repeat(64);
  assert.throws(() => webPatch(Buffer.from(JSON.stringify(changed))), /new native/);
  assert.throws(
    () => checkedPatch(sha('1'), patch, Buffer.concat([patch, Buffer.from(' ')]), verify(sha('1'), patch).proof),
    /receipt/,
  );
});

test('missing or stale Stage evidence never starts verification or writes a PR', () => {
  for (const appSha of [undefined, sha('3')]) {
    const server = remote();
    assert.throws(
      () =>
        publishStageFix({
          ...server,
          report: { ...report, appSha },
          patch,
          issue: ISSUE,
          verify: () => assert.fail('stale evidence reached verification'),
        }),
      /replayed|does not match the current develop/,
    );
    assert.deepEqual(server.writes, []);
  }
});

test('a sweep report yields its chosen finding; a missing login guard is only an anonymous finding', () => {
  const guard = {
    status: 'reproduced',
    replay: 'matched',
    signature: 'anonymous-protected-screen',
    view: '/clubs/edit/:page',
    expected: null,
  };
  const overflow = { ...guard, signature: 'horizontal-page-overflow', view: '/store/:page/reviews' };
  const sweep = { ...report, termination: 'entries-complete', candidates: [overflow, guard] };
  const chosen = stageCandidate(sweep, 1);
  assert.equal(chosen.signature, 'anonymous-protected-screen');
  assert.equal(chosen.branch, `fix/stage-qa-${findingKey('anonymous-protected-screen', '/clubs/edit/:page')}`);
  assert.equal(
    stageCandidate({ ...sweep, viewport: 'desktop' }, 1).branch,
    chosen.branch,
    'both viewports share one fix branch, like the issue',
  );
  assert.equal(stageCandidate({ ...sweep, access: 'authenticated' }, 0).access, 'authenticated');
  assert.throws(() => stageCandidate({ ...sweep, access: 'authenticated' }, 1), /replayed/);
  assert.throws(() => stageCandidate({ ...sweep, access: 'guest' }, 0), /replayed/);
});

test('the PR must close the open bot issue of the same finding', () => {
  for (const issue of [
    { state: 'closed' },
    { user: { login: 'SimYunSup' } },
    { body: '<!-- koin-stage-qa:0000000000000000 -->' },
    { pull_request: {} },
    { created_at: new Date(Date.now() - 6 * DAY_MS).toISOString() },
    { created_at: 'unknown' },
    { assignees: [{ login: 'SimYunSup' }] },
    { assignees: undefined },
  ]) {
    const server = remote({ issue });
    assert.throws(() => publishStageFix({ ...server, report, patch, issue: ISSUE, verify }), /Stage issue/);
    assert.deepEqual(server.writes, []);
  }
  const server = remote();
  assert.throws(() => publishStageFix({ ...server, report, patch, verify }), /issue number/);
  assert.deepEqual(server.writes, []);
});

test('a Stage issue someone is already fixing gets no bot PR', () => {
  for (const linked of [['OPEN'], ['MERGED'], ['CLOSED', 'OPEN']]) {
    const server = remote({ linked });
    assert.throws(() => publishStageFix({ ...server, report, patch, issue: ISSUE, verify }), /linked fix/);
    assert.deepEqual(server.writes, []);
  }
  const closedOnly = remote({ linked: ['CLOSED'] });
  assert.equal(publishStageFix({ ...closedOnly, report, patch, issue: ISSUE, verify }).status, 'published');
});

test('no GitHub write for the wrong identity, stale develop or unmatched receipt', () => {
  for (const opts of [{ login: 'SimYunSup' }, { changed: true }, {}]) {
    const server = remote(opts);
    assert.throws(
      () =>
        publishStageFix({
          ...server,
          report,
          patch,
          issue: ISSUE,
          verify: opts.changed
            ? verify
            : () => ({ verified: patch, proof: { baseSha: sha('0'), sha256: digest(patch), checks: [] } }),
        }),
      /not authenticated|changed during verification|receipt/,
    );
    assert.deepEqual(server.writes, []);
  }
});

test('verified bytes land on the bot fork, then open a regular develop PR', () => {
  const server = remote();
  const result = publishStageFix({ ...server, report, patch, issue: ISSUE, verify });
  assert.equal(result.status, 'published');
  assert.deepEqual(
    server.writes.map(({ endpoint }) => endpoint),
    [`${fork}/git/trees`, `${fork}/git/commits`, `${fork}/git/refs`, `${upstream}/pulls`],
  );
  assert.deepEqual(
    server.writes[0].body.tree.map(({ content }) => content),
    JSON.parse(patch).files.map(({ content }) => content),
  );
  assert.deepEqual(server.writes[1].body.parents, [sha('1')]);
  assert.equal(server.writes[3].body.head, `${ACCOUNT}:${server.branch}`);
  assert.equal(server.writes[3].body.base, 'develop');
  assert.equal(server.writes[3].body.draft, false);
  assert.match(server.writes[3].body.title, /^fix\(web\): .+ 한다 \(fixes #184\)$/);
  assert.match(server.writes[3].body.body, /^Fixes #184\n/);
  assert.match(server.writes[1].body.message, /\n\nFixes #184$/);
});

test('existing PR is not duplicated and a differing branch is never overwritten', () => {
  const existing = remote({ existing: true });
  assert.equal(
    publishStageFix({ ...existing, report, patch, issue: ISSUE, verify: () => assert.fail('no re-verification') })
      .status,
    'already-reported',
  );
  assert.deepEqual(existing.writes, []);
  const conflict = remote({ conflict: true });
  assert.throws(() => publishStageFix({ ...conflict, report, patch, issue: ISSUE, verify }), /overwrite/);
  assert.ok(!conflict.writes.some(({ method, endpoint }) => method === 'PATCH' || endpoint === `${upstream}/pulls`));
});

test('a scratch fix is collected as web source plus a new web test, nothing else', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'stage-fix-collect-'));
  const git = (...args) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args])
      .toString()
      .trim();
  const put = async (name, content) => {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  };
  try {
    git('init', '-q');
    await put('apps/web/src/static/routes.ts', 'export const PROTECTED = [];\n');
    await put('apps/web/test/old.test.ts', 'old\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    await put('apps/web/src/static/routes.ts', "export const PROTECTED = ['/clubs/new'];\n");
    await assert.rejects(collectWebPatch(dir, base), /new native/, 'a source change alone is not a fix');
    await put('apps/web/test/route-access.test.ts', 'new\n');
    await put('apps/api/src/unrelated.ts', 'ignored\n');
    const manifest = JSON.parse(await collectWebPatch(dir, base));
    assert.deepEqual(manifest.files, [
      {
        path: 'apps/web/src/static/routes.ts',
        before: digest('export const PROTECTED = [];\n'),
        content: "export const PROTECTED = ['/clubs/new'];\n",
      },
      { path: 'apps/web/test/route-access.test.ts', before: null, content: 'new\n' },
    ]);
    await put('apps/web/test/old.test.ts', 'weakened\n');
    await assert.rejects(collectWebPatch(dir, base), /new native/, 'an existing test cannot be edited');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
