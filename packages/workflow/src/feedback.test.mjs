import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLedger, classifyReply, clusters, clustersMarkdown, gate, runFailures, sameFinding } from './feedback.mjs';

const REVIEWER = 'review-agent';
const SHA = 'a'.repeat(40);
const user = (login, type = 'User') => ({ login, type });
const finding = (id, pull, body, overrides = {}) => ({
  id,
  user: user(REVIEWER),
  body,
  path: 'apps/web/src/pages/Room/index.tsx',
  line: 40,
  pull_request_url: `https://api.github.com/repos/o/r/pulls/${pull}`,
  html_url: `https://github.com/o/r/pull/${pull}#discussion_r${id}`,
  created_at: `2026-11-2${id % 10}T00:00:00Z`,
  ...overrides,
});
const reply = (id, parent, body, login = 'author') => ({
  id,
  user: user(login),
  body,
  in_reply_to_id: parent,
  html_url: `https://github.com/o/r/pull/1#discussion_r${id}`,
  created_at: '2026-11-29T00:00:00Z',
});
const EMPTY_STATE =
  '**[P3]** 월세나 전세 필터 결과가 0건이면 검색어를 바꾸라는 안내가 나오지만 이 화면에는 검색어 입력란이 없습니다.';
const CENTER =
  '**[P2]** 모바일 선택 패널이 지도 아래쪽을 가려 선택한 건물이 패널 뒤에 숨습니다. 패널 높이를 반영해 중심을 옮겨야 합니다.';

function ledger(extra = {}) {
  return buildLedger({
    repo: 'o/r',
    reviewers: [REVIEWER],
    automation: ['ghost'],
    collectedAt: '2026-12-04T00:00:00Z',
    reviewComments: [
      finding(1, 10, EMPTY_STATE),
      reply(101, 1, '피그마 시안 상 다른 안내가 없어 이 안내로 통일하였습니다.'),
      finding(2, 10, CENTER, { line: 80 }),
      reply(102, 2, '패널 높이를 반영해 중심을 다시 계산하도록 수정했습니다.'),
      finding(3, 11, EMPTY_STATE),
      reply(103, 3, '중복 리뷰입니다.'),
      reply(104, 3, '앞선 답글과 같습니다.', REVIEWER),
      finding(4, 12, EMPTY_STATE),
      reply(105, 4, '중복입니다. 타 이슈에서 진행중입니다.'),
      finding(5, 13, '**[P3]** 답이 없는 지적'),
      reply(106, 5, 'LGTM', 'coderabbitai[bot]'),
    ].map((comment) =>
      comment.user.login.endsWith('[bot]') ? { ...comment, user: user(comment.user.login, 'Bot') } : comment,
    ),
    issueComments: [
      {
        user: user('koin-automation[bot]', 'Bot'),
        body: `<!-- autofix-failure:v1:20:${SHA}:check-typecheck -->\n자동 리뷰 실행 또는 독립 검증에 실패`,
        html_url: 'https://github.com/o/r/pull/20#issuecomment-1',
        created_at: '2026-11-04T00:00:00Z',
      },
      {
        user: user('ghost'),
        body: `자동 리뷰 실행 또는 독립 검증에 실패하여 PR head \`${SHA}\`를 변경하지 않았습니다.`,
        html_url: 'https://github.com/o/r/pull/21#issuecomment-2',
        created_at: '2026-11-05T00:00:00Z',
      },
      {
        user: user('mallory'),
        body: `<!-- autofix-failure:v1:22:${SHA}:check-lint -->`,
        html_url: 'https://github.com/o/r/pull/22#issuecomment-3',
        created_at: '2026-11-05T00:00:00Z',
      },
    ],
    issues: [
      { number: 30, title: '[공통] CORS 차단', labels: [{ name: 'bug' }], body: '', html_url: 'u30', created_at: 'x' },
      {
        number: 31,
        title: '스테이지 오류',
        labels: [],
        body: '<!-- koin-harness:v1:stage:a:b -->',
        html_url: 'u31',
        created_at: 'x',
      },
      { number: 32, title: '기능 요청', labels: [{ name: 'enhancement' }], body: '', html_url: 'u32', created_at: 'x' },
      {
        number: 33,
        title: 'PR',
        labels: [{ name: 'bug' }],
        pull_request: {},
        body: '',
        html_url: 'u33',
        created_at: 'x',
      },
    ],
    pulls: [
      { number: 40, title: 'fix: CORS 차단 수정 (#30)', body: '', merged_at: '2026-11-06T00:00:00Z' },
      { number: 41, title: 'fix: 스테이지', body: 'Close #31', merged_at: '2026-11-06T00:00:00Z' },
      { number: 42, title: 'fix: 닫힌 시도', body: 'Fixes #30', merged_at: null },
    ],
    ...extra,
  });
}

test('replies are classified by fixed priority: duplicate, fixed, product decision, deferred', () => {
  assert.equal(classifyReply('중복 리뷰입니다. 피그마 디자인상 존재하지 않습니다.'), 'duplicate');
  assert.equal(classifyReply('개편 전과 같이 복원했습니다. 새 로깅 명세 반영은 별도 작업입니다.'), 'accepted');
  assert.equal(classifyReply('MVP 명세에 따라 별도 문의로 표기하기로 결정되었습니다.'), 'product-decision');
  assert.equal(classifyReply('검색어 입력란은 후속 이슈에서 진행중입니다.'), 'deferred');
  assert.equal(classifyReply('좋은 지적이네요'), 'unclear');
});

test('ledger pairs each finding with the first human reply and trusts failure markers only from automation', () => {
  const result = ledger();
  assert.deepEqual(
    result.reviewFindings.map(({ id, pull, severity, reply: r }) => [id, pull, severity, r?.class ?? null]),
    [
      [1, 10, 'P3', 'product-decision'],
      [2, 10, 'P2', 'accepted'],
      [3, 11, 'P3', 'duplicate'],
      [4, 12, 'P3', 'duplicate'],
      [5, 13, 'P3', null],
    ],
  );
  assert.deepEqual(
    result.runFailures.map(({ subject, code }) => [subject, code]),
    [
      [20, 'check-typecheck'],
      [21, 'unclassified'],
    ],
  );
  assert.deepEqual(
    result.bugIssues.map(({ number, source, area, fixedBy }) => [number, source, area, fixedBy]),
    [
      [30, 'human', '공통', [40]],
      [31, 'harness', null, [41]],
    ],
  );
});

test('a failure marker counts only on the pull request it names; legacy issue failures keep their issue', () => {
  const bot = user('koin-automation[bot]', 'Bot');
  const failures = runFailures([
    {
      user: bot,
      body: `<!-- autofix-failure:v1:23:${SHA}:check-lint -->`,
      html_url: 'https://github.com/o/r/pull/24#issuecomment-4',
      created_at: '2026-11-06T00:00:00Z',
    },
    {
      user: bot,
      body: `<!-- autofix-failure:v1:50:${SHA}:check-lint -->`,
      html_url: 'https://github.com/o/r/issues/50#issuecomment-5',
      created_at: '2026-11-06T00:00:00Z',
    },
    {
      user: bot,
      body: '독립 검증 또는 실행에 실패하여 PR을 만들지 않았습니다.',
      html_url: 'https://github.com/o/r/issues/51#issuecomment-6',
      created_at: '2026-11-06T00:00:00Z',
    },
  ]);
  assert.deepEqual(
    failures.map(({ kind, subject, code }) => [kind, subject, code]),
    [['issue', 51, 'unclassified']],
  );
});

test('human labels override the rule and reject unknown classes', () => {
  const labeled = ledger({ labels: { 1: 'accepted', 5: 'deferred' } });
  assert.equal(labeled.reviewFindings[0].reply.class, 'accepted');
  assert.equal(labeled.reviewFindings[0].reply.labeled, true);
  assert.equal(labeled.reviewFindings[4].reply.class, 'deferred');
  assert.throws(() => ledger({ labels: { 1: 'great' } }), /Unknown label/);
});

test('clusters count distinct PRs and issues, not repeated comments', () => {
  const report = clusters(ledger(), 2);
  assert.deepEqual(
    report.clusters.map(({ signature, subjects }) => [signature, subjects]),
    [['review:duplicate', ['pull/11', 'pull/12']]],
  );
  assert.deepEqual(report.review, { findings: 5, answered: 4, accepted: 1, acceptanceRate: 0.25 });
  assert.equal(clusters(ledger(), 3).clusters.length, 0);
  assert.equal(clusters(ledger(), 1).clusters.length, 5);
  assert.match(clustersMarkdown(clusters(ledger(), 3)), /기준을 넘은 군집 없음/);
});

test('findings match by file, nearby line and wording, not by severity marker', () => {
  const base = { pull: 10, path: 'a.tsx', line: 40, body: EMPTY_STATE };
  assert.ok(sameFinding(base, { ...base, line: 43, body: EMPTY_STATE.replace('**[P3]**', '**[P2]**') }));
  assert.ok(!sameFinding(base, { ...base, path: 'b.tsx' }));
  assert.ok(!sameFinding(base, { ...base, pull: 11 }));
  assert.ok(!sameFinding(base, { ...base, body: CENTER }));
});

test('gate fails when a rejected finding returns, an accepted one is lost, or a run repeats itself', () => {
  const data = ledger();
  const path = 'apps/web/src/pages/Room/index.tsx';
  const pass = gate(data, { pulls: [10], findings: [{ pull: 10, path, line: 82, body: CENTER }] });
  assert.equal(pass.pass, true);
  assert.deepEqual(pass.accepted, { kept: 1, lost: [], retention: 1, minRetention: 1 });

  const repeated = gate(data, {
    pulls: [10],
    findings: [
      { pull: 10, path, line: 80, body: CENTER },
      { pull: 10, path, line: 41, body: EMPTY_STATE },
    ],
  });
  assert.equal(repeated.pass, false);
  assert.equal(repeated.rejectedRepeated[0].class, 'product-decision');

  const lost = gate(data, { pulls: [10], findings: [{ pull: 10, path, line: 5, body: '**[P3]** 다른 문제' }] });
  assert.equal(lost.pass, false);
  assert.equal(lost.accepted.retention, 0);
  assert.equal(gate(data, { pulls: [10], findings: [{ pull: 10, path, line: 5, body: '다른 문제' }] }, 0).pass, true);

  // 다시 리뷰한 PR에서 지적이 하나도 나오지 않아도 수용된 지적을 잃은 것이다.
  const silent = gate(data, { pulls: [10], findings: [] });
  assert.equal(silent.pass, false);
  assert.deepEqual(silent.pulls, [10]);
  assert.equal(silent.accepted.retention, 0);

  const duplicated = gate(data, {
    pulls: [13],
    findings: [
      { pull: 13, path, line: 10, body: CENTER },
      { pull: 13, path, line: 12, body: CENTER },
    ],
  });
  assert.equal(duplicated.pass, false);
  assert.equal(duplicated.duplicatesWithinRun.length, 1);
  assert.deepEqual(duplicated.pulls, [13]);
  assert.throws(() => gate(data, { pulls: [10], findings: [{ pull: 10, path, line: 1 }] }), /body/);
  assert.throws(() => gate(data, { findings: [] }), /pulls/);
  assert.throws(
    () => gate(data, { pulls: [10], findings: [{ pull: 11, path, line: 1, body: 'x' }] }),
    /listed in pulls/,
  );
});
