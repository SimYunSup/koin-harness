#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openBrowserSession } from './web-explore-browser.ts';
import type {
  Capability,
  ControlExpectation,
  ControlRow,
  ControlState,
  ErrorReport,
  PageState,
  RequestCount,
  RequestCounters,
  Viewport,
} from './web-explore-browser.ts';
import { createPlanner, DEPLOYED_STAGE, plannerView, validateDecision } from './web-explore-policy.ts';
import type {
  Journey,
  Planner,
  PlannerAction,
  PlannerChoices,
  PlannerControl,
  PlannerDecision,
  PlannerGoal,
} from './web-explore-policy.ts';
import { signInDeployedStage, stageConfig, stagePreflight } from './web-screen-auth.ts';
import type { StageScreen } from './web-screen-auth.ts';
import { beginScreenRun, verifyRevisions } from './web-screen-evidence.ts';
import { killTree, startServer, waitFor, waitForServer } from './web-scenario.ts';

/** An observed page with its normalized route shape and what its load or step reported. */
export interface ViewState extends PageState {
  view: string;
  /** Uncaught errors the app reported during the load or step that led here. */
  reportedErrors?: number;
  errorReports?: ErrorReport[];
}

/** What exploration needs from a browser session; `openBrowserSession` supplies it, tests a fixture. */
export interface ExploreSession {
  initialCounters?: RequestCounters;
  observe(): Promise<PageState>;
  goto(entry: string): Promise<void>;
  perform(action: PlannerAction, control: ControlRow | undefined, state: ViewState): Promise<boolean>;
  counters(): RequestCounters;
  requestLog?(): RequestCount[];
  errorReports?(start: number, end: number): ErrorReport[];
  close(): Promise<void>;
}

export type Capture<S> = (session: S, name: string) => unknown;

/** One validated planner decision, resolved to the control it names. */
export interface Step {
  action: PlannerAction;
  goal: PlannerGoal;
  control?: ControlRow;
  /** Position of the control among same-looking ones (intent, role, region), counted from 1. */
  occurrence?: number;
}

export type ControlLabel = Pick<ControlRow, 'intent' | 'role' | 'region'>;

/** Blocked or failed requests one load or step caused, by counter; only non-zero counts. */
export type BlockedDelta = Partial<Record<'mutation' | 'navigation' | 'failedRead', number>>;

export type StepOutcome = 'policy-blocked' | 'stale-control' | 'changed' | 'unchanged' | 'unsettled';

/** One explored step as the report keeps it: normalized views and control labels only. */
export interface TraceRow {
  journey?: Journey;
  action: PlannerAction;
  goal: PlannerGoal;
  intent: string | null;
  control: ControlLabel | null;
  occurrence: number | null;
  from: string;
  to: string | null;
  outcome: StepOutcome;
  sameViewUrlChanged?: boolean;
  blocked?: BlockedDelta;
  reportedErrors?: number;
  /** Sweep only: the screen this step started from. */
  entry?: string;
  /** Why the step's destination is excluded from the sweep. */
  exclusion?: string;
}

export type FindingSignature =
  | 'rendered-error-boundary'
  | 'uncaught-error-reported'
  | 'anonymous-protected-screen'
  | 'horizontal-page-overflow'
  | 'intent-destination-mismatch'
  | 'navigation-did-not-complete'
  | 'announced-control-state-unchanged';

/** A broken browser-observable invariant. */
export interface Finding {
  signature: FindingSignature;
  expected?: string;
  errors?: ErrorReport[];
}

export interface Reproduction {
  steps: TraceRow[];
  capabilities: Capability[];
  surfaces: string[];
}

export type ReplayStatus = 'matched' | 'diverged' | 'blocked' | 'unavailable';

/** A finding as reported, after a fresh browser tried to reproduce it. */
export interface Candidate {
  status: 'reproduced' | 'suspected';
  signature: FindingSignature;
  expected: string | null;
  errors?: ErrorReport[];
  view: string;
  entry?: string;
  replay: ReplayStatus;
  reproduction: Reproduction;
  observed: string | null;
  repeated: string | null;
}

/** How a sweep dealt with one screen. */
export interface CoverageRow {
  entry: string;
  view: string | null;
  steps: number;
  outcome: string;
  reason?: string;
  issues?: RequestCount[];
}

/** Coverage of earlier runs, read from their reports. */
export interface Memory {
  tried: Map<string, number>;
  views: Map<string, number>;
  entries: Map<string, number>;
  entryViews: Set<string>;
  coveredEntries: Set<string>;
  sweepCycle: number;
}

/** Earlier reports must match this to count toward a scheduled sweep. */
export interface ResumeScope {
  appSha: string | null;
  viewport: string;
  stepsPerEntry: number;
}

export interface SweepScope {
  cycle: number;
  covered: Set<string>;
}

export interface ExploreOptions<S extends ExploreSession = ExploreSession> {
  openSession(entry?: string): Promise<S>;
  planner: Planner;
  steps?: number;
  capture?: Capture<S>;
  signal?: AbortSignal;
  deployed?: boolean;
  memory?: Pick<Memory, 'tried' | 'views'>;
  entries?: string[];
  stepsPerEntry?: number;
  protectedViews?: ReadonlySet<string> | null;
  skipRoutes?: ReadonlyMap<string, string>;
  coveredRoutes?: ReadonlySet<string>;
  knownIssueKeys?: ReadonlySet<string>;
}

export interface ExploreResult {
  status: 'no-candidates' | 'reproduced' | 'suspected';
  termination: string;
  trace: TraceRow[];
  network: RequestCounters | undefined;
  requests: RequestCount[];
  rejections: number;
  coverage?: CoverageRow[];
  candidates: Candidate[];
  screenshots: string[];
}

type BlockCounters = Pick<RequestCounters, 'mutation' | 'navigation' | 'failedRead'>;
type AvailableControl = ControlRow & PlannerControl & { withheld: boolean };

interface Attempt {
  href: string;
  action: PlannerAction;
  control: ControlRow | undefined;
  key: string | undefined;
  blocked: boolean;
}

/** One replayable step with the page fingerprints around it. */
interface ReplayStep {
  step: Step;
  before: string;
  after: string;
}

/** A finding as first observed, with what a replay needs. */
interface Observed extends Finding {
  number: number;
  entry: string | undefined;
  state: string;
  view: string;
  prefix: ReplayStep[];
  reproduction: Reproduction;
  screenshot: string | null;
}

interface StepResult {
  after: ViewState | undefined;
  outcome: StepOutcome;
  blocked: BlockedDelta | null;
  reportedErrors?: number;
}

/** What an earlier run's `result.json` may hold; every field is checked before it is used. */
interface StoredReport {
  access?: string;
  target?: string;
  appSha?: string | null;
  viewport?: string;
  mode?: string;
  stepsPerEntry?: number;
  status?: string;
  coveredEntries?: unknown;
  sweepCycle?: unknown;
  entry?: unknown;
  trace?: unknown;
}

/** `screens/web.json`, as far as exploration reads it. */
interface ScreenCatalog {
  screens: { access?: string; path: string }[];
}

/** The result of a run that could not finish. */
interface HarnessFailure {
  status: 'harness-error';
  phase: string;
  termination: string;
  plannerFailure?: string;
  loginFailure?: string;
  trace: TraceRow[];
  candidates: Candidate[];
  screenshots: string[];
}

/** A caught value: only these two fields are ever read from it. */
type Thrown = { code?: unknown; message?: unknown } | null | undefined;

const ORIGIN = 'http://localhost:3000';
const MAX_STEPS = 800;
const TOTAL_MS = 120 * 60_000;
const MAX_CANDIDATES = 5;
// Each model-driven finding costs a replay and ends the run at the budget. A missing login guard is
// found on load and bounded by the catalog's login screens, so it never cuts a sweep short.
const budgeted = (found: Finding[]) => found.filter((item) => item.signature !== 'anonymous-protected-screen').length;
const MAX_CONSECUTIVE_REJECTIONS = 4;
const MEMORY_RUNS = 60;
const REPORT_LIMIT = 2 * 1024 * 1024;
const USAGE =
  'Usage: web-explore.ts --checkout DIR --out GIT_IGNORED_DIR [--access anonymous|authenticated] [--viewport desktop|mobile] [--steps N<=800] [--all-screens [--steps-per-entry N<=20] [--screen CATALOG_PATH]...] [--deployed-stage]';
const SAFE_ROUTE_PARTS = new Set(
  '404 add applicants apply articles auth benefitstore bus cafeteria callvan campusinfo category chat city clubs course create department edit email event events express findid findpw found graduation info language list lost lost-item modify modifyinfo my-applications my-created-posts new notification notifications participants phone policy privacy profile recruitment report result review reviews room route school search setting shop shops shuttle store team timetable webview'.split(
    ' ',
  ),
);

function routeShape(href: string) {
  const segments = new URL(href).pathname.split('/').filter(Boolean);
  return `/${segments
    .slice(0, 8)
    .map((segment) => (SAFE_ROUTE_PARTS.has(segment) ? segment : ':page'))
    .join('/')}`;
}

const routePath = (url: string) => new URL(url, ORIGIN).pathname.replace(/\/+$/, '') || '/';

/** Stage issue identity is the SHA-256 prefix of the signature and normalized view. */
export const issueKey = (signature: FindingSignature, view: string) =>
  createHash('sha256').update(`${signature}\n${view}`, 'utf8').digest('hex').slice(0, 16);

function stateWithView(state: PageState): ViewState {
  return { ...state, view: routeShape(state.href) };
}

// Uncaught errors the app reported (blocked Sentry event envelopes) between two counter snapshots,
// with what each envelope said (type, message, innermost frame).
function noteReported(
  state: ViewState,
  session: Pick<ExploreSession, 'errorReports'>,
  start: Pick<RequestCounters, 'reportedError'> | undefined,
  end: Pick<RequestCounters, 'reportedError'> | undefined,
) {
  const from = start?.reportedError ?? 0;
  const to = end?.reportedError ?? 0;
  state.reportedErrors = to - from;
  if (to > from) state.errorReports = session.errorReports?.(from, to) ?? [];
}

function sameControl(a: ControlRow, b: ControlRow) {
  return (
    a.index === b.index && a.role === b.role && a.intent === b.intent && a.region === b.region && a.href === b.href
  );
}

const controlKey = (view: string, control: ControlLabel) =>
  `${view}|${control.intent}|${control.role}|${control.region}`;

function availableActions(
  state: ViewState,
  attempts: Attempt[],
  memory: Pick<Memory, 'tried'> | undefined,
  allowStop: boolean,
  skipRoutes: ReadonlyMap<string, string> | undefined,
): PlannerChoices & { controls: AvailableControl[] } {
  const prior = (list: Attempt[], control: ControlRow) =>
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
  const moves: PlannerAction[] = [];
  if (controls.length) moves.push('click');
  const allowed = (action: PlannerAction) =>
    !blocked.some((item) => item.href === state.href && item.action === action);
  if (state.canGoBack && allowed('back')) moves.push('back');
  if (state.canScrollUp && allowed('scroll-up')) moves.push('scroll-up');
  if (state.canScrollDown && allowed('scroll-down')) moves.push('scroll-down');
  if (state.authPrompt && allowed('confirm-auth')) moves.push('confirm-auth');
  // A generous budget is only useful if it is spent: `stop` is offered for the last quarter only.
  return { controls, actions: allowStop ? ['stop', ...moves] : moves };
}

// CDP fails every blocked request, so a block never reaches Stage. It only marks the step
// as unable to substantiate a finding and withholds that control for the rest of the run.
function blockedDelta(before: BlockCounters, after: BlockCounters): BlockedDelta | null {
  const delta = Object.fromEntries(
    (['mutation', 'navigation', 'failedRead'] as const)
      .map((key): [string, number] => [key, after[key] - before[key]])
      .filter(([, value]) => value > 0),
  );
  return Object.keys(delta).length ? delta : null;
}

// Loading a screen can attempt embedded navigation before the same-origin UI settles.
// The deployed app may also emit telemetry. CDP blocks and records both.
function loadBlock(start: BlockCounters, settled: BlockCounters, deployed: boolean) {
  const delta = blockedDelta(
    { ...start, navigation: settled.navigation, mutation: deployed ? settled.mutation : start.mutation },
    settled,
  );
  if (!delta) return null;
  return delta.mutation || delta.navigation ? 'policy-blocked' : 'read-failed';
}

function startupBlock(session: Pick<ExploreSession, 'initialCounters' | 'counters'>, deployed: boolean) {
  return loadBlock(
    session.initialCounters ?? { mutation: 0, navigation: 0, failedRead: 0 },
    session.counters(),
    deployed,
  );
}

const EXPECTED_CAPABILITY: Record<string, Capability | undefined> = {
  passwordChange: 'password-change-form',
  search: 'search-field',
  login: 'login-form',
};

// Findings use browser-observable invariants, never a model-authored verdict. No
// pathname is assumed for an intent. A reauthentication prompt can be a legitimate
// intermediate step; compare the destination only after completing it.
// `protectedViews` (anonymous runs only) holds the route shapes the catalog marks login-only:
// arriving on one without a login form or prompt means its content rendered without a session.
export function findCandidate(
  before: ViewState | null,
  after: ViewState,
  step?: Step,
  originalIntent?: Step,
  protectedViews?: ReadonlySet<string> | null,
  knownIssueKeys?: ReadonlySet<string>,
): Finding | null {
  const newIssue = (signature: FindingSignature) => !knownIssueKeys?.has(issueKey(signature, after.view));
  if (after.renderedError && !before?.renderedError && newIssue('rendered-error-boundary'))
    return { signature: 'rendered-error-boundary' };
  // `reportedErrors` counts only what this load or step reported, so an earlier error is not reported again.
  if ((after.reportedErrors ?? 0) > 0 && newIssue('uncaught-error-reported'))
    return {
      signature: 'uncaught-error-reported',
      ...(after.errorReports?.length ? { errors: after.errorReports.slice(0, 3) } : {}),
    };
  if (
    protectedViews?.has(after.view) &&
    after.view !== before?.view &&
    !after.authPrompt &&
    !after.capabilities.includes('login-form') &&
    newIssue('anonymous-protected-screen')
  )
    return { signature: 'anonymous-protected-screen' };
  if (after.overflow && !before?.overflow && newIssue('horizontal-page-overflow'))
    return { signature: 'horizontal-page-overflow' };
  if (!step || !before) return null;
  const { control } = step;
  const goal = originalIntent?.goal ?? step.goal;
  const intent = originalIntent?.control?.intent ?? control?.intent;
  const capability = intent === undefined ? undefined : EXPECTED_CAPABILITY[intent];
  if (
    capability &&
    intent !== undefined &&
    goal === 'navigate' &&
    !after.authPrompt &&
    after.href !== before.href &&
    !after.capabilities.includes(capability) &&
    after.surfaces.some((surface) => surface !== intent) &&
    !after.surfaces.includes(intent) &&
    newIssue('intent-destination-mismatch')
  )
    return { signature: 'intent-destination-mismatch', expected: capability };
  // A sign-in gate the click opened (anonymous use of a members-only link) is the link's answer.
  if (
    control?.expectation === 'navigation' &&
    before.href === after.href &&
    !after.authPrompt &&
    before.shownDialog === after.shownDialog &&
    !(after.capabilities.includes('login-prompt') && !before.capabilities.includes('login-prompt')) &&
    newIssue('navigation-did-not-complete')
  )
    return { signature: 'navigation-did-not-complete' };
  const announced: Partial<Record<ControlExpectation, ControlState>> = {
    expand: 'expanded',
    collapse: 'collapsed',
    select: 'selected',
  };
  const state = control ? announced[control.expectation] : undefined;
  const observed = control && after.controls.find((item) => sameControl(item, control));
  if (
    state &&
    observed &&
    observed.state === control?.state &&
    before.href === after.href &&
    newIssue('announced-control-state-unchanged')
  )
    return { signature: 'announced-control-state-unchanged', expected: state };
  return null;
}

function fingerprint(state: ViewState) {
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

const controlLabel = (control: ControlRow | undefined): ControlLabel | undefined =>
  control && { intent: control.intent, role: control.role, region: control.region };

function traceRow(
  step: Step,
  before: ViewState,
  after: ViewState | undefined,
  outcome: StepOutcome,
  blocked: BlockedDelta | null,
  reportedErrors: number | undefined,
): TraceRow {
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

async function perform(session: ExploreSession, before: ViewState, step: Step): Promise<StepResult> {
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

async function screenshot<S>(session: S, capture: Capture<S> | undefined, name: string) {
  if (!capture) return null;
  try {
    await capture(session, name);
    return name;
  } catch {
    return null;
  }
}

async function replay<S extends ExploreSession>(
  openSession: ExploreOptions<S>['openSession'],
  candidate: Observed,
  capture: Capture<S> | undefined,
  signal: AbortSignal | undefined,
  deployed: boolean,
  protectedViews: ReadonlySet<string> | null | undefined,
  knownIssueKeys: ReadonlySet<string> | undefined,
): Promise<{ status: ReplayStatus; screenshot: string | null }> {
  let session: S | undefined;
  try {
    signal?.throwIfAborted();
    session = await openSession(candidate.entry);
    let state = stateWithView(await session.observe());
    noteReported(state, session, session.initialCounters, session.counters());
    if (startupBlock(session, deployed)) return { status: 'blocked', screenshot: null };
    let finding = findCandidate(null, state, undefined, undefined, protectedViews, knownIssueKeys);
    let promptIntent: Step | undefined;
    for (const { step, before, after } of candidate.prefix) {
      signal?.throwIfAborted();
      if (fingerprint(state) !== before) return { status: 'diverged', screenshot: null };
      const recorded = step.control;
      const control =
        recorded &&
        state.controls.find(
          (row) =>
            sameControl(row, recorded) && row.state === recorded.state && row.expectation === recorded.expectation,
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
            knownIssueKeys,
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
export async function explore<S extends ExploreSession>({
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
  knownIssueKeys,
}: ExploreOptions<S>): Promise<ExploreResult> {
  const sweep = Array.isArray(entries) && entries.length > 0;
  // Only the single segment of a non-sweep run has no entry; every sweep-only path below asserts it.
  const segments: { entry: string | undefined; budget: number }[] = sweep
    ? entries.map((entry) => ({ entry, budget: stepsPerEntry }))
    : [{ entry: undefined, budget: steps }];
  const trace: TraceRow[] = [];
  const attempts: Attempt[] = [];
  const found: Observed[] = [];
  const visits = new Map<string, number>();
  const coverage: CoverageRow[] = [];
  let prefix: ReplayStep[] = [];
  let currentEntry: string | undefined;
  let termination = sweep ? 'entries-complete' : 'step-budget';
  let rejections = 0;
  let used = 0;
  let session: S | undefined;
  let network: RequestCounters | undefined;
  let requests: RequestCount[] = [];
  const visitedViews = () => {
    const merged = new Map(memory?.views ?? []);
    for (const [view, count] of visits) merged.set(view, (merged.get(view) ?? 0) + count);
    return [...merged]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 40)
      .map(([view, count]) => ({ view, visits: count }));
  };
  const record = async (finding: Finding, state: ViewState, steps: TraceRow[] = []) => {
    if (
      knownIssueKeys?.has(issueKey(finding.signature, state.view)) ||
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
      // A finding is only ever recorded while its session is open.
      screenshot: await screenshot(session!, capture, `01-observed-${number}.png`),
    });
  };
  // Request logs are per browser; merge them so a reopened browser does not drop earlier screens.
  const totals = new Map<string, number>();
  let seen = new Map<string, number>();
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
  const issuesSince = (start: Map<string, number>) =>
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
      const entryRoute = routePath(String(segment.entry));
      const skip =
        sweep && (skipRoutes?.get(entryRoute) ?? (coveredRoutes?.has(entryRoute) ? 'already-covered' : undefined));
      if (skip) {
        coverage.push({ entry: segment.entry!, view: null, steps: 0, outcome: skip });
        continue;
      }
      currentEntry = segment.entry;
      prefix = [];
      let traceStart = trace.length;
      let before: ViewState;
      let block: 'policy-blocked' | 'read-failed' | null;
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
          await session.goto(segment.entry!);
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
          entry: segment.entry!,
          view: null,
          steps: 0,
          outcome: 'unavailable',
          // Harness step labels only (e.g. which wait timed out); never page content.
          reason: String((error as Thrown)?.message ?? 'unavailable').slice(0, 120),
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
        coverage.push({ entry: segment.entry!, view: entryView, steps: 0, outcome: block, issues: issuesSince(start) });
        continue;
      }
      const redirected = skipRoutes?.get(routePath(before.href));
      if (redirected) {
        coverage.push({ entry: segment.entry!, view: entryView, steps: 0, outcome: redirected });
        continue;
      }
      const baselineFinding = findCandidate(null, before, undefined, undefined, protectedViews, knownIssueKeys);
      if (baselineFinding) await record(baselineFinding, before);
      let end = 'step-budget';
      let reason: string | undefined;
      let index = 0;
      let consecutiveRejections = 0;
      let promptIntent: Step | undefined;
      let journey: Journey | undefined;
      let recovery = false;
      // Local to this entry. Never send raw URLs or state keys to the model.
      const exhausted = new Map<string, Set<PlannerAction | number>>();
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
        const available: PlannerChoices = availableActions(
          before,
          attempts,
          memory,
          left <= Math.max(3, Math.ceil(segment.budget / 4)),
          skipRoutes,
        );
        const stateKey = () => JSON.stringify([fingerprint(before), before.scrollTop, before.controls]);
        const key = exhausted.size ? stateKey() : undefined;
        const stalled = key && exhausted.get(key);
        if (stalled) {
          available.controls = available.controls.filter(({ id }) => !stalled.has(id));
          available.actions = available.actions.filter((action) =>
            action === 'click' ? available.controls.length > 0 : !stalled.has(action),
          );
        }
        if (!available.actions.some((action) => action !== 'stop')) {
          end = 'no-controls';
          break;
        }
        let decision: PlannerDecision;
        try {
          const view = plannerView(
            before,
            available,
            trace.slice(Math.max(traceStart, trace.length - 10)),
            left,
            visitedViews(),
            journey,
            recovery,
          );
          decision = validateDecision(await planner(view), view);
        } catch (error) {
          if (signal?.aborted) {
            end = 'timeout';
            break;
          }
          if ((error as Thrown)?.code === 'PLANNER_UNAVAILABLE') {
            end = 'planner-failed';
            break;
          }
          if ((error as Thrown)?.code !== 'INVALID_OMP_DECISION') throw error;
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
        const step: Step = { action: decision.action, goal: decision.goal, control, occurrence };
        if (decision.objective !== 'continue') {
          journey = {
            start: trace.length + 1,
            origin: before.view,
            intent: control?.intent ?? null,
            objective: decision.objective,
          };
        }
        const attempt: Attempt = {
          href: before.href,
          action: step.action,
          control,
          key: control && controlKey(before.view, control),
          blocked: false,
        };
        attempts.push(attempt);
        let result: StepResult;
        try {
          result = await perform(session, before, step);
        } catch (error) {
          if (signal?.aborted) {
            end = 'timeout';
            break;
          }
          if (!sweep) {
            if (
              !(
                error instanceof Error &&
                /^Timed out after \d+ms waiting for settled exploration UI$/.test(error.message)
              )
            )
              throw error;
            trace.push({ ...traceRow(step, before, undefined, 'unsettled', null, undefined), journey });
            attempt.blocked = true;
            end = 'unavailable';
            break;
          }
          // A screen that never settles after a step ends only that screen; the sweep goes on in a fresh browser.
          end = 'unavailable';
          // Harness step labels only (e.g. which wait timed out); never page content.
          reason = String((error as Thrown)?.message ?? 'unavailable').slice(0, 120);
          break;
        }
        const { after, outcome, blocked, reportedErrors } = result;
        const row = traceRow(step, before, after, outcome, blocked, reportedErrors);
        row.journey = journey;
        recovery = Boolean(blocked) || outcome !== 'changed';
        if (recovery && !blocked) {
          const actions = stalled || new Set<PlannerAction | number>();
          actions.add(decision.action === 'click' ? decision.control : decision.action);
          if (!stalled) exhausted.set(key ?? stateKey(), actions);
        }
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
            await session.goto(segment.entry!);
            const restored = stateWithView(await session.observe());
            const failure = loadBlock(counters, session.counters(), deployed);
            const restoredExclusion = skipRoutes?.get(routePath(restored.href));
            if (failure || restoredExclusion) {
              // One of the two is set here, so the fallback is never read.
              end = failure ?? restoredExclusion ?? end;
              break;
            }
            before = restored;
            prefix = [];
            traceStart = trace.length;
            promptIntent = undefined;
            journey = undefined;
            recovery = false;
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
                knownIssueKeys,
              );
          prefix.push({ step, before: fingerprint(before), after: fingerprint(after) });
          if (finding) await record(finding, after, trace.slice(traceStart));
          if (!before.authPrompt && after.authPrompt) promptIntent = step;
          else if (!after.authPrompt) promptIntent = undefined;
        }
        before = after;
      }
      if (!sweep) {
        // Retry from a clean origin, never from the unobserved destination. The failed action
        // stays withheld and the next replay prefix starts in the new session.
        if (end === 'unavailable' && used < steps && segments.length < 3) {
          await closeSession();
          segments.push({ entry: undefined, budget: steps - used });
          continue;
        }
        termination = end;
        break;
      }
      coverage.push({
        entry: segment.entry!,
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

  const evidence: ExploreResult = {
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
    const confirmation = await replay(
      openSession,
      candidate,
      capture,
      signal,
      deployed,
      protectedViews,
      knownIssueKeys,
    );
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
    evidence.screenshots.push(
      ...[candidate.screenshot, confirmation.screenshot].filter((name): name is string => Boolean(name)),
    );
  }
  if (evidence.candidates.length)
    evidence.status = evidence.candidates.some((item) => item.status === 'reproduced') ? 'reproduced' : 'suspected';
  return evidence;
}

const ENTRY_PATH = /^\/(?:[a-z0-9-]+(?:\/[a-z0-9-]+)*)?$/;
const entryAllowed = (view: string) =>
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
export async function loadMemory(
  reportsDir: string,
  exclude: string,
  access = 'anonymous',
  scope?: ResumeScope,
): Promise<Memory> {
  const tried = new Map<string, number>();
  const views = new Map<string, number>();
  const entries = new Map<string, number>();
  const entryViews = new Set<string>();
  // Sweep coverage of the latest cycle only: a finished cycle starts over (see `sweepScope`).
  let coveredEntries = new Set<string>();
  let sweepCycle = 0;
  if (scope && !scope.appSha) return { tried, views, entries, entryViews, coveredEntries, sweepCycle };
  const names = await readdir(reportsDir).catch(() => []);
  const runs: { file: string; at: number }[] = [];
  for (const name of names) {
    if (name === exclude) continue;
    const file = path.join(reportsDir, name, 'result.json');
    const info = await stat(file).catch(() => null);
    if (info?.isFile() && info.size <= REPORT_LIMIT) runs.push({ file, at: info.mtimeMs });
  }
  runs.sort((a, b) => b.at - a.at);
  for (const { file } of runs.slice(0, MEMORY_RUNS)) {
    let report: StoredReport | null;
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
      const cycle =
        typeof report.sweepCycle === 'number' && Number.isSafeInteger(report.sweepCycle) && report.sweepCycle > 0
          ? report.sweepCycle
          : 0;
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
export function chooseEntry(
  memory: Pick<Memory, 'entries'> & Partial<Pick<Memory, 'entryViews'>>,
  random: () => number = Math.random,
) {
  const options = new Set(['/', ...(memory.entryViews ?? [])]);
  const ranked = [...options].map((view): [string, number] => [view, memory.entries.get(view) ?? 0]);
  const least = Math.min(...ranked.map(([, count]) => count));
  const pool = ranked.filter(([, count]) => count === least).map(([view]) => view);
  return pool[Math.floor(random() * pool.length)];
}

/**
 * Every registered web screen (`screens/web.json`) with a concrete same-origin path: disabled
 * screens and unresolved `:param` templates are skipped. Anonymous runs also open the signed-in
 * screens, so their login guard is reviewed too.
 */
export async function screenEntries(
  access: string | undefined,
  file: URL | string = new URL('./screens/web.json', import.meta.url),
) {
  const { screens } = JSON.parse(await readFile(file, 'utf8')) as ScreenCatalog;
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

const isPublic = (screens: ScreenCatalog['screens'], path: string) =>
  screens.find((screen) => screen.path === path)?.access === 'public';

/**
 * Route shapes of the catalogued screens marked `access: "login"`. An anonymous visit to one must end
 * in the login flow. A shape that a public screen shares is dropped, so a public screen is never flagged.
 */
export async function loginOnlyViews(file: URL | string = new URL('./screens/web.json', import.meta.url)) {
  const { screens } = JSON.parse(await readFile(file, 'utf8')) as ScreenCatalog;
  const shapes = (access: string) =>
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

async function outputDirectory(checkout: string, relative: string) {
  const directory = path.resolve(checkout, relative);
  const inside = (value: string) =>
    value && value !== '..' && !value.startsWith(`..${path.sep}`) && !path.isAbsolute(value);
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

export async function stageRelease(origin: string, signal: AbortSignal) {
  try {
    const response = await fetch(new URL('/api/health', origin), {
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (response.ok) {
      const { status, service, environment, release } = (await response.json()) as Record<string, unknown>;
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
function issueExclusions(value: string) {
  const skips = new Map<string, string>();
  for (const entry of value.split('\n')) if (entryAllowed(entry)) skips.set(entry, 'open-issue');
  return skips;
}

function issueKeys(value: string) {
  return new Set(
    value
      .split('\n')
      .map((key) => key.trim())
      .filter((key) => /^[0-9a-f]{16}$/.test(key)),
  );
}

/**
 * A scheduled sweep opens each screen once per cycle. When every screen without an open issue was
 * attempted, the next cycle starts empty so later runs keep exploring (the planner still prefers
 * controls that earlier runs pressed least).
 */
export function sweepScope(
  entries: string[],
  memory: Pick<Memory, 'coveredEntries' | 'sweepCycle'>,
  openIssues: ReadonlyMap<string, string>,
): SweepScope {
  const covered = memory.coveredEntries;
  const finished = entries.every((entry) => covered.has(entry) || openIssues.has(routePath(entry)));
  return finished ? { cycle: memory.sweepCycle + 1, covered: new Set() } : { cycle: memory.sweepCycle, covered };
}

/** Entries this cycle attempted: everything but exclusions, interrupted runs and partial step budgets. */
const UNATTEMPTED = new Set(['already-covered', 'open-issue', 'planner-failed', 'timeout', 'candidate-budget']);

export function completedSweepEntries(
  previous: Iterable<string>,
  coverage: Pick<CoverageRow, 'entry' | 'outcome' | 'steps'>[],
  stepsPerEntry: number,
) {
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
      'steps-per-entry': { type: 'string' },
      'deployed-stage': { type: 'boolean', default: false },
      port: { type: 'string', default: '3000' },
    },
  });
  const stepsPerEntry = Number(values['steps-per-entry'] ?? '6');
  // `--screen` narrows the sweep to catalogued paths, e.g. to recheck one finding.
  const catalogued = values['all-screens'] ? await screenEntries(values.access) : undefined;
  const entries = values.screen ? catalogued?.filter((entry) => values.screen?.includes(entry)) : catalogued;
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
  const scheduled =
    deployed && entries !== undefined && entries.length > 0 && !values.screen && issueRoutes !== undefined;
  let deployedSha = deployed ? await stageRelease(origin, signal) : null;
  const scope = scheduled ? { appSha: deployedSha, viewport: values.viewport, stepsPerEntry } : undefined;
  const memory = await loadMemory(path.dirname(outDir), path.basename(outDir), values.access, scope);
  const skipRoutes = scheduled ? issueExclusions(issueRoutes) : undefined;
  const knownIssueKeys = scheduled ? issueKeys(process.env.KOIN_QA_ISSUE_KEYS ?? '') : undefined;
  const sweep = scheduled && skipRoutes ? sweepScope(entries, memory, skipRoutes) : undefined;
  const coveredRoutes = sweep ? new Set([...sweep.covered].map(routePath)) : undefined;
  const entry = entries ? entries[0] : chooseEntry(memory);
  const startedAt = new Date().toISOString();
  const webDir = path.join(checkout, 'apps', 'web');
  let runtime: string | undefined;
  let server: ChildProcess | undefined;
  let result: (ExploreResult & { phase?: undefined }) | HarnessFailure;
  let phase = 'stage-setup';
  let modelCalls = 0;
  let modelDecisions = 0;
  let plannerFailure: string | undefined;
  let loginFailure: string | undefined;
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
        viewport: values.viewport as Viewport,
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
                  loginFailure = String((error as Thrown)?.message ?? 'login failed').slice(0, 240);
                  throw error;
                }
              }
            : undefined
          : async (context, lifetime) => {
              const screens: StageScreen[] = authenticated
                ? [{ access: 'authenticated', id: 'stage-session', path: '/setting' }]
                : [];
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
            ].find((message) => message === (error as Thrown)?.message) ?? 'OMP did not complete the request';
          // A rejected shape is retried by the explorer; an unavailable provider ends the run with its evidence.
          if ((error as Thrown)?.code === 'INVALID_OMP_DECISION' || signal.aborted) throw error;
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
      knownIssueKeys,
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
    scheduled && sweep && deployedSha && result.status !== 'harness-error'
      ? completedSweepEntries(sweep.covered, result.coverage ?? [], stepsPerEntry)
      : undefined;
  const report = {
    ...identity,
    ...(deployed ? { appSha: deployedSha || null, target: DEPLOYED_STAGE } : {}),
    access: values.access,
    viewport: values.viewport,
    entry: entries ? null : entry,
    ...(entries ? { mode: 'all-screens', screens: entries.length, stepsPerEntry } : {}),
    ...(coveredEntries ? { coveredEntries, sweepCycle: sweep?.cycle } : {}),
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
      `Stage web exploration could not start. ${USAGE}\nUse a clean checkout and a new git-ignored output directory. Planner runs also require WEB_EXPLORE_MODEL and OMP login.`,
    );
    process.exitCode = 1;
  });
}
