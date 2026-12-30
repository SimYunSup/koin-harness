import assert from 'node:assert/strict';
import test from 'node:test';
import { createIssueExecutor } from './issue-executor.mjs';
import { reproduce } from './issue-replay.mjs';
import { issueSignature, managedIssue, renderGroup, renderIssue } from './issue-report.mjs';

const group = '## Cloudflare Workers Issues · koin-web';
const marker = 'a'.repeat(64);
const tag = `<!-- koin-provider-issue:${marker} -->`;
const shop = (id) => {
  const message = `존재하지 않는 상점입니다. shopId: ${id}`;
  return {
    title: `[koin-web] GET /store/${id} ${message}`,
    body: `${group}\n\n- 오류 분류: Worker 오류\n- 기준 발생: 2026-12-29 01:00:00 KST · GET /store/${id} · HTTP 404\n\n원본 오류 메시지:\n\x60\x60\x60text\n${message}\n\x60\x60\x60`,
    profile: 'other',
    cached: false,
    notFoundCandidate: true,
    evidence: {
      path: `/store/${id}`,
      method: 'GET',
      status: 404,
      message,
      frames: ['apps/web/src/utils/ts/apiClient.ts:337'],
      at: 1798416000000,
    },
  };
};
const fixed = { status: 'reproduced', summary: '문서와 API 오류 일치' };

function fixture({ edit = false, markerId = marker } = {}) {
  const writes = [];
  const issue = {
    number: 249,
    id: 487,
    state: 'open',
    html_url: 'https://github.com/BCSDLab/BCSD_united/issues/249',
    user: { login: 'whatever-thinking-ai' },
    created_at: '2026-12-30T04:04:12Z',
    updated_at: '2026-12-30T04:04:12Z',
    title: '[koin-web] 오류',
    body: `${group}\n\n기존 보고서\n\n${tag}`,
  };
  let reads = 0;
  const executor = createIssueExecutor({
    request: async ({ number, after }) => ({
      status: 'evidence',
      number,
      marker: after ? 'b'.repeat(64) : markerId,
      nextAfter: after ? null : 3,
      draft: shop(after ? 108 : 164),
    }),
    api: async (method, path, body) => {
      if (path === 'user') return issue.user;
      assert.equal(path, 'repos/BCSDLab/BCSD_united/issues/249');
      if (method === 'GET')
        return { ...issue, body: edit && reads++ ? `${issue.body}\n사람이 편집한 내용` : issue.body };
      writes.push({ method, body });
      return { ...issue, ...body };
    },
    replay: async () => fixed,
  });
  return { executor, issue, writes };
}

test('refresh edits exactly the original issue and retains each previously coalesced path, error and proof', async () => {
  const { executor, writes } = fixture();
  assert.equal((await executor.refresh(249, false)).count, 2);
  assert.equal(writes.length, 0);
  const result = await executor.refresh(249, true);
  assert.equal(result.reproduced, 2);
  assert.deepEqual(
    writes.map((w) => w.method),
    ['PATCH'],
  );
  const report = writes[0].body;
  assert.ok(managedIssue(report, tag));
  for (const id of [164, 108]) {
    assert.ok(report.body.includes(`/store/${id}`));
    assert.ok(report.body.includes(`존재하지 않는 상점입니다. shopId: ${id}`));
    assert.ok(report.body.includes(issueSignature(shop(id))));
  }
  assert.match(report.body, /apiClient.ts:337/);
  assert.match(report.body, /재현 2건/);
  assert.equal(managedIssue({ ...report, body: report.body + '\n수동 기록' }, tag), false);
});

test('no public writes for a mismatched receipt or concurrent edit', async () => {
  for (const options of [{ edit: true }, { markerId: 'c'.repeat(64) }]) {
    const { executor, writes } = fixture(options);
    await assert.rejects(executor.refresh(249, true));
    assert.deepEqual(writes, []);
  }
});

test('only the correct public page and API with matching original error can establish a replay', async () => {
  const draft = shop(164);
  const calls = [];
  const simulate = async (status, message) =>
    reproduce(draft, {
      read: async (url, init) => {
        calls.push(url);
        assert.equal(init.credentials, 'omit');
        assert.equal(init.redirect, 'manual');
        if (url === 'https://koreatech.in/store/164')
          return new Response('document', { status, headers: { 'content-type': 'text/html' } });
        assert.equal(url, 'https://koreatech.in/api/shops/164');
        return Response.json({ message }, { status });
      },
    });
  assert.equal((await simulate(404, '전혀 다른 오류')).status, 'inconclusive');
  assert.equal((await simulate(404, '존재하지 않는 상점입니다. shopId: 16')).status, 'inconclusive');
  const missing = await simulate(404, draft.evidence.message);
  assert.equal(missing.status, 'expected');
  assert.match(renderIssue(draft, missing).body, /정상 동작/);
  assert.equal((await simulate(200, '정상')).status, 'not-reproduced');
  assert.equal(calls.length, 8);
  for (const e of [{ path: null }, { method: 'POST' }]) {
    const check = await reproduce(
      { ...draft, evidence: { ...draft.evidence, ...e } },
      { read: () => assert.fail('not public'), browser: () => assert.fail('not public') },
    );
    assert.equal(check.status, 'inconclusive');
  }
});

test('article notFound needs a matching ID, message, two 404s and an eligible original occurrence', async () => {
  const article = shop(42);
  const message = '게시글이 존재하지 않습니다. articleId: 42';
  article.evidence = { ...article.evidence, path: '/articles/42', message };
  const replay = (draft, pageStatus = 404, status = 404, raw = message) =>
    reproduce(draft, {
      read: async (url) =>
        url.endsWith('/api/v2/articles/42')
          ? Response.json({ message: raw }, { status })
          : new Response('page', { status: pageStatus, headers: { 'content-type': 'text/html' } }),
    });
  assert.equal((await replay(article)).status, 'expected');
  assert.equal((await replay(article, 200)).status, 'inconclusive');
  assert.equal((await replay(article, 404, 500)).status, 'inconclusive');
  assert.equal((await replay({ ...article, notFoundCandidate: undefined })).status, 'reproduced');
  const mismatch = `${message}1`;
  const other = { ...article, evidence: { ...article.evidence, message: mismatch } };
  assert.notEqual((await replay(other, 404, 404, mismatch)).status, 'expected');
  const failure = { ...article, evidence: { ...article.evidence, status: 500 } };
  assert.equal((await replay(failure, 500, 500)).status, 'reproduced');
});

test('a mixed report keeps the actual defect prominent without counting normal 404s as reproduced', () => {
  const other = shop(10);
  other.title = '[koin-web] RangeError';
  other.evidence = { ...other.evidence, status: 500, message: 'Invalid time value' };
  const report = renderGroup([
    { draft: shop(133), replay: { status: 'expected', summary: '정상 404' } },
    { draft: other, replay: fixed },
  ]);
  assert.match(report.title, /RangeError/);
  assert.match(report.body, /재현 1건 .*정상 동작 1건/);
  assert.match(report.body, /Invalid time value/);
});

test('a suggested shop URL is not proof of the source route when the original occurrence expired', async () => {
  const missing = shop(67);
  missing.evidence.path = null;
  const message = missing.evidence.message;
  missing.evidence.message += ' · at APIClient.createKoinError (assets/requestContext.js)';
  const result = await reproduce(missing, {
    read: async (url) =>
      url.includes('/api/')
        ? Response.json({ message }, { status: 404 })
        : new Response('', { status: 404, headers: { 'content-type': 'text/html' } }),
  });
  assert.equal(result.status, 'inconclusive');
  assert.match(result.summary, /별도 확인.*\/store\/67.*404.*API 오류 원문 일치/);
});

test('different errors at the same location stay distinct, including absence of an HTTP method', () => {
  const current = shop(164);
  const another = { ...current, evidence: { ...current.evidence, message: '다른 에러' } };
  assert.notEqual(issueSignature(current), issueSignature(another));
  assert.notEqual(issueSignature(current), issueSignature(shop(108)));
  const rendered = renderIssue(current, fixed);
  assert.match(rendered.body, /재현됨/);
  assert.match(rendered.body, /shopId: 164/);
});
