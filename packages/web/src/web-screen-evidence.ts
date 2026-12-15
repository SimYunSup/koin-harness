import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Screen, ScreenAccess } from './web-suite.ts';

export type Viewport = 'desktop' | 'mobile';
export type ProductSignature = 'rendered-error-boundary' | 'unexpected-not-found';
export type ObservationStatus = 'passed' | 'product-failure' | 'blocked' | 'harness-error' | 'unverified' | 'skipped';
/** What one viewport visit proved: a plain verdict or the product-failure signature that was observed. */
export type ViewportOutcome = 'passed' | 'blocked' | 'unverified' | 'harness-error' | ProductSignature;

export interface ScreenRunIdentity {
  schemaVersion: 1;
  runId: string;
  appSha: string;
  harnessSha: string;
  environment: 'stage';
  parentRunId: string | null;
}

export interface ScreenObservation {
  screenId: string;
  viewport: Viewport;
  status: ObservationStatus;
  signature: ProductSignature | null;
}

/** The normalized, allowlisted evidence written to screen-run.json. */
export interface ScreenRun extends ScreenRunIdentity {
  observations: ScreenObservation[];
}

/** The part of an observed page state that decides the classification. */
export interface ObservedPageState {
  url: string;
  ready: boolean;
  hydrated: boolean;
  notFound: boolean;
  errorBoundaries: readonly string[];
}

/** The part of a visit's network record that decides the classification. */
export interface ObservedLoad {
  documentStatus: number | null;
  documentLoads: number;
  failedRequests: readonly unknown[];
  networkFailures: number;
}

export interface VisitEvidence {
  state?: ObservedPageState | null;
  record: ObservedLoad;
  navigationError?: string | null;
  networkIdle?: boolean;
}

export interface VisitClassification {
  screen: Screen;
  origin: string;
  expectedPath: string;
  viewport: Viewport;
  session?: boolean;
  /** The captured target region of an authenticated screen; only its presence matters here. */
  clip?: object | null;
  stage: boolean;
  visit: VisitEvidence;
  passed?: boolean;
}

/** A raw sweep entry reduced to the fields that may leave the evidence boundary. */
export interface EvidenceEntry {
  id: string;
  access: ScreenAccess;
  desktop?: { outcome?: ViewportOutcome };
  mobile?: { outcome?: ViewportOutcome };
}

export const PRODUCT_SIGNATURES: readonly ProductSignature[] = Object.freeze([
  'rendered-error-boundary',
  'unexpected-not-found',
]);
export const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{40}$/;
const statuses: readonly ObservationStatus[] = [
  'passed',
  'product-failure',
  'blocked',
  'harness-error',
  'unverified',
  'skipped',
];
const viewports: readonly Viewport[] = ['desktop', 'mobile'];
const harnessRoot = fileURLToPath(new URL('../../../', import.meta.url));

function requireValue(test: unknown, message: string): asserts test {
  if (!test) throw new Error(message);
}

/** `list.includes(value)` for a value that is not yet known to be one of the list's members. */
function oneOf<Member>(list: readonly Member[], value: unknown): value is Member {
  const members: readonly unknown[] = list;
  return members.includes(value);
}

function exactKeys<Key extends string>(value: unknown, keys: readonly Key[]): value is Record<Key, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function validRunId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && RUN_ID_PATTERN.test(value);
}

function validSha(value: unknown): value is string {
  return typeof value === 'string' && value.length === 40 && sha.test(value);
}

export function validateScreenRun(run: unknown, allowedIds: ReadonlySet<string>): ScreenRun {
  requireValue(
    exactKeys(run, ['schemaVersion', 'runId', 'appSha', 'harnessSha', 'environment', 'parentRunId', 'observations']),
    'Invalid screen run fields',
  );
  requireValue(run.schemaVersion === 1 && run.environment === 'stage', 'Expected stage screen run schema v1');
  requireValue(
    validRunId(run.runId) &&
      (run.parentRunId === null || (validRunId(run.parentRunId) && run.parentRunId !== run.runId)),
    'Invalid run identity',
  );
  requireValue(validSha(run.appSha) && validSha(run.harnessSha), 'Invalid screen run SHA');
  requireValue(
    Array.isArray(run.observations) && run.observations.length > 0 && run.observations.length <= allowedIds.size * 2,
    'Invalid screen observation count',
  );
  const seen = new Set<string>();
  // Rows are untrusted until the checks below pass; the type only names the fields they read.
  for (const row of run.observations as ScreenObservation[]) {
    requireValue(exactKeys(row, ['screenId', 'viewport', 'status', 'signature']), 'Invalid screen observation fields');
    requireValue(
      allowedIds.has(row.screenId) && oneOf(viewports, row.viewport) && oneOf(statuses, row.status),
      'Unknown screen observation',
    );
    requireValue(
      row.status === 'product-failure' ? oneOf(PRODUCT_SIGNATURES, row.signature) : row.signature === null,
      'Invalid failure signature',
    );
    const key = `${row.screenId}:${row.viewport}`;
    requireValue(!seen.has(key), 'Duplicate screen observation');
    seen.add(key);
  }
  return run as ScreenRun;
}

function cleanHead(cwd: string) {
  // Don't let a caller's hook environment silently attest the index or tree of a different repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  requireValue(
    !git('status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'),
    'Screen evidence requires clean app and harness checkouts',
  );
  const head = git('rev-parse', '--verify', 'HEAD^{commit}');
  requireValue(validSha(head), 'Expected a full checkout commit SHA');
  return head;
}

export function verifyRevisions(
  checkout: string,
  { appSha, harnessSha }: Pick<ScreenRunIdentity, 'appSha' | 'harnessSha'>,
): void {
  requireValue(
    cleanHead(checkout) === appSha && cleanHead(harnessRoot) === harnessSha,
    'Checkout changed during screen run',
  );
}

export function parentIdentity(
  data: unknown,
  allowedIds: ReadonlySet<string>,
  selectedIds: readonly string[],
  appSha: string,
  harnessSha: string,
): string {
  const parent = validateScreenRun(data, allowedIds);
  requireValue(
    parent.parentRunId === null && parent.appSha === appSha && parent.harnessSha === harnessSha,
    'Rerun requires a root stage run with matching app and harness SHAs',
  );
  const parentIds = new Set(parent.observations.map((r) => r.screenId));
  requireValue(
    selectedIds.every((id) => parentIds.has(id)),
    'Selected screen is absent from the parent run',
  );
  return parent.runId;
}

/** A root run needs only the checkout; the screen selection matters when `parentPath` links a rerun to its parent. */
export async function beginScreenRun(checkout: string): Promise<ScreenRunIdentity>;
export async function beginScreenRun(
  checkout: string,
  selectedIds: readonly string[],
  allowedIds: ReadonlySet<string>,
  parentPath?: string,
): Promise<ScreenRunIdentity>;
export async function beginScreenRun(
  checkout: string,
  selectedIds?: readonly string[],
  allowedIds?: ReadonlySet<string>,
  parentPath?: string,
): Promise<ScreenRunIdentity> {
  const appSha = cleanHead(checkout);
  const harnessSha = cleanHead(harnessRoot);
  let parentRunId: string | null = null;
  if (parentPath !== undefined) {
    const text = await readFile(parentPath, 'utf8');
    let parent: unknown;
    try {
      parent = JSON.parse(text);
    } catch {
      throw new Error('Invalid parent screen run JSON');
    }
    // The overloads require the screen selection whenever a parent path is given.
    parentRunId = parentIdentity(parent, allowedIds!, selectedIds!, appSha, harnessSha);
  }
  return { schemaVersion: 1, runId: randomUUID(), appSha, harnessSha, environment: 'stage', parentRunId };
}

function targetViewport(screen: Screen, viewport: Viewport) {
  return (
    viewports.includes(viewport) &&
    ['public', 'authenticated'].includes(screen.access) &&
    !(viewport === 'desktop' && screen.desktopGuard)
  );
}

export function eligibleProductFault(screen: Screen, viewport: Viewport, signature: ProductSignature | null): boolean {
  if (!targetViewport(screen, viewport) || !oneOf(PRODUCT_SIGNATURES, signature)) return false;
  // A stale resource in the stage fixture is not evidence of a broken route.
  return (
    signature !== 'unexpected-not-found' ||
    (screen.expect !== 'not-found' && !screen.path.includes(':') && !screen.source && !screen.route.includes('$'))
  );
}

// Only an observed, hydrated error UI on the requested, stable page is product evidence.
// Missing data, backend errors, console text, redirects and timeouts alone never qualify.
export function classifyVisit({
  screen,
  origin,
  expectedPath,
  viewport,
  session,
  clip,
  stage,
  visit,
  passed,
}: VisitClassification): ViewportOutcome {
  if (screen.access === 'authenticated' && !session) return 'blocked';
  if (!stage || !targetViewport(screen, viewport)) return 'unverified';
  const { state, record } = visit;
  if (
    visit.navigationError ||
    !state?.ready ||
    !state.hydrated ||
    !visit.networkIdle ||
    record.documentLoads !== 1 ||
    !(record.documentStatus !== null && record.documentStatus >= 200 && record.documentStatus < 300)
  )
    return 'unverified';
  const actual = new URL(state.url);
  const expected = new URL(expectedPath, origin);
  if (
    actual.origin !== origin ||
    actual.pathname.replace(/\/$/, '') !== expected.pathname.replace(/\/$/, '') ||
    actual.search !== expected.search
  )
    return 'unverified';
  if (passed) return screen.access === 'authenticated' && !clip ? 'unverified' : 'passed';
  if (record.failedRequests.length || record.networkFailures) return 'unverified';
  const signature = state.errorBoundaries.length
    ? 'rendered-error-boundary'
    : state.notFound
      ? 'unexpected-not-found'
      : null;
  return signature !== null && eligibleProductFault(screen, viewport, signature) ? signature : 'unverified';
}

// Rebuild rather than spread raw viewport results: even unexpected fields cannot leave this boundary.
export function normalizedScreenRun(
  identity: ScreenRunIdentity,
  entries: readonly EvidenceEntry[],
  allowedIds: ReadonlySet<string>,
): ScreenRun {
  const observations = [];
  for (const entry of entries) {
    const { id: screenId, access } = entry;
    for (const viewport of viewports) {
      const outcome =
        access === 'disabled'
          ? 'skipped'
          : (entry[viewport]?.outcome ??
            (access === 'login' && viewport === 'mobile' ? 'unverified' : 'harness-error'));
      const signature = oneOf(PRODUCT_SIGNATURES, outcome) ? outcome : null;
      observations.push({ screenId, viewport, status: signature ? 'product-failure' : outcome, signature });
    }
  }
  return validateScreenRun({ ...identity, observations }, allowedIds);
}
