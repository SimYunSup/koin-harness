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
  providerReport,
  publishProviderFix,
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

const providerBody = '## Cloudflare Workers Issues · koin-api\n\n안전한 증거 요약';
const providerReceipt = {
  kind: 'provider-issue',
  appSha: sha('1'),
  number: ISSUE,
  source: 'cloudflare',
  app: 'api',
  project: 'koin-api',
  bodySha256: digest(providerBody),
};
const apiPatch = Buffer.from(
  JSON.stringify({
    version: 1,
    files: [
      { path: 'apps/api/src/service.ts', before: 'e'.repeat(64), content: 'export const fixed = true;\n' },
      { path: 'apps/api/tests/service.test.ts', before: null, content: 'test("regression", () => {});\n' },
    ],
  }),
);

function providerRemote({
  issue = {},
  issueAt = {},
  timeline = [],
  linked = [],
  pulls = [],
  historyPage = { hasPreviousPage: false },
  linkedPage = { hasNextPage: false },
  login = ACCOUNT,
  baseChanged = false,
  graphqlErrors,
  branchConflict = false,
} = {}) {
  const writes = [];
  let issueReads = 0;
  let pullReads = 0;
  let refs = 0;
  const api = (method, endpoint, body) => {
    if (method === 'GET') {
      if (endpoint === 'user') return { login };
      if (endpoint === fork)
        return {
          full_name: `${ACCOUNT}/BCSD_united`,
          parent: { full_name: 'BCSDLab/BCSD_united' },
          permissions: { push: true },
        };
      if (endpoint === `${upstream}/issues/${ISSUE}`)
        return {
          number: ISSUE,
          state: 'open',
          created_at: new Date(Date.now() - 15 * DAY_MS).toISOString(),
          user: { login: ACCOUNT },
          assignees: [],
          body: providerBody,
          ...issue,
          ...issueAt[issueReads++],
        };
      if (endpoint.startsWith(`${upstream}/pulls?`)) {
        const response = pulls.length ? pulls[Math.min(pullReads, pulls.length - 1)] : [];
        pullReads++;
        return response;
      }
      if (endpoint === `${upstream}/git/ref/heads/develop`)
        return { object: { sha: sha(baseChanged && refs++ ? '0' : '1') } };
      if (endpoint === `${upstream}/git/commits/${sha('1')}`) return { tree: { sha: sha('2') } };
    }
    if (method === 'POST' && endpoint === 'graphql')
      return {
        ...(graphqlErrors === undefined ? {} : { errors: graphqlErrors }),
        data: {
          repository: {
            issue: {
              timelineItems: { nodes: timeline, pageInfo: historyPage },
              closedByPullRequestsReferences: { nodes: linked, pageInfo: linkedPage },
            },
          },
        },
      };
    writes.push({ method, endpoint, body });
    if (endpoint === `${fork}/git/trees`) return { sha: sha('3') };
    if (endpoint === `${fork}/git/commits`) return { sha: sha('4') };
    if (endpoint === `${fork}/git/refs`) {
      if (branchConflict) throw Object.assign(new Error('branch exists'), { status: 422 });
      return {};
    }
    if (endpoint === `${upstream}/pulls`) return { html_url: 'https://github.com/BCSDLab/BCSD_united/pull/99' };
    assert.fail(`Unexpected ${method} ${endpoint}`);
  };
  return {
    api,
    writes,
    get issueReads() {
      return issueReads;
    },
  };
}

test('provider receipt is exact and cannot widen source, project, app or branch', () => {
  assert.deepEqual(providerReport(providerReceipt), { branch: `fix/provider-issue-${ISSUE}`, app: 'api' });
  for (const changes of [
    { number: 0 },
    { number: '184' },
    { appSha: sha('A') },
    { bodySha256: 'A'.repeat(64) },
    { source: 'sentry' },
    { project: 'koin-web' },
    { app: 'web' },
    { extra: 'x' },
  ])
    assert.throws(() => providerReport({ ...providerReceipt, ...changes }), /Invalid provider issue receipt/);
  assert.deepEqual(
    providerReport({
      ...providerReceipt,
      source: 'sentry',
      project: 'koin-united-prod',
      app: 'web',
    }).branch,
    `fix/provider-issue-${ISSUE}`,
  );
  assert.throws(
    () =>
      providerReport({
        ...providerReceipt,
        source: 'sentry',
        project: 'koin-united-preview',
        app: 'api',
      }),
    /Invalid provider issue receipt/,
  );
});

test('provider gate requires exact open bot issue and fourteen days since most recent reopen', (t) => {
  const now = Date.UTC(2026, 11, 30, 12);
  t.mock.method(Date, 'now', () => now);
  const valid = new Date(now - 14 * DAY_MS).toISOString();
  for (const issue of [
    { number: ISSUE + 1 },
    { state: 'closed' },
    { pull_request: {} },
    { user: { login: 'other' } },
    { assignees: undefined },
    { assignees: [{}] },
    { body: `${providerBody}\nchanged` },
    { body: `Prefix ## Cloudflare Workers Issues · koin-api\n\n안전한 증거 요약` },
    { created_at: new Date(now - 13 * DAY_MS).toISOString() },
  ]) {
    const server = providerRemote({ issue });
    assert.throws(
      () =>
        publishProviderFix({
          ...server,
          report: providerReceipt,
          patch: apiPatch,
          verify: () => assert.fail('invalid issue reached verification'),
        }),
      /Provider issue/,
    );
    assert.deepEqual(server.writes, []);
  }
  for (const timeline of [
    [{ createdAt: new Date(now - 13 * DAY_MS).toISOString() }],
    [{ createdAt: 'invalid' }],
    [{ createdAt: new Date(now + DAY_MS).toISOString() }],
    [{}],
  ]) {
    const server = providerRemote({ timeline });
    assert.throws(
      () =>
        publishProviderFix({
          ...server,
          report: providerReceipt,
          patch: apiPatch,
          verify: () => assert.fail('too recent reached verification'),
        }),
      /fourteen days/,
    );
    assert.deepEqual(server.writes, []);
  }
  const wrongHeading = '## Sentry · koin-united-prod\n\n안전한 증거 요약';
  const mismatched = providerRemote({ issue: { body: wrongHeading } });
  assert.throws(
    () =>
      publishProviderFix({
        ...mismatched,
        report: { ...providerReceipt, bodySha256: digest(wrongHeading) },
        patch: apiPatch,
        verify: () => assert.fail('wrong source reached verification'),
      }),
    /Provider issue/,
  );
  assert.deepEqual(mismatched.writes, []);
  const boundary = providerRemote({ issue: { created_at: valid }, timeline: [{ createdAt: valid }] });
  assert.equal(
    publishProviderFix({
      ...boundary,
      report: providerReceipt,
      patch: apiPatch,
      verify,
    }).status,
    'published',
  );
});

test('provider linked and branch histories fail closed before verification', () => {
  for (const options of [
    { linked: [{ state: 'OPEN' }] },
    { linked: [{ state: 'MERGED' }] },
    { linked: [{}] },
    { linkedPage: { hasNextPage: true } },
    { historyPage: { hasPreviousPage: true } },
    { graphqlErrors: [{ message: 'partial' }] },
    { pulls: [[{ number: 20 }]] },
    { pulls: [null] },
  ]) {
    const server = providerRemote(options);
    assert.throws(
      () =>
        publishProviderFix({
          ...server,
          report: providerReceipt,
          patch: apiPatch,
          verify: () => assert.fail('linked or duplicate issue reached verification'),
        }),
      /linked|history|prior|already used/i,
    );
    assert.deepEqual(server.writes, []);
  }
  const closed = providerRemote({ linked: [{ state: 'CLOSED' }] });
  assert.equal(publishProviderFix({ ...closed, report: providerReceipt, patch: apiPatch, verify }).status, 'published');
});

test('provider rechecks changed issue, branch and develop after independent verification', () => {
  for (const options of [
    { issueAt: { 1: { state: 'closed' } } },
    { issueAt: { 2: { assignees: [{}] } } },
    { pulls: [[], [{ number: 22 }]] },
    { pulls: [[], [], [{ number: 22 }]] },
    { baseChanged: true },
  ]) {
    const server = providerRemote(options);
    assert.throws(
      () => publishProviderFix({ ...server, report: providerReceipt, patch: apiPatch, verify }),
      /Provider issue|already used|changed/i,
    );
    assert.ok(!server.writes.some(({ endpoint }) => endpoint === `${upstream}/pulls`));
  }
});

test('provider PR contains no untrusted issue content or model proof, and never auto-merges', () => {
  const server = providerRemote();
  const result = publishProviderFix({ ...server, report: providerReceipt, patch: apiPatch, verify });
  assert.equal(result.status, 'published');
  assert.equal(server.issueReads, 3);
  assert.deepEqual(
    server.writes.map(({ endpoint }) => endpoint),
    [`${fork}/git/trees`, `${fork}/git/commits`, `${fork}/git/refs`, `${upstream}/pulls`],
  );
  const pr = server.writes.at(-1).body;
  assert.equal(pr.head, `${ACCOUNT}:fix/provider-issue-${ISSUE}`);
  assert.equal(pr.base, 'develop');
  assert.equal(pr.draft, false);
  assert.match(pr.title, /제공자 오류 이슈 #184 수정/);
  assert.match(pr.body, /^Fixes #184\n/);
  assert.doesNotMatch(pr.body, /안전한 증거 요약|Cloudflare Workers Issues/);
  const invalidPatch = JSON.parse(apiPatch);
  invalidPatch.files[1].before = 'f'.repeat(64);
  const weak = providerRemote();
  assert.throws(
    () =>
      publishProviderFix({
        ...weak,
        report: providerReceipt,
        patch: Buffer.from(JSON.stringify(invalidPatch)),
        verify,
      }),
    /new native/,
  );
  assert.deepEqual(weak.writes, []);
  const bad = providerRemote();
  assert.throws(
    () =>
      publishProviderFix({
        ...bad,
        report: providerReceipt,
        patch: apiPatch,
        verify: (baseSha, bytes) => ({
          verified: bytes,
          proof: { baseSha, sha256: digest(bytes), checks: ['model-says-passed'] },
        }),
      }),
    /receipt/,
  );
  assert.deepEqual(bad.writes, []);
  const conflict = providerRemote({ branchConflict: true });
  assert.throws(
    () =>
      publishProviderFix({
        ...conflict,
        report: providerReceipt,
        patch: apiPatch,
        verify,
      }),
    /branch already exists/,
  );
  assert.ok(!conflict.writes.some(({ endpoint }) => endpoint === `${upstream}/pulls`));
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

test('API collection permits only API source plus a newly added native regression', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'api-provider-collect-'));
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
    await put('apps/api/src/index.ts', 'export const value = false;\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    await put('apps/api/src/index.ts', 'export const value = true;\n');
    await put('apps/api/src/index.test.ts', 'test("native", () => {});\n');
    await put('apps/web/src/unrelated.ts', 'not collected\n');
    let manifest = JSON.parse(await collectWebPatch(dir, base, 'api'));
    assert.deepEqual(
      manifest.files.map((file) => file.path),
      ['apps/api/src/index.test.ts', 'apps/api/src/index.ts'],
    );
    await put('apps/api/tests/native.test.ts', 'test("native", () => {});\n');
    await put('apps/api/scripts/native.test.mjs', 'test("native", () => {});\n');
    manifest = JSON.parse(await collectWebPatch(dir, base, 'api'));
    assert.deepEqual(
      manifest.files.map((file) => file.path),
      [
        'apps/api/scripts/native.test.mjs',
        'apps/api/src/index.test.ts',
        'apps/api/src/index.ts',
        'apps/api/tests/native.test.ts',
      ],
    );
    await put('apps/api/scripts/unsafe.sh', 'unsafe\n');
    await assert.rejects(collectWebPatch(dir, base, 'api'), /forbidden/);
    await assert.rejects(collectWebPatch(dir, base, 'worker'), /Only web or api/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
