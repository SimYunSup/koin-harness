#!/usr/bin/env node
// 기능·플랫폼·검사 수준별 증거를 합친다. 화면 진입을 사용자 여정 성공으로 승격하지 않는다.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const LEVELS = {
  'web-screen': ['render'],
  'maestro-flow': ['flow'],
  'ios-flow': ['flow'],
  'api-smoke': ['api-smoke'],
  'contract-test': ['contract'],
  journey: ['journey', 'auth', 'empty-error', 'continuity', 'posture'],
};
const PLATFORMS = new Set(['web', 'android', 'ios', 'api']);
const SHA = /^[a-f0-9]{40}$/i;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

export function validateMatrix(matrix) {
  requireValue(
    matrix?.schemaVersion === 2,
    'Matrix schemaVersion must be 2; pin targetSha independently on each check',
  );
  requireValue(Array.isArray(matrix.sources), 'Matrix sources must be an array');
  requireValue(Array.isArray(matrix.checks) && matrix.checks.length > 0, 'Matrix must contain acceptance checks');
  const sources = new Map();
  for (const source of matrix.sources) {
    requireValue(
      typeof source.id === 'string' && source.id && !sources.has(source.id),
      'Source ids must be unique nonempty strings',
    );
    requireValue(
      source.invalidated === undefined ||
        (Array.isArray(source.invalidated) && source.invalidated.every((id) => typeof id === 'string' && id)),
      `Invalid invalidated scenarios: ${source.id}`,
    );
    requireValue(
      PLATFORMS.has(source.platform) &&
        Object.hasOwn(LEVELS, source.kind) &&
        typeof source.sha === 'string' &&
        SHA.test(source.sha),
      `Invalid source provenance: ${source.id}`,
    );
    requireValue(typeof source.path === 'string' && source.path, `Source report path missing: ${source.id}`);
    sources.set(source.id, source);
  }
  const ids = new Set();
  for (const check of matrix.checks) {
    requireValue(
      typeof check.id === 'string' && check.id && !ids.has(check.id),
      'Check ids must be unique nonempty strings',
    );
    requireValue(
      typeof check.feature === 'string' && check.feature && PLATFORMS.has(check.platform),
      `Invalid feature/platform: ${check.id}`,
    );
    requireValue(typeof check.targetSha === 'string' && SHA.test(check.targetSha), `Missing target SHA: ${check.id}`);
    requireValue(
      check.requiredHost === undefined ||
        (check.platform === 'ios' &&
          check.level === 'flow' &&
          typeof check.requiredHost === 'string' &&
          /^[a-f0-9]{64}$/.test(check.requiredHost)),
      `Invalid host constraint: ${check.id}`,
    );
    requireValue(
      Object.values(LEVELS).some((levels) => levels.includes(check.level)),
      `Unknown check level: ${check.id}`,
    );
    requireValue(check.source === null || sources.has(check.source), `Unknown source: ${check.id}`);
    requireValue(
      Array.isArray(check.scenarios) && check.scenarios.every((id) => typeof id === 'string' && id),
      `Invalid scenarios: ${check.id}`,
    );
    requireValue(check.source === null || check.scenarios.length > 0, `Linked check needs scenarios: ${check.id}`);
    ids.add(check.id);
  }
  return matrix;
}

export function evaluateMatrix(matrix, reports) {
  validateMatrix(matrix);
  const sources = new Map(matrix.sources.map((source) => [source.id, source]));
  const checks = matrix.checks.map((check) => {
    const result = (status, reason) => ({ ...check, status, reason });
    if (check.source === null) return result('unverified', 'No execution evidence is connected');
    const source = sources.get(check.source);
    if (source.sha.toLowerCase() !== check.targetSha.toLowerCase())
      return result('blocked', 'Source is not the requested target commit');
    if (source.platform !== check.platform || !LEVELS[source.kind].includes(check.level)) {
      return result('blocked', 'Evidence platform or verification level does not satisfy this check');
    }
    const report = reports.get(source.id);
    if (!report) return result('unverified', 'Report has not been collected');
    if (report.readError) return result('blocked', report.readError);
    if (
      report.platform !== source.platform ||
      typeof report.sha !== 'string' ||
      report.sha.toLowerCase() !== source.sha.toLowerCase()
    ) {
      return result('blocked', 'Report platform/commit does not match the declared source');
    }
    if (['queued', 'in_progress'].includes(report.status)) return result('pending', 'Execution is not complete');
    if (report.status === 'cancelled') return result('unverified', 'Execution was cancelled');
    if (!['passed', 'failed', 'blocked'].includes(report.status)) return result('blocked', 'Unknown execution status');
    if (!Array.isArray(report.scenarios) || !Array.isArray(report.steps))
      return result('blocked', 'Report has no scenario execution evidence');
    if (report.status === 'blocked') return result('blocked', report.errors?.[0] ?? 'Execution was blocked');
    const builds = report.steps.filter((step) => step.kind === 'build' && step.phase === 'candidate');
    if (!builds.length || builds.some((step) => step.passed !== true))
      return result('blocked', 'No complete successful candidate build');
    if (check.requiredHost && builds.some((step) => step.executionHost !== check.requiredHost))
      return result('blocked', 'Build did not run on the required host');
    let missing;
    for (const id of check.scenarios) {
      const scenarios = report.scenarios.filter((scenario) => scenario.id === id);
      const steps = report.steps.filter(
        (step) => step.kind === 'scenario' && step.phase === 'candidate' && step.scenarioId === id,
      );
      if (scenarios.length !== 1 || steps.length === 0) {
        missing ??= `Scenario execution missing or ambiguous: ${id}`;
        continue;
      }
      if (check.requiredHost && steps.some((step) => step.executionHost !== check.requiredHost))
        return result('blocked', `Scenario did not run on the required host: ${id}`);
      if (scenarios[0].passed !== true || steps.some((step) => step.passed !== true))
        return result('failed', `Scenario failed: ${id}`);
      if (
        (source.kind === 'journey' || source.kind === 'contract-test') &&
        (!Array.isArray(scenarios[0].levels) || !scenarios[0].levels.includes(check.level))
      ) {
        missing ??= `Producer did not attest verification level ${check.level}: ${id}`;
      }
      if (source.invalidated?.includes(id)) missing ??= `Earlier evidence invalidated by a later observation: ${id}`;
    }
    if (missing) return result('unverified', missing);
    // 같은 보고서의 다른 시나리오만 실패했다면 이 검사의 판정은 대상 시나리오의 실행 근거를 따른다.
    const failedSteps = report.steps.filter((step) => step.passed !== true);
    if (
      report.status !== 'passed' &&
      !(
        failedSteps.length &&
        failedSteps.every((step) => step.kind === 'scenario' && !check.scenarios.includes(step.scenarioId))
      )
    )
      return result('failed', 'Producer reported a failed execution');
    return result('passed', 'Every declared scenario has successful matching command evidence');
  });
  const counts = Object.fromEntries(
    ['passed', 'failed', 'blocked', 'unverified', 'pending'].map((status) => [
      status,
      checks.filter((check) => check.status === status).length,
    ]),
  );
  return { schemaVersion: 2, passed: checks.every((check) => check.status === 'passed'), counts, checks };
}

// The policy ranks checks only. It cannot provide a verdict, a command, or a host.
export function recommendNext(checks, policy = {}) {
  if (
    !policy ||
    typeof policy !== 'object' ||
    Array.isArray(policy) ||
    Object.keys(policy).some((key) => key !== 'prioritize')
  )
    return { action: 'handback', reason: 'Invalid policy' };
  const order = Object.hasOwn(policy, 'prioritize') ? policy.prioritize : [];
  const byId = new Map(checks.map((check) => [check.id, check]));
  if (!Array.isArray(order) || order.some((id) => !byId.has(id)) || new Set(order).size !== order.length)
    return { action: 'handback', reason: 'Invalid priority list' };
  const check =
    order.map((id) => byId.get(id)).find((item) => item.status !== 'passed') ??
    checks.find((item) => item.status !== 'passed');
  if (!check) return { action: 'none' };
  const action =
    { failed: 'request-check', unverified: 'request-check', pending: 'wait', blocked: 'handback' }[check.status] ??
    'handback';
  return { action, checkId: check.id, reason: check.reason };
}
const cell = (value) => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
export function renderMatrix(report) {
  return [
    '# 통합 검증 범위',
    '',
    '기능별 화면·흐름·API·인증·오류/빈 상태·연속성·접힘 검증을 구분한다. 연결하지 않은 증거는 통과가 아니다.',
    '',
    '| 기능 | 플랫폼 | 검사 수준 | 상태 | 근거 / 사유 |',
    '| --- | --- | --- | --- | --- |',
    ...report.checks.map(
      (check) =>
        `| ${cell(check.feature)} | ${check.platform} | ${check.level} | ${check.status} | ${cell(check.source ?? '-')} / ${cell(check.reason)} |`,
    ),
    '',
  ].join('\n');
}

async function main([manifestPath, outputPath, ...args]) {
  let policy = {};
  const index = args.indexOf('--policy');
  if (index !== -1) {
    requireValue(index === args.length - 2, '--policy requires one final JSON path');
    try {
      policy = JSON.parse(await readFile(args[index + 1], 'utf8'));
    } catch {
      policy = null;
    }
    args.splice(index);
  }
  const [markdownPath, ...extra] = args;
  requireValue(
    manifestPath && outputPath && extra.length === 0,
    'Usage: verify-matrix.mjs MATRIX.json RESULT.json [RESULT.md] [--policy POLICY.json]',
  );
  const matrix = validateMatrix(JSON.parse(await readFile(manifestPath, 'utf8')));
  const reports = new Map();
  for (const source of matrix.sources) {
    const filename = path.resolve(path.dirname(path.resolve(manifestPath)), source.path);
    try {
      reports.set(source.id, JSON.parse(await readFile(filename, 'utf8')));
    } catch (error) {
      if (error.code !== 'ENOENT')
        reports.set(source.id, { readError: `Could not read report ${source.id}: ${error.message}` });
    }
  }
  const report = evaluateMatrix(matrix, reports);
  report.next = recommendNext(report.checks, policy);
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  if (markdownPath) await writeFile(markdownPath, renderMatrix(report));
  console.log(JSON.stringify({ passed: report.passed, counts: report.counts, next: report.next }));
  process.exitCode = report.passed ? 0 : 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
