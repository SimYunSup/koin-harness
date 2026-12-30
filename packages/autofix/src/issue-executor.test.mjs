import assert from 'node:assert/strict';
import test from 'node:test';
import { createIssueExecutor } from './issue-executor.mjs';
import { renderIssue } from './issue-report.mjs';
import { renderTrace } from './issue-trace.mjs';

const receiptId = '12345678-1234-4234-8234-123456789abc';
const url = 'https://github.com/BCSDLab/BCSD_united/issues/216';
const draft = {
  status: 'ready',
  receiptId,
  title: '[koin-web] GET /api/image HTTP 5xx',
  body: '## Cloudflare Workers Issues · koin-web\n\n- 오류 분류: HTTP 5xx\n- 기준 발생: 2026-12-30 12:00:00 KST · GET /api/image · HTTP 502',
  profile: 'image',
  cached: false,
};
function setup(responses, existing = [], replay) {
  const calls = [];
  const state = { value: null };
  const pending = {
    load: async () => state.value,
    save: async (value) => {
      state.value = structuredClone(value);
      calls.push(['save', value]);
    },
    clear: async () => {
      state.value = null;
      calls.push(['clear']);
    },
  };
  const request = async (input) => {
    calls.push(['request', input]);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  };
  const api = async (method, endpoint, body) => {
    calls.push(['api', method, endpoint, body]);
    if (endpoint === 'user') return { login: 'whatever-thinking-ai' };
    if (method === 'POST')
      return {
        number: 216,
        html_url: url,
        user: { login: 'whatever-thinking-ai' },
        body: body.body,
      };
    return existing;
  };
  return { executor: createIssueExecutor({ request, api, pending, replay }), calls, state };
}

test('idle and duplicate do not write a GitHub issue or a pending receipt', async () => {
  const idle = setup([{ status: 'idle' }]);
  assert.deepEqual(await idle.executor.poll(), { status: 'idle' });
  const duplicate = setup([{ status: 'duplicate', issueUrl: url }]);
  assert.deepEqual(await duplicate.executor.poll(), { status: 'duplicate', issueUrl: url });
  assert.equal(
    duplicate.calls.some((call) => call[0] === 'save' || call[0] === 'api'),
    false,
  );
});

test('confirmed normal 404s never post and retry only the exact suppression receipt after a lost reply', async () => {
  const missing = {
    ...draft,
    notFoundCandidate: true,
    evidence: {
      path: '/store/133',
      method: 'GET',
      status: 404,
      message: '존재하지 않는 상점입니다. shopId: 133',
      frames: [],
    },
  };
  const fixture = setup([missing, new Error('lost reply')], [], async () => ({
    status: 'expected',
    summary: '정상 404',
  }));
  await assert.rejects(fixture.executor.poll(), /lost reply/);
  assert.equal(
    fixture.calls.some((c) => c[0] === 'api' && c[1] !== 'GET'),
    false,
  );
  const retry = setup([
    { status: 'suppressed', receiptId: 'wrong' },
    { status: 'suppressed', receiptId },
  ]);
  retry.state.value = fixture.state.value;
  await assert.rejects(retry.executor.poll(), /Invalid issue delivery response/);
  assert.equal(retry.state.value.action, 'suppress');
  assert.deepEqual(await retry.executor.poll(), { status: 'suppressed' });
  assert.equal(retry.state.value, null);
  assert.equal(
    retry.calls.some((c) => c[0] === 'api'),
    false,
  );
  assert.deepEqual(retry.calls[0][1], { version: 1, executorId: 'koin-rocky-umpc', action: 'suppress', receiptId });
});

test('conflicting live evidence remains reportable even when the original error looked normal', async () => {
  const candidate = {
    ...draft,
    notFoundCandidate: true,
    evidence: {
      path: '/store/133',
      method: 'GET',
      status: 404,
      message: '존재하지 않는 상점입니다. shopId: 133',
      frames: [],
    },
  };
  const fixture = setup([candidate, { status: 'published', issueUrl: url }], [], async () => ({
    status: 'inconclusive',
    summary: '운영 문서 500, API 404',
  }));
  assert.equal((await fixture.executor.poll()).status, 'published');
  assert.match(fixture.calls.find((c) => c[0] === 'api' && c[1] === 'POST')[3].body, /운영 문서 500/);
});

test('publication saves intent before POST and retries only acknowledgement', async () => {
  const fixture = setup([draft, new Error('ack unavailable'), { status: 'published', issueUrl: url }]);
  await assert.rejects(fixture.executor.poll(), /ack unavailable/);
  assert.equal(fixture.state.value.issueUrl, url);
  const post = fixture.calls.findIndex((call) => call[0] === 'api' && call[1] === 'POST');
  assert.deepEqual(fixture.calls[post - 1], ['save', { version: 1, receiptId }]);
  assert.deepEqual(await fixture.executor.poll(), { status: 'published', issueUrl: url });
  assert.equal(fixture.state.value, null);
  assert.equal(fixture.calls.filter((call) => call[0] === 'api' && call[1] === 'POST').length, 1);
  assert.equal(fixture.calls.filter((call) => call[0] === 'request' && call[1].issueUrl === url).length, 2);
});

test('recognizes prior bot screenshots by the same specific route and status, not title alone', async () => {
  const prior = {
    number: 216,
    state: 'open',
    html_url: url,
    title: draft.title,
    user: { login: 'whatever-thinking-ai' },
    body: `과거 화면 재현\n\n${draft.body.replace('2026-12-30 12:00:00 KST', '**2026-12-29 10:00:00.000 KST**')}`,
  };
  const fixture = setup(
    [draft, { status: 'published', issueUrl: url }],
    [{ ...prior, title: '기존 화면과 재현 방법' }],
  );
  assert.deepEqual(await fixture.executor.poll(), { status: 'published', issueUrl: url });
  assert.equal(
    fixture.calls.some((call) => call[0] === 'api' && call[1] === 'POST'),
    false,
  );
  const unrelated = setup(
    [draft, { status: 'published', issueUrl: url }],
    [{ ...prior, body: prior.body.replace('GET /api/image', 'GET /auth') }],
  );
  await unrelated.executor.poll();
  assert.equal(unrelated.calls.filter((call) => call[0] === 'api' && call[1] === 'POST').length, 1);
});

test('indistinguishable Sentry reports share the oldest open issue, not a different project, type or frame', async () => {
  const sentry = {
    ...draft,
    profile: 'other',
    title: '[koin-united-prod] 브라우저 SyntaxError',
    body: '## Sentry · koin-united-prod\n\n- 오류 분류: 브라우저 SyntaxError\n- 확인된 요청 경로: 없음\n- 확인된 앱 소스 위치: 없음',
  };
  const prior = (number, body) => ({
    number,
    html_url: `https://github.com/BCSDLab/BCSD_united/issues/${number}`,
    user: { login: 'whatever-thinking-ai' },
    state: 'open',
    title: sentry.title,
    body,
  });
  const fixture = setup(
    [sentry, { status: 'published', issueUrl: url }],
    [
      prior(217, sentry.body),
      prior(216, sentry.body),
      prior(215, sentry.body.replace('prod', 'preview')),
      prior(214, sentry.body.replace('SyntaxError', 'TypeError')),
      prior(213, sentry.body.replace('위치: 없음', '위치: apps/web/src/page.ts:4')),
      { ...prior(212, sentry.body), state: 'closed' },
    ],
  );
  assert.equal((await fixture.executor.poll()).issueUrl, url);
  assert.equal(
    fixture.calls.some((c) => c[0] === 'api' && c[1] === 'POST'),
    false,
  );
});

test('redelivered server receipt recovers its original issue even after a close and local state loss', async () => {
  const first = setup([draft, new Error('ack unavailable')]);
  await assert.rejects(first.executor.poll(), /ack unavailable/);
  const body = first.calls.find((c) => c[0] === 'api' && c[1] === 'POST')[3].body;
  const again = setup(
    [draft, { status: 'published', issueUrl: url }],
    [
      {
        user: { login: 'whatever-thinking-ai' },
        body,
        number: 216,
        state: 'closed',
        html_url: url,
      },
    ],
  );
  assert.equal((await again.executor.poll()).issueUrl, url);
  assert.equal(
    again.calls.some((c) => c[0] === 'api' && c[1] === 'POST'),
    false,
  );
});

test('unknown publication outcome never issues a second POST', async () => {
  const fixture = setup([]);
  fixture.state.value = { version: 1, receiptId };
  await assert.rejects(fixture.executor.poll(), /requires inspection/);
  assert.equal(
    fixture.calls.some((call) => call[0] === 'api' && call[1] === 'POST'),
    false,
  );
});

test('a failed preflight retries the same draft without reserving a second issue', async () => {
  const fixture = setup([draft], {});
  await assert.rejects(fixture.executor.poll());
  assert.equal(
    fixture.calls.some((call) => call[0] === 'api' && call[1] === 'POST'),
    false,
  );
  const retry = setup([{ status: 'published', issueUrl: url }]);
  retry.state.value = fixture.state.value;
  assert.deepEqual(await retry.executor.poll(), { status: 'published', issueUrl: url });
  assert.equal(retry.calls.filter((c) => c[0] === 'api' && c[1] === 'POST').length, 1);
  assert.equal(retry.calls.find((c) => c[0] === 'request')[1].issueUrl, url);
});

test('list retrieves complete pages, prints only normalized receipt contracts', async () => {
  const issue = (number, source, project, app) => ({ number, source, project, app });
  const fixture = setup([
    { status: 'published-issues', issues: [issue(216, 'cloudflare', 'koin-web', 'web')], nextAfter: 216 },
    { status: 'published-issues', issues: [issue(217, 'sentry', 'koin-united-prod', 'web')], nextAfter: null },
  ]);
  assert.deepEqual(await fixture.executor.list(), [
    issue(216, 'cloudflare', 'koin-web', 'web'),
    issue(217, 'sentry', 'koin-united-prod', 'web'),
  ]);
  assert.deepEqual(
    fixture.calls.filter((call) => call[0] === 'request').map((call) => call[1].after),
    [0, 216],
  );
  assert.equal(
    fixture.calls.some((call) => call[0] === 'api'),
    false,
  );
});

test('status checks only GitHub identity and the read-only first ledger page', async () => {
  const fixture = setup([{ status: 'published-issues', issues: [], nextAfter: null }]);
  assert.deepEqual(await fixture.executor.status(), { status: 'ok' });
  assert.deepEqual(
    fixture.calls.filter((call) => call[0] === 'api').map((call) => call[1]),
    ['GET'],
  );
  assert.equal(
    fixture.calls.some((call) => call[0] === 'save' || call[0] === 'clear'),
    false,
  );
});

test('invalid worker response, page cursor, URL, heading and trace fail closed', async () => {
  await assert.rejects(setup([{ status: 'ready', ...draft, receiptId: 'bad' }]).executor.poll());
  await assert.rejects(setup([{ status: 'duplicate', issueUrl: 'https://example.org/issues/216' }]).executor.poll());
  await assert.rejects(setup([{ status: 'published-issues', issues: [], nextAfter: 1 }]).executor.list());
  await assert.rejects(
    setup([
      {
        status: 'published-issues',
        issues: [{ number: 216, source: 'sentry', project: 'koin-united-prod', app: 'api' }],
        nextAfter: null,
      },
    ]).executor.list(),
  );
  assert.throws(() => renderIssue({ ...draft, body: 'No canonical heading' }));
  assert.throws(() => renderIssue({ ...draft, body: '## Sentry · koin-united-prod', trace: {} }));
  const sentry = renderIssue({
    ...draft,
    profile: 'other',
    title: '[koin-united-prod] 브라우저 TypeError',
    body: '## Sentry · koin-united-prod\n\n- 오류 분류: 브라우저 TypeError',
    trace: undefined,
  });
  assert.equal(sentry.body.includes('Cloudflare'), false);
  assert.throws(() => renderTrace({ worker: 'koin-web', route: 'GET /private/user', events: [] }));
});
