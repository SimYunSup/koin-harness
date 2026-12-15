#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openBrowserSession } from './web-explore-browser.mjs';
import { createPlanner, DEPLOYED_STAGE, plannerView, validateDecision } from './web-explore-policy.mjs';
import { signInDeployedStage, stageConfig, stagePreflight } from './web-screen-auth.mjs';
import { beginScreenRun, verifyRevisions } from './web-screen-evidence.mjs';
import { killTree, startServer, waitFor, waitForServer } from './web-scenario.mjs';

const ORIGIN = 'http://localhost:3000';
const MAX_STEPS = 800;
const TOTAL_MS = 120 * 60_000;
const MAX_CANDIDATES = 5;
// Each model-driven finding costs a replay and ends the run at the budget. A missing login guard is
// found on load and bounded by the catalog's login screens, so it never cuts a sweep short.
const budgeted = (found) => found.filter((item) => item.signature !== 'anonymous-protected-screen').length;
const MAX_CONSECUTIVE_REJECTIONS = 4;
const MEMORY_RUNS = 60;
const REPORT_LIMIT = 2 * 1024 * 1024;
const USAGE =
  'Usage: web-explore.mjs --checkout DIR --out GIT_IGNORED_DIR [--access anonymous|authenticated] [--viewport desktop|mobile] [--steps N<=800] [--all-screens [--steps-per-entry N<=20] [--screen CATALOG_PATH]...] [--deployed-stage]';
const SAFE_ROUTE_PARTS = new Set(
  '404 add applicants apply articles auth benefitstore bus cafeteria callvan campusinfo category chat city clubs course create department edit email event events express findid findpw found graduation info language list lost lost-item modify modifyinfo my-applications my-created-posts new notification notifications participants phone policy privacy profile recruitment report result review reviews room route school search setting shop shops shuttle store team timetable webview'.split(
    ' ',
  ),
);

function routeShape(href) {
  const segments = new URL(href).pathname.split('/').filter(Boolean);
  return `/${segments
    .slice(0, 8)
    .map((segment) => (SAFE_ROUTE_PARTS.has(segment) ? segment : ':page'))
    .join('/')}`;
}

const routePath = (url) => new URL(url, ORIGIN).pathname.replace(/\/+$/, '') || '/';

function stateWithView(state) {
  return { ...state, view: routeShape(state.href) };
}

// Uncaught errors the app reported (blocked Sentry event envelopes) between two counter snapshots,
// with what each envelope said (type, message, innermost frame).
function noteReported(state, session, start, end) {
  const from = start?.reportedError ?? 0;
  const to = end?.reportedError ?? 0;
  state.reportedErrors = to - from;
  if (to > from) state.errorReports = session.errorReports?.(from, to) ?? [];
}

function sameControl(a, b) {
  return (
    a.index === b.index && a.role === b.role && a.intent === b.intent && a.region === b.region && a.href === b.href
  );
}

const controlKey = (view, control) => `${view}|${control.intent}|${control.role}|${control.region}`;

function availableActions(state, attempts, memory, allowStop, skipRoutes) {
  const prior = (list, control) =>
    list.some((item) => item.href === state.href && item.control && sameControl(item.control, control));
  const blocked = attempts.filter((item) => item.blocked);
  // Ids stay the DOM order index; a control whose press was blocked is withheld from the planner.
  const controls = state.controls
    .map((control, index) => {
      const key = controlKey(state.view, control);
      return {
        ...control,
        id: index + 1,
        repeated: prior(attempts, control),
        tried: (memory?.tried.get(key) ?? 0) + attempts.filter((item) => item.key === key).length,
        withheld: prior(blocked, control),
      };
    })
    .filter((control) => !control.withheld && !(control.href && skipRoutes?.has(routePath(control.href))));
  const moves = [];
  if (controls.length) moves.push('click');
  const allowed = (action) => !blocked.some((item) => item.href === state.href && item.action === action);
  if (state.canGoBack && allowed('back')) moves.push('back');
  if (state.canScrollUp && allowed('scroll-up')) moves.push('scroll-up');
  if (state.canScrollDown && allowed('scroll-down')) moves.push('scroll-down');
  if (state.authPrompt && allowed('confirm-auth')) moves.push('confirm-auth');
  // A generous budget is only useful if it is spent: `stop` is offered for the last quarter only.
  return { controls, actions: allowStop ? ['stop', ...moves] : moves };
}

// CDP fails every blocked request, so a block never reaches Stage. It only marks the step
// as unable to substantiate a finding and withholds that control for the rest of the run.
function blockedDelta(before, after) {
  const delta = Object.fromEntries(
    ['mutation', 'navigation', 'failedRead']
      .map((key) => [key, after[key] - before[key]])
      .filter(([, value]) => value > 0),
  );
  return Object.keys(delta).length ? delta : null;
}

// Loading a screen can attempt embedded navigation before the same-origin UI settles.
// The deployed app may also emit telemetry. CDP blocks and records both.
function loadBlock(start, settled, deployed) {
  const delta = blockedDelta(
    { ...start, navigation: settled.navigation, mutation: deployed ? settled.mutation : start.mutation },
    settled,
  );
  if (!delta) return null;
  return delta.mutation || delta.navigation ? 'policy-blocked' : 'read-failed';
}

function startupBlock(session, deployed) {
  return loadBlock(
    session.initialCounters ?? { mutation: 0, navigation: 0, failedRead: 0 },
    session.counters(),
    deployed,
  );
}

const EXPECTED_CAPABILITY = {
  passwordChange: 'password-change-form',
  search: 'search-field',
  login: 'login-form',
};

// Findings use browser-observable invariants, never a model-authored verdict. No
// pathname is assumed for an intent. A reauthentication prompt can be a legitimate
// intermediate step; compare the destination only after completing it.
// `protectedViews` (anonymous runs only) holds the route shapes the catalog marks login-only:
// arriving on one without a login form or prompt means its content rendered without a session.
export function findCandidate(before, after, step, originalIntent, protectedViews) {
  if (after.renderedError && !before?.renderedError) return { signature: 'rendered-error-boundary' };
  // `reportedErrors` counts only what this load or step reported, so an earlier error is not reported again.
  if (after.reportedErrors > 0)
    return {
      signature: 'uncaught-error-reported',
      ...(after.errorReports?.length ? { errors: after.errorReports.slice(0, 3) } : {}),
    };
  if (
    protectedViews?.has(after.view) &&
    after.view !== before?.view &&
    !after.authPrompt &&
    !after.capabilities.includes('login-form')
  )
    return { signature: 'anonymous-protected-screen' };
  if (after.overflow && !before?.overflow) return { signature: 'horizontal-page-overflow' };
  if (!step || !before) return null;
  const goal = originalIntent?.goal ?? step.goal;
  const intent = originalIntent?.control?.intent ?? step.control?.intent;
  const capability = EXPECTED_CAPABILITY[intent];
  if (
    capability &&
    goal === 'navigate' &&
    !after.authPrompt &&
    after.href !== before.href &&
    !after.capabilities.includes(capability) &&
    after.surfaces.some((surface) => surface !== intent) &&
    !after.surfaces.includes(intent)
  )
    return { signature: 'intent-destination-mismatch', expected: capability };
  // A sign-in gate the click opened (anonymous use of a members-only link) is the link's answer.
  if (
    step.control?.expectation === 'navigation' &&
    before.href === after.href &&
    !after.authPrompt &&
    before.shownDialog === after.shownDialog &&
    !(after.capabilities.includes('login-prompt') && !before.capabilities.includes('login-prompt'))
  )
    return { signature: 'navigation-did-not-complete' };
  const state = { expand: 'expanded', collapse: 'collapsed', select: 'selected' }[step.control?.expectation];
  const observed = step.control && after.controls.find((item) => sameControl(item, step.control));
  if (state && observed && observed.state === step.control.state && before.href === after.href)
    return { signature: 'announced-control-state-unchanged', expected: state };
  return null;
}

function fingerprint(state) {
  return JSON.stringify([
    state.href,
    state.surfaces,
    state.capabilities,
    state.renderedError,
    state.overflow,
    state.shownDialog,
    Boolean(state.authPrompt),
  ]);
}

const controlLabel = (control) => control && { intent: control.intent, role: control.role, region: control.region };

function traceRow(step, before, after, outcome, blocked, reportedErrors) {
  return {
    action: step.action,
    goal: step.goal,
    intent: step.control?.intent ?? null,
    control: controlLabel(step.control) ?? null,
    occurrence: step.occurrence ?? null,
    from: before.view,
    to: after?.view ?? null,
    outcome,
    ...(after && before.view === after.view && before.href !== after.href ? { sameViewUrlChanged: true } : {}),
    ...(blocked ? { blocked } : {}),
    ...(reportedErrors ? { reportedErrors } : {}),
  };
}

async function perform(session, before, step) {
  const counters = session.counters();
  let acted;
  try {
    acted = await session.perform(step.action, step.control, before);
  } catch (error) {
    if (!blockedDelta(counters, session.counters())) throw error;
    acted = true;
  }
  let after;
  try {
    after = stateWithView(await session.observe());
  } catch (error) {
    const blocked = blockedDelta(counters, session.counters());
    if (blocked) return { outcome: 'policy-blocked', after: undefined, blocked };
    throw error;
  }
  const end = session.counters();
  const blocked = blockedDelta(counters, end);
  noteReported(after, session, counters, end);
  const { reportedErrors } = after;
  const outcome = !acted
    ? 'stale-control'
    : fingerprint(before) !== fingerprint(after) ||
        before.scrollTop !== after.scrollTop ||
        JSON.stringify(before.controls) !== JSON.stringify(after.controls)
      ? 'changed'
      : 'unchanged';
  return { after, outcome, blocked, reportedErrors };
}

async function screenshot(session, capture, name) {
  if (!capture) return null;
  try {
    await capture(session, name);
    return name;
  } catch {
    return null;
  }
}

async function replay(openSession, candidate, capture, signal, deployed, protectedViews) {
  let session;
  try {
    signal?.throwIfAborted();
    session = await openSession(candidate.entry);
    let state = stateWithView(await session.observe());
    noteReported(state, session, session.initialCounters, session.counters());
    if (startupBlock(session, deployed)) return { status: 'blocked', screenshot: null };
    let finding = findCandidate(null, state, undefined, undefined, protectedViews);
    let promptIntent;
    for (const { step, before, after } of candidate.prefix) {
      signal?.throwIfAborted();
      if (fingerprint(state) !== before) return { status: 'diverged', screenshot: null };
      const control =
        step.control &&
        state.controls.find(
          (row) =>
            sameControl(row, step.control) &&
            row.state === step.control.state &&
            row.expectation === step.control.expectation,
        );
      if (step.control && !control) return { status: 'diverged', screenshot: null };
      const result = await perform(session, state, { ...step, control });
      if (!result.after) return { status: 'blocked', screenshot: null };
      if (result.outcome === 'stale-control' || fingerprint(result.after) !== after)
        return { status: 'diverged', screenshot: null };
      finding = result.blocked
        ? null
        : findCandidate(
            state,
            result.after,
            step,
            step.action === 'confirm-auth' ? promptIntent : undefined,
            protectedViews,
          );
      if (!state.authPrompt && result.after.authPrompt) promptIntent = step;
      else if (!result.after.authPrompt) promptIntent = undefined;
      state = result.after;
    }
    if (
      fingerprint(state) !== candidate.state ||
      finding?.signature !== candidate.signature ||
      finding?.expected !== candidate.expected
    )
      return { status: 'diverged', screenshot: null };
    return { status: 'matched', screenshot: await screenshot(session, capture, `02-replay-${candidate.number}.png`) };
  } catch {
    return { status: 'unavailable', screenshot: null };
  } finally {
    await session?.close();
  }
}

// Testing seam: inject the planner and a fixture browser without changing the
// production decision schema, action validation, evidence classification or replay.
// `memory` carries earlier runs' coverage ({tried, views} Maps) so the planner leaves covered ground.
// With `entries`, every listed screen is opened in turn and explored for `stepsPerEntry` decisions
// (one browser session, re-opened only when a screen breaks it); each candidate replays from its screen.
// `protectedViews` is set for anonymous runs only (see `loginOnlyViews`).
export async function explore({
  openSession,
  planner,
  steps = 12,
  capture,
  signal,
  deployed = false,
  memory,
  entries,
  stepsPerEntry = 6,
  protectedViews,
  skipRoutes,
  coveredRoutes,
}) {
  const sweep = Array.isArray(entries) && entries.length > 0;
  const segments = sweep
    ? entries.map((entry) => ({ entry, budget: stepsPerEntry }))
    : [{ entry: undefined, budget: steps }];
  const trace = [];
  const attempts = [];
  const found = [];
  const visits = new Map();
  const coverage = [];
  let prefix = [];
  let currentEntry;
  let termination = sweep ? 'entries-complete' : 'step-budget';
  let rejections = 0;
  let used = 0;
  let session;
  let network;
  let requests = [];
  const visitedViews = () => {
    const merged = new Map(memory?.views ?? []);
    for (const [view, count] of visits) merged.set(view, (merged.get(view) ?? 0) + count);
    return [...merged]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 40)
      .map(([view, count]) => ({ view, visits: count }));
  };
  const record = async (finding, state, steps = []) => {
    if (
      found.some(
        (item) =>
          item.signature === finding.signature && item.view === state.view && item.expected === finding.expected,
      )
    )
      return;
    const number = found.length + 1;
    found.push({
      ...finding,
      number,
      entry: currentEntry,
      state: fingerprint(state),
      view: state.view,
      prefix: prefix.slice(),
      reproduction: { steps, capabilities: state.capabilities, surfaces: state.surfaces },
      screenshot: await screenshot(session, capture, `01-observed-${number}.png`),
    });
  };
  // Request logs are per browser; merge them so a reopened browser does not drop earlier screens.
  const totals = new Map();
  let seen = new Map();
  const logNow = () => new Map((session?.requestLog?.() ?? []).map(({ request, count }) => [request, count]));
  const collect = () => {
    if (!session) return;
    network = session.counters();
    for (const [request, count] of logNow()) {
      totals.set(request, (totals.get(request) ?? 0) + count - (seen.get(request) ?? 0));
      seen.set(request, count);
    }
    requests = [...totals].map(([request, count]) => ({ request, count }));
  };
  const closeSession = async () => {
    collect();
    await session?.close();
    session = undefined;
    seen = new Map();
  };
  // What a screen's own load and steps triggered, minus telemetry and static assets.
  const issuesSince = (start) =>
    [...logNow()]
      .filter(
        ([request, count]) => count > (start.get(request) ?? 0) && !/^external GET |^blocked-target$/.test(request),
      )
      .map(([request, count]) => ({ request, count: count - (start.get(request) ?? 0) }));
  try {
    for (const segment of segments) {
      if (signal?.aborted) {
        termination = 'timeout';
        break;
      }
      if (budgeted(found) >= MAX_CANDIDATES) {
        termination = 'candidate-budget';
        break;
      }
      if (used >= steps) {
        termination = 'step-budget';
        break;
      }
      // Covered screens are not opened again this cycle, but other screens may still navigate through them.
      const entryRoute = routePath(segment.entry);
      const skip =
        sweep && (skipRoutes?.get(entryRoute) ?? (coveredRoutes?.has(entryRoute) ? 'already-covered' : undefined));
      if (skip) {
        coverage.push({ entry: segment.entry, view: null, steps: 0, outcome: skip });
        continue;
      }
      currentEntry = segment.entry;
      prefix = [];
      let traceStart = trace.length;
      let before;
      let block;
      let start = logNow();
      try {
        if (!session) {
          session = await openSession(segment.entry);
          start = new Map();
          before = stateWithView(await session.observe());
          noteReported(before, session, session.initialCounters, session.counters());
          block = startupBlock(session, deployed);
        } else {
          const counters = session.counters();
          await session.goto(segment.entry);
          before = stateWithView(await session.observe());
          noteReported(before, session, counters, session.counters());
          block = loadBlock(counters, session.counters(), deployed);
        }
      } catch (error) {
        if (signal?.aborted) {
          termination = 'timeout';
          break;
        }
        if (!sweep) throw error;
        coverage.push({
          entry: segment.entry,
          view: null,
          steps: 0,
          outcome: 'unavailable',
          // Harness step labels only (e.g. which wait timed out); never page content.
          reason: String(error?.message ?? 'unavailable').slice(0, 120),
          issues: issuesSince(start),
        });
        await closeSession();
        continue;
      }
      const entryView = before.view;
      visits.set(entryView, (visits.get(entryView) ?? 0) + 1);
      if (block) {
        if (!sweep) {
          termination = block;
          break;
        }
        coverage.push({ entry: segment.entry, view: entryView, steps: 0, outcome: block, issues: issuesSince(start) });
        continue;
      }
      const redirected = skipRoutes?.get(routePath(before.href));
      if (redirected) {
        coverage.push({ entry: segment.entry, view: entryView, steps: 0, outcome: redirected });
        continue;
      }
      const baselineFinding = findCandidate(null, before, undefined, undefined, protectedViews);
      if (baselineFinding) await record(baselineFinding, before);
      let end = 'step-budget';
      let reason;
      let index = 0;
      let consecutiveRejections = 0;
      let promptIntent;
      while (index < segment.budget && used < steps) {
        if (budgeted(found) >= MAX_CANDIDATES) {
          end = 'candidate-budget';
          break;
        }
        if (signal?.aborted) {
          end = 'timeout';
          break;
        }
        const left = Math.min(segment.budget - index, steps - used);
        const available = availableActions(
          before,
          attempts,
          memory,
          left <= Math.max(3, Math.ceil(segment.budget / 4)),
          skipRoutes,
        );
        if (!available.actions.some((action) => action !== 'stop')) {
          end = 'no-controls';
          break;
        }
        let decision;
        try {
          decision = validateDecision(
            await planner(plannerView(before, available, trace, left, visitedViews())),
            available,
          );
        } catch (error) {
          if (signal?.aborted) {
            end = 'timeout';
            break;
          }
          if (error?.code === 'PLANNER_UNAVAILABLE') {
            end = 'planner-failed';
            break;
          }
          if (error?.code !== 'INVALID_OMP_DECISION') throw error;
          // A malformed reply never acts; it does not spend an exploration step.
          rejections += 1;
          consecutiveRejections += 1;
          if (consecutiveRejections >= MAX_CONSECUTIVE_REJECTIONS) {
            end = 'planner-rejected';
            break;
          }
          continue;
        }
        consecutiveRejections = 0;
        index += 1;
        used += 1;
        if (decision.action === 'stop') {
          end = 'planner-stopped';
          break;
        }
        const control = decision.action === 'click' ? before.controls[decision.control - 1] : undefined;
        const occurrence =
          control &&
          before.controls
            .slice(0, decision.control)
            .filter(
              (item) => item.intent === control.intent && item.role === control.role && item.region === control.region,
            ).length;
        const step = { action: decision.action, goal: decision.goal, control, occurrence };
        const attempt = {
          href: before.href,
          action: step.action,
          control,
          key: control && controlKey(before.view, control),
          blocked: false,
        };
        attempts.push(attempt);
        let result;
        try {
          result = await perform(session, before, step);
        } catch (error) {
          if (signal?.aborted) {
            end = 'timeout';
            break;
          }
          if (!sweep) throw error;
          // A screen that never settles after a step ends only that screen; the sweep goes on in a fresh browser.
          end = 'unavailable';
          // Harness step labels only (e.g. which wait timed out); never page content.
          reason = String(error?.message ?? 'unavailable').slice(0, 120);
          break;
        }
        const { after, outcome, blocked, reportedErrors } = result;
        const row = traceRow(step, before, after, outcome, blocked, reportedErrors);
        if (sweep) row.entry = segment.entry;
        trace.push(row);
        if (!after) {
          end = 'policy-blocked';
          break;
        }
        attempt.blocked = Boolean(blocked);
        const nextRoute = routePath(after.href);
        const exclusion = skipRoutes?.get(nextRoute);
        if (exclusion && nextRoute !== routePath(before.href)) {
          row.exclusion = exclusion;
          attempt.blocked = true;
          if (index >= segment.budget || used >= steps) {
            end = exclusion;
            break;
          }
          // Restart at the original entry without replaying the excluded action.
          // Keep the attempted control withheld, but start a clean reproduction path.
          try {
            const counters = session.counters();
            await session.goto(segment.entry);
            const restored = stateWithView(await session.observe());
            const failure = loadBlock(counters, session.counters(), deployed);
            const restoredExclusion = skipRoutes.get(routePath(restored.href));
            if (failure || restoredExclusion) {
              end = failure ?? restoredExclusion;
              break;
            }
            before = restored;
            prefix = [];
            traceStart = trace.length;
            promptIntent = undefined;
          } catch {
            end = signal?.aborted ? 'timeout' : 'unavailable';
            await closeSession();
            break;
          }
          continue;
        }
        visits.set(after.view, (visits.get(after.view) ?? 0) + 1);
        if (outcome !== 'stale-control') {
          const finding = blocked
            ? null
            : findCandidate(
                before,
                after,
                step,
                step.action === 'confirm-auth' ? promptIntent : undefined,
                protectedViews,
              );
          prefix.push({ step, before: fingerprint(before), after: fingerprint(after) });
          if (finding) await record(finding, after, trace.slice(traceStart));
          if (!before.authPrompt && after.authPrompt) promptIntent = step;
          else if (!after.authPrompt) promptIntent = undefined;
        }
        before = after;
      }
      if (!sweep) {
        termination = end;
        break;
      }
      coverage.push({
        entry: segment.entry,
        view: entryView,
        steps: index,
        outcome: end,
        ...(reason ? { reason } : {}),
        issues: issuesSince(start),
      });
      if (['timeout', 'planner-failed', 'candidate-budget'].includes(end)) {
        termination = end;
        break;
      }
      // The page could not be observed after a blocked request or a step; continue on a fresh browser.
      if (end === 'policy-blocked' || end === 'unavailable') await closeSession();
    }
    collect();
  } finally {
    await session?.close();
  }

  const evidence = {
    status: 'no-candidates',
    termination,
    trace,
    network,
    requests,
    rejections,
    ...(sweep ? { coverage } : {}),
    candidates: [],
    screenshots: [],
  };
  for (const candidate of found) {
    const confirmation = await replay(openSession, candidate, capture, signal, deployed, protectedViews);
    const status = confirmation.status === 'matched' ? 'reproduced' : 'suspected';
    evidence.candidates.push({
      status,
      signature: candidate.signature,
      expected: candidate.expected ?? null,
      ...(candidate.errors ? { errors: candidate.errors } : {}),
      view: candidate.view,
      ...(sweep ? { entry: candidate.entry } : {}),
      replay: confirmation.status,
      reproduction: candidate.reproduction,
      observed: candidate.screenshot,
      repeated: confirmation.screenshot,
    });
    evidence.screenshots.push(...[candidate.screenshot, confirmation.screenshot].filter(Boolean));
  }
  if (evidence.candidates.length)
    evidence.status = evidence.candidates.some((item) => item.status === 'reproduced') ? 'reproduced' : 'suspected';
  return evidence;
}

const ENTRY_PATH = /^\/(?:[a-z0-9-]+(?:\/[a-z0-9-]+)*)?$/;
const entryAllowed = (view) =>
  ENTRY_PATH.test(view) &&
  view
    .split('/')
    .filter(Boolean)
    .every((part) => SAFE_ROUTE_PARTS.has(part));

/**
 * Earlier reports in the same git-ignored parent give coverage: how often each control was
 * pressed and each view reached, and which entry each run used. Only normalized views,
 * control intents/roles/regions and counts are read; no URL, text or screenshot.
 * Entries come only from runs with the same access, so an anonymous run never starts on a signed-in page.
 */
export async function loadMemory(reportsDir, exclude, access = 'anonymous', scope) {
  const tried = new Map();
  const views = new Map();
  const entries = new Map();
  const entryViews = new Set();
  // Sweep coverage of the latest cycle only: a finished cycle starts over (see `sweepScope`).
  let coveredEntries = new Set();
  let sweepCycle = 0;
  if (scope && !scope.appSha) return { tried, views, entries, entryViews, coveredEntries, sweepCycle };
  const names = await readdir(reportsDir).catch(() => []);
  const runs = [];
  for (const name of names) {
    if (name === exclude) continue;
    const file = path.join(reportsDir, name, 'result.json');
    const info = await stat(file).catch(() => null);
    if (info?.isFile() && info.size <= REPORT_LIMIT) runs.push({ file, at: info.mtimeMs });
  }
  runs.sort((a, b) => b.at - a.at);
  for (const { file } of runs.slice(0, MEMORY_RUNS)) {
    let report;
    try {
      report = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      continue;
    }
    const sameAccess = (report?.access ?? 'anonymous') === access;
    if (
      scope &&
      (report?.target !== DEPLOYED_STAGE ||
        report.appSha !== scope.appSha ||
        !sameAccess ||
        report.viewport !== scope.viewport)
    )
      continue;
    if (
      scope &&
      report?.mode === 'all-screens' &&
      report.stepsPerEntry === scope.stepsPerEntry &&
      report.status !== 'harness-error' &&
      Array.isArray(report.coveredEntries)
    ) {
      const cycle = Number.isSafeInteger(report.sweepCycle) && report.sweepCycle > 0 ? report.sweepCycle : 0;
      if (cycle > sweepCycle) {
        sweepCycle = cycle;
        coveredEntries = new Set();
      }
      // Catalogue paths may carry Korean or upper-case segments; only membership against the catalogue matters.
      if (cycle === sweepCycle)
        for (const entry of report.coveredEntries)
          if (typeof entry === 'string' && entry.startsWith('/') && entry.length <= 200) coveredEntries.add(entry);
    }
    const entry = typeof report?.entry === 'string' && entryAllowed(report.entry) ? report.entry : '/';
    if (sameAccess) entries.set(entry, (entries.get(entry) ?? 0) + 1);
    for (const row of Array.isArray(report?.trace) ? report.trace : []) {
      for (const view of [row?.from, row?.to])
        if (typeof view === 'string' && view.length <= 200) {
          views.set(view, (views.get(view) ?? 0) + 1);
          if (sameAccess && entryAllowed(view)) entryViews.add(view);
        }
      const control = row?.control;
      if (typeof row?.from === 'string' && control && typeof control.intent === 'string') {
        const key = controlKey(row.from, control);
        if (key.length <= 300) tried.set(key, (tried.get(key) ?? 0) + 1);
      }
    }
  }
  return { tried, views, entries, entryViews, coveredEntries, sweepCycle };
}

/** Least-used static view (literal safe route, never a masked `:page`) reached earlier, `/` included. */
export function chooseEntry(memory, random = Math.random) {
  const options = new Set(['/', ...(memory.entryViews ?? [])]);
  const ranked = [...options].map((view) => [view, memory.entries.get(view) ?? 0]);
  const least = Math.min(...ranked.map(([, count]) => count));
  const pool = ranked.filter(([, count]) => count === least).map(([view]) => view);
  return pool[Math.floor(random() * pool.length)];
}

/**
 * Every registered web screen (`screens/web.json`) with a concrete same-origin path: disabled
 * screens and unresolved `:param` templates are skipped. Anonymous runs also open the signed-in
 * screens, so their login guard is reviewed too.
 */
export async function screenEntries(access, file = new URL('./screens/web.json', import.meta.url)) {
  const { screens } = JSON.parse(await readFile(file, 'utf8'));
  const paths = screens
    .filter(
      (screen) =>
        screen.access !== 'disabled' &&
        typeof screen.path === 'string' &&
        screen.path.startsWith('/') &&
        !screen.path.startsWith('//') &&
        !/[:?#\\]/.test(screen.path),
    )
    .map((screen) => screen.path);
  // Signed-in runs open the screens that need a session first.
  if (access === 'authenticated') paths.sort((a, b) => Number(isPublic(screens, a)) - Number(isPublic(screens, b)));
  return [...new Set(paths)];
}

const isPublic = (screens, path) => screens.find((screen) => screen.path === path)?.access === 'public';

/**
 * Route shapes of the catalogued screens marked `access: "login"`. An anonymous visit to one must end
 * in the login flow. A shape that a public screen shares is dropped, so a public screen is never flagged.
 */
export async function loginOnlyViews(file = new URL('./screens/web.json', import.meta.url)) {
  const { screens } = JSON.parse(await readFile(file, 'utf8'));
  const shapes = (access) =>
    screens
      .filter(
        (screen) =>
          screen.access === access &&
          typeof screen.path === 'string' &&
          screen.path.startsWith('/') &&
          !/[:?#\\]/.test(screen.path),
      )
      .map((screen) => routeShape(new URL(screen.path, ORIGIN).href));
  const open = new Set(shapes('public'));
  return new Set(shapes('login').filter((view) => !open.has(view)));
}

async function outputDirectory(checkout, relative) {
  const directory = path.resolve(checkout, relative);
  const inside = (value) => value && value !== '..' && !value.startsWith(`..${path.sep}`) && !path.isAbsolute(value);
  const rel = path.relative(checkout, directory);
  if (path.isAbsolute(relative) || !inside(rel)) throw new Error('--out must be relative to the checkout');
  const ignored = spawnSync('git', ['check-ignore', '-q', '--', rel], {
    cwd: checkout,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    stdio: 'ignore',
    windowsHide: true,
  });
  if (ignored.status !== 0) throw new Error('--out must be git-ignored');
  let ancestor = path.dirname(directory);
  for (;;) {
    const resolved = await realpath(ancestor).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (resolved) {
      if (resolved !== checkout && !inside(path.relative(checkout, resolved)))
        throw new Error('--out escapes the checkout');
      break;
    }
    ancestor = path.dirname(ancestor);
  }
  await mkdir(path.dirname(directory), { recursive: true });
  await mkdir(directory);
  return directory;
}

export async function stageRelease(origin, signal) {
  try {
    const response = await fetch(new URL('/api/health', origin), {
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (response.ok) {
      const { status, service, environment, release } = await response.json();
      if (
        status === 'ok' &&
        service === 'koin-web' &&
        environment === 'preview' &&
        typeof release === 'string' &&
        /^[0-9a-f]{40}$/.test(release)
      )
        return release;
    }
  } catch {
    // An unavailable or unversioned deployment cannot reuse prior coverage.
  }
  return null;
}

/** Open-issue routes are excluded everywhere: neither opened nor navigated to. */
function issueExclusions(value) {
  const skips = new Map();
  for (const entry of value.split('\n')) if (entryAllowed(entry)) skips.set(entry, 'open-issue');
  return skips;
}

/**
 * A scheduled sweep opens each screen once per cycle. When every screen without an open issue was
 * attempted, the next cycle starts empty so later runs keep exploring (the planner still prefers
 * controls that earlier runs pressed least).
 */
export function sweepScope(entries, memory, openIssues) {
  const covered = memory.coveredEntries;
  const finished = entries.every((entry) => covered.has(entry) || openIssues.has(routePath(entry)));
  return finished ? { cycle: memory.sweepCycle + 1, covered: new Set() } : { cycle: memory.sweepCycle, covered };
}

/** Entries this cycle attempted: everything but exclusions, interrupted runs and partial step budgets. */
const UNATTEMPTED = new Set(['already-covered', 'open-issue', 'planner-failed', 'timeout', 'candidate-budget']);

export function completedSweepEntries(previous, coverage, stepsPerEntry) {
  const completed = new Set(previous);
  for (const { entry, outcome, steps } of coverage) {
    if (UNATTEMPTED.has(outcome) || (outcome === 'step-budget' && steps !== stepsPerEntry)) continue;
    completed.add(entry);
  }
  return [...completed];
}

async function main() {
  const { values } = parseArgs({
    options: {
      checkout: { type: 'string' },
      out: { type: 'string' },
      access: { type: 'string', default: 'anonymous' },
      viewport: { type: 'string', default: 'desktop' },
      steps: { type: 'string' },
      'all-screens': { type: 'boolean', default: false },
      screen: { type: 'string', multiple: true },
      'steps-per-entry': { type: 'string', default: '6' },
      'deployed-stage': { type: 'boolean', default: false },
      port: { type: 'string', default: '3000' },
    },
  });
  const stepsPerEntry = Number(values['steps-per-entry']);
  // `--screen` narrows the sweep to catalogued paths, e.g. to recheck one finding.
  const catalogued = values['all-screens'] ? await screenEntries(values.access) : undefined;
  const entries = values.screen ? catalogued?.filter((entry) => values.screen.includes(entry)) : catalogued;
  const steps =
    values.steps === undefined
      ? entries
        ? Math.min(MAX_STEPS, entries.length * stepsPerEntry)
        : 300
      : Number(values.steps);
  if (
    (values.screen && (!entries || entries.length !== new Set(values.screen).size)) ||
    !values.checkout ||
    !values.out ||
    !['anonymous', 'authenticated'].includes(values.access) ||
    !['desktop', 'mobile'].includes(values.viewport) ||
    values.port !== '3000' ||
    !Number.isSafeInteger(steps) ||
    steps < 1 ||
    steps > MAX_STEPS ||
    !Number.isSafeInteger(stepsPerEntry) ||
    stepsPerEntry < 1 ||
    stepsPerEntry > 20
  )
    throw new Error(USAGE);
  const authenticated = values.access === 'authenticated';
  const deployed = values['deployed-stage'];
  const origin = deployed ? DEPLOYED_STAGE : ORIGIN;
  if (authenticated && !(process.env.KOIN_STAGE_LOGIN_ID && process.env.MAESTRO_USER_PASSWORD))
    throw new Error('Authenticated mode requires an approved KOIN_STAGE_LOGIN_ID and MAESTRO_USER_PASSWORD');
  const signal = AbortSignal.timeout(TOTAL_MS);
  const planner = createPlanner({ model: process.env.WEB_EXPLORE_MODEL, executable: process.env.OMP_BIN, signal });
  const checkout = await realpath(values.checkout);
  const identity = await beginScreenRun(checkout);
  const outDir = await outputDirectory(checkout, values.out);
  const issueRoutes = process.env.KOIN_QA_ISSUE_ROUTES;
  const scheduled = deployed && entries?.length > 0 && !values.screen && issueRoutes !== undefined;
  let deployedSha = deployed ? await stageRelease(origin, signal) : null;
  const scope = scheduled ? { appSha: deployedSha, viewport: values.viewport, stepsPerEntry } : undefined;
  const memory = await loadMemory(path.dirname(outDir), path.basename(outDir), values.access, scope);
  const skipRoutes = scheduled ? issueExclusions(issueRoutes) : undefined;
  const sweep = scheduled ? sweepScope(entries, memory, skipRoutes) : undefined;
  const coveredRoutes = sweep ? new Set([...sweep.covered].map(routePath)) : undefined;
  const entry = entries ? entries[0] : chooseEntry(memory);
  const startedAt = new Date().toISOString();
  const webDir = path.join(checkout, 'apps', 'web');
  let runtime;
  let server;
  let result;
  let phase = 'stage-setup';
  let modelCalls = 0;
  let modelDecisions = 0;
  let plannerFailure;
  let loginFailure;
  // The local preview gates credential POSTs with a private nonce; deployed Stage has no proxy to gate.
  const loginToken = authenticated && !deployed ? randomBytes(32).toString('hex') : undefined;
  try {
    if (!deployed) {
      const runtimeRoot = path.join(webDir, '.wrangler');
      await mkdir(runtimeRoot, { recursive: true });
      runtime = await mkdtemp(path.join(runtimeRoot, 'stage-explore-'));
      const readinessPath = `/__koin_stage_explore_${randomBytes(18).toString('hex')}`;
      const config = await stageConfig(runtime, webDir, { readOnly: true, readinessPath, allowLogin: authenticated });
      server = await startServer(webDir, 3000, config, { loginToken });
      await waitForServer(server, origin, { probePath: readinessPath, signal });
    }
    phase = 'exploration';
    const openSession = (entryPath = entry) =>
      openBrowserSession({
        origin,
        viewport: values.viewport,
        signal,
        loginToken,
        credentials: authenticated,
        binary: process.env.CHROME_BIN,
        entryPath,
        prepare: deployed
          ? authenticated
            ? async (context, lifetime) => {
                try {
                  await signInDeployedStage(context, (label, test) => waitFor(label, test, 18_000, lifetime));
                } catch (error) {
                  // Harness step labels plus the app's own path/toast text; never form values.
                  loginFailure = String(error?.message ?? 'login failed').slice(0, 240);
                  throw error;
                }
              }
            : undefined
          : async (context, lifetime) => {
              const screens = authenticated ? [{ access: 'authenticated', id: 'stage-session', path: '/setting' }] : [];
              const { findings } = await stagePreflight(context, screens, (label, test) =>
                waitFor(label, test, 18_000, lifetime),
              );
              if (findings.stageOrigin !== 'verified' || (authenticated && findings.login !== 'verified'))
                throw new Error('Stage origin or test-account authentication was not verified');
            },
      });
    result = await explore({
      openSession,
      planner: async (view) => {
        phase = 'planner';
        modelCalls += 1;
        try {
          const choice = await planner(view);
          modelDecisions += 1;
          phase = 'exploration';
          return choice;
        } catch (error) {
          plannerFailure =
            [
              'Planner did not supply a decision',
              'OMP planner request failed',
              'OMP planner process failed',
              'Invalid OMP gateway framing',
              'Planner response exceeded its bound',
              'OMP decision rejected',
            ].find((message) => message === error?.message) ?? 'OMP did not complete the request';
          // A rejected shape is retried by the explorer; an unavailable provider ends the run with its evidence.
          if (error?.code === 'INVALID_OMP_DECISION' || signal.aborted) throw error;
          throw Object.assign(new Error(plannerFailure), { code: 'PLANNER_UNAVAILABLE' });
        }
      },
      steps,
      signal,
      deployed,
      memory,
      entries,
      stepsPerEntry,
      skipRoutes,
      coveredRoutes,
      protectedViews: authenticated ? undefined : await loginOnlyViews(),
      capture: (session, name) => session.screenshot(path.join(outDir, name)),
    });
    phase = 'revision-verification';
    verifyRevisions(checkout, identity);
    if (deployedSha && deployedSha !== (await stageRelease(origin, AbortSignal.timeout(5000)))) {
      deployedSha = null;
      throw new Error('Stage revision changed or could not be verified after exploration');
    }
  } catch {
    result = {
      status: 'harness-error',
      phase,
      termination: signal.aborted ? 'timeout' : 'incomplete',
      ...(phase === 'planner' ? { plannerFailure } : {}),
      ...(loginFailure ? { loginFailure } : {}),
      trace: [],
      candidates: [],
      screenshots: [],
    };
  } finally {
    killTree(server);
    if (runtime) await rm(runtime, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  const coveredEntries =
    scheduled && deployedSha && result.status !== 'harness-error'
      ? completedSweepEntries(sweep.covered, result.coverage, stepsPerEntry)
      : undefined;
  const report = {
    ...identity,
    ...(deployed ? { appSha: deployedSha || null, target: DEPLOYED_STAGE } : {}),
    access: values.access,
    viewport: values.viewport,
    entry: entries ? null : entry,
    ...(entries ? { mode: 'all-screens', screens: entries.length, stepsPerEntry } : {}),
    ...(coveredEntries ? { coveredEntries, sweepCycle: sweep.cycle } : {}),
    memoryRuns: [...memory.entries.values()].reduce((sum, count) => sum + count, 0),
    modelCalls,
    modelDecisions,
    ...(plannerFailure && result.termination === 'planner-failed' ? { plannerFailure } : {}),
    startedAt,
    completedAt: new Date().toISOString(),
    ...result,
  };
  await writeFile(path.join(outDir, 'result.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  console.log(`Stage web exploration: ${result.status}${result.phase ? ` (${result.phase})` : ''}`);
  if (result.status === 'harness-error') process.exitCode = 1;
}

if (import.meta.main) {
  main().catch(() => {
    console.error(
      `Stage web exploration could not start. ${USAGE}\nSet WEB_EXPLORE_MODEL, log in via OMP on the runner, and use a clean checkout and a new git-ignored output directory.`,
    );
    process.exitCode = 1;
  });
}
