import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateMatrix, recommendNext } from './verify-matrix.mjs';

const SHA = 'a'.repeat(40);
function fixture() {
  const matrix = {
    schemaVersion: 2,
    sources: [{ id: 'web', path: 'web.json', sha: SHA, platform: 'web', kind: 'web-screen' }],
    checks: [
      {
        id: 'home-render',
        targetSha: SHA,
        feature: 'home',
        platform: 'web',
        level: 'render',
        source: 'web',
        scenarios: ['home'],
      },
    ],
  };
  const report = {
    sha: SHA,
    platform: 'web',
    status: 'passed',
    scenarios: [{ id: 'home', passed: true }],
    steps: [
      { kind: 'build', phase: 'candidate', passed: true },
      { kind: 'scenario', phase: 'candidate', scenarioId: 'home', passed: true },
    ],
  };
  return { matrix, report };
}

test('missing iOS and API evidence leaves whole-system acceptance incomplete', () => {
  const { matrix, report } = fixture();
  matrix.checks.push({
    targetSha: SHA,
    id: 'ios-home',
    feature: 'home',
    platform: 'ios',
    level: 'journey',
    source: null,
    scenarios: [],
  });
  matrix.checks.push({
    id: 'api-home',
    targetSha: SHA,
    feature: 'home',
    platform: 'api',
    level: 'api-smoke',
    source: null,
    scenarios: [],
  });
  const result = evaluateMatrix(matrix, new Map([['web', report]]));
  assert.equal(result.passed, false);
  assert.deepEqual(result.counts, { passed: 1, failed: 0, blocked: 0, unverified: 2, pending: 0 });
});

test('a screenshot sweep cannot satisfy an authenticated journey or foldable posture', () => {
  for (const level of ['journey', 'auth', 'posture', 'continuity']) {
    const { matrix, report } = fixture();
    matrix.checks[0].level = level;
    assert.equal(evaluateMatrix(matrix, new Map([['web', report]])).checks[0].status, 'blocked');
  }
});

test('a different commit or platform cannot satisfy the same scenario id', () => {
  for (const change of [{ sha: 'b'.repeat(40) }, { platform: 'ios' }]) {
    const { matrix, report } = fixture();
    assert.equal(evaluateMatrix(matrix, new Map([['web', { ...report, ...change }]])).checks[0].status, 'blocked');
  }
});

test('later invalidation revokes an earlier screen pass', () => {
  const { matrix, report } = fixture();
  matrix.sources[0].invalidated = ['home'];
  const result = evaluateMatrix(matrix, new Map([['web', report]]));
  assert.equal(result.checks[0].status, 'unverified');
  assert.match(result.checks[0].reason, /invalidated/);
});

test('a missing or failed command cannot become a successful scenario verdict', () => {
  const { matrix, report } = fixture();
  assert.equal(evaluateMatrix(matrix, new Map()).checks[0].status, 'unverified');
  report.steps[1].passed = false;
  assert.equal(evaluateMatrix(matrix, new Map([['web', report]])).checks[0].status, 'failed');
  report.steps.pop();
  assert.equal(evaluateMatrix(matrix, new Map([['web', report]])).checks[0].status, 'unverified');
});

test('failed build and invalid reports fail closed', () => {
  const { matrix, report } = fixture();
  report.steps[0].passed = false;
  assert.equal(evaluateMatrix(matrix, new Map([['web', report]])).checks[0].status, 'blocked');
  assert.equal(evaluateMatrix(matrix, new Map([['web', { ...report, sha: null }]])).checks[0].status, 'blocked');
  assert.equal(evaluateMatrix(matrix, new Map([['web', { readError: 'bad JSON' }]])).checks[0].reason, 'bad JSON');
});

test('a missing scenario does not hide another scenario failure', () => {
  const { matrix, report } = fixture();
  matrix.checks[0].scenarios = ['missing', 'home'];
  report.steps[1].passed = false;
  assert.equal(evaluateMatrix(matrix, new Map([['web', report]])).checks[0].status, 'failed');
});

test('relabeling a source cannot upgrade a screen report without producer scope evidence', () => {
  const { matrix, report } = fixture();
  matrix.sources[0].kind = 'journey';
  matrix.checks[0].level = 'journey';
  assert.equal(evaluateMatrix(matrix, new Map([['web', report]])).checks[0].status, 'unverified');
  report.scenarios[0].levels = 'journey';
  assert.equal(evaluateMatrix(matrix, new Map([['web', report]])).checks[0].status, 'unverified');
  report.scenarios[0].levels = ['journey'];
  assert.equal(evaluateMatrix(matrix, new Map([['web', report]])).checks[0].status, 'passed');
});

test('old SHA, hosted CI, bundles and unfinished runs cannot pass a pinned local iOS flow', () => {
  const host = 'f'.repeat(64);
  for (const [change, expected] of [
    ['matching', 'passed'],
    ['old-sha', 'blocked'],
    ['remote-build', 'blocked'],
    ['remote-ui', 'blocked'],
    ['bundle', 'unverified'],
    ['in_progress', 'pending'],
    ['queued', 'pending'],
    ['cancelled', 'unverified'],
    ['failed', 'failed'],
    ['different-flow', 'unverified'],
    ['failed-build', 'blocked'],
  ]) {
    const { matrix, report } = fixture();
    Object.assign(matrix.checks[0], { platform: 'ios', level: 'flow', requiredHost: host });
    Object.assign(matrix.sources[0], { platform: 'ios', kind: 'ios-flow' });
    report.platform = 'ios';
    for (const step of report.steps) step.executionHost = host;
    if (change === 'old-sha') matrix.sources[0].sha = report.sha = 'b'.repeat(40);
    if (change === 'remote-build') delete report.steps[0].executionHost;
    if (change === 'remote-ui') report.steps[1].executionHost = 'e'.repeat(64);
    if (change === 'bundle') report.steps.pop();
    if (change === 'different-flow') report.steps[1].scenarioId = 'other';
    if (change === 'failed-build') report.steps.push({ ...report.steps[0], passed: false });
    if (['in_progress', 'queued', 'cancelled', 'failed'].includes(change)) report.status = change;
    const result = evaluateMatrix(matrix, new Map([['web', report]]));
    assert.equal(result.checks[0].status, expected, change);
    assert.equal(result.passed, change === 'matching', change);
  }
});

test('another scenario failing in the same report does not fail a check whose own scenarios passed', () => {
  const { matrix, report } = fixture();
  report.status = 'failed';
  report.scenarios.push({ id: 'login', passed: false });
  report.steps.push({ kind: 'scenario', phase: 'candidate', scenarioId: 'login', passed: false });
  matrix.checks.push({ ...matrix.checks[0], id: 'login-render', feature: 'login', scenarios: ['login'] });
  const mixed = evaluateMatrix(matrix, new Map([['web', report]]));
  assert.deepEqual(
    mixed.checks.map(({ id, status }) => [id, status]),
    [
      ['home-render', 'passed'],
      ['login-render', 'failed'],
    ],
  );
  assert.equal(mixed.passed, false);
  // 시나리오에 속하지 않은 단계가 실패했다면 보고서 전체의 실패다.
  report.steps.push({ kind: 'cleanup', phase: 'candidate', passed: false });
  assert.equal(evaluateMatrix(matrix, new Map([['web', report]])).checks[0].status, 'failed');
});

test('policy may prioritize an unmet check but cannot hide failures, pass a check or run a command', () => {
  const checks = [
    { id: 'apk', status: 'passed' },
    { id: 'ui', status: 'failed', reason: 'menu mismatch' },
    { id: 'lint', status: 'pending' },
    { id: 'mac', status: 'blocked' },
  ];
  assert.equal(recommendNext(checks, { prioritize: ['apk'] }).checkId, 'ui');
  assert.equal(recommendNext(checks, { prioritize: ['lint'] }).action, 'wait');
  assert.equal(recommendNext(checks, { prioritize: ['mac'] }).action, 'handback');
  for (const policy of [
    null,
    { command: 'build' },
    { passed: true },
    { prioritize: ['other'] },
    { prioritize: ['ui', 'ui'] },
  ])
    assert.equal(recommendNext(checks, policy).action, 'handback');
  assert.deepEqual(recommendNext([checks[0]]), { action: 'none' });
});
