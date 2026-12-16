import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connect, createPage, freePort, killChrome, startChrome, waitFor } from './web-scenario.ts';
import type { CdpClient, CdpConnection, ChromeProcess, Page, Point } from './web-scenario.ts';
import { LABELS, LOGIN_HEADER, LOGIN_PATH, REAUTH_PATH, requestDisposition } from './web-explore-policy.ts';
import type { PlannerAction, PolicyRequest } from './web-explore-policy.ts';
import { confirmStagePassword, passwordPromptExpression } from './web-screen-auth.ts';

export type Viewport = 'desktop' | 'mobile';

/** An uncaught error observed by the debugger or the app's Sentry tunnel. */
export interface ErrorReport {
  type?: string;
  message?: string;
  location?: string;
  function?: string;
  transaction?: string;
  /** Deployment assets only, innermost first, one-based path:line:column. */
  frames?: { location: string; function?: string; original?: string }[];
  components?: string[];
}

/** Requests the guard blocked or saw fail, by kind. */
export interface RequestCounters {
  mutation: number;
  navigation: number;
  external: number;
  failedRead: number;
  background: number;
  reportedError: number;
}

/** One request-log line: a masked request shape and how often it occurred. */
export interface RequestCount {
  request: string;
  count: number;
}

export type ControlRegion = 'dialog' | 'navigation' | 'footer' | 'content';
export type ControlState = 'expanded' | 'collapsed' | 'selected' | 'unselected' | 'default';
export type ControlExpectation = 'navigation' | 'expand' | 'collapse' | 'select' | 'dialog' | 'none';

/** One explorable control as `inspectDom` reports it. */
export interface ControlRow {
  index: number;
  role: string;
  intent: string;
  region: ControlRegion;
  state: ControlState;
  expectation: ControlExpectation;
  href: string | null;
}

export type Capability = 'password-change-form' | 'search-field' | 'login-form' | 'login-prompt';

/** What `inspectDom` reports for a settled page. */
export interface DomState {
  href: string;
  controls: ControlRow[];
  ready: boolean;
  overflow: boolean;
  renderedError: boolean;
  notFound: boolean;
  shownDialog: boolean;
  capabilities: Capability[];
  surfaces: string[];
  canScrollUp: boolean;
  canScrollDown: boolean;
  scrollTop: number;
  /** Probed only while the harness may still confirm the account password. */
  authPrompt?: boolean;
}

/** The observed page state a session hands to exploration. */
export interface PageState extends DomState {
  canGoBack: boolean;
}

/** A control to find again on the page it was observed on. */
interface ProbeTarget {
  page: string;
  control: ControlRow;
}

/** A click the session was asked for: a click always names a control, but the type cannot say so. */
type RequestedTarget = Omit<ProbeTarget, 'control'> & { control: ControlRow | undefined };

interface InspectOptions {
  origin: string;
  labels: [string, string][];
  selector: string;
  maxControls: number;
  requireHydration: boolean;
  target?: ProbeTarget;
}

/**
 * The elements `SELECTOR` matches (links, buttons, inputs, summaries, role-bearing elements) seen
 * through one shape. Each of these properties exists only on some of them and is read as such.
 */
interface ControlElement extends HTMLElement {
  href: string;
  target: string;
  form: HTMLFormElement | null;
  type: string;
  checked: boolean;
}

/** CDP event payloads this file reads; only the fields it uses. */
export type CdpEvents = {
  'Fetch.requestPaused': PolicyRequest & {
    requestId: string;
    request: { headers: Record<string, string>; hasPostData?: boolean; postData?: string };
  };
  'Network.requestWillBeSent': { requestId: string; request: { url: string }; type?: string };
  'Network.loadingFinished': { requestId: string };
  'Network.loadingFailed': { requestId: string };
  'Network.responseReceived': { response: { status: number; url: string }; type: string };
  'Page.frameRequestedNavigation': { frameId: string; url: string };
  'Page.windowOpen': { url: string };
  'Page.javascriptDialogOpening': { type: string };
  'Runtime.exceptionThrown': { exceptionDetails: ExceptionDetails };
  'Target.attachedToTarget': { sessionId: string; targetInfo: { targetId: string; type: string } };
  'Browser.downloadWillBegin': object;
};

/** `Runtime.exceptionThrown` details: an uncaught exception or unhandled rejection in the page. */
export interface ExceptionDetails {
  text?: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  exception?: { className?: string; description?: string; value?: unknown };
  stackTrace?: { callFrames?: { functionName?: string; url?: string; lineNumber?: number; columnNumber?: number }[] };
}

/** The slice of a DevTools session `guardPage` drives; `connect` in web-scenario.ts supplies one. */
export interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
  on<K extends keyof CdpEvents>(method: K, listener: (event: CdpEvents[K]) => void): void;
}

type FrameTree = { frameTree: { frame: { id: string } } };
type Navigation = { errorText?: string };
type NavigationHistory = { currentIndex: number; entries: { id: number; url: string }[] };

/** The isolated browser's root connection and the session of its one page. */
interface IsolatedBrowser {
  root: CdpConnection;
  cdp: CdpClient;
  interrupt(error: Error): void;
  setBlocked(handler: () => void): void;
  assertHealthy(): void;
}

const VIEWPORTS = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  mobile: { width: 390, height: 844, deviceScaleFactor: 1, mobile: true },
};
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36';
const TARGET_FILTER = [
  ...['page', 'iframe', 'worker', 'shared_worker', 'service_worker'].map((type) => ({ type })),
  { exclude: true },
];
const CONTROLS_LIMIT = 48;
const REQUEST_LOG_LIMIT = 300;

const clip = (value: unknown, limit: number) =>
  typeof value === 'string' && value ? value.slice(0, limit) : undefined;

interface SentryFrame {
  in_app?: boolean;
  abs_path?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  function?: string;
}

interface SentryEvent {
  extra?: { reactComponents?: unknown };
  exception?: { values?: { type?: string; value?: string; stacktrace?: { frames?: SentryFrame[] } }[] };
  logentry?: { formatted?: string; message?: string };
  message?: string;
  transaction?: string;
}

const FRAME_LIMIT = 64;
const COMPONENT_LIMIT = 32;

function addFrame(
  frames: NonNullable<ErrorReport['frames']>,
  origin: string,
  url: string | undefined,
  line: number | undefined,
  column: number | undefined,
  name: string | undefined,
) {
  if (typeof url !== 'string' || (!url.startsWith('/') && !url.startsWith(`${origin}/`))) return;
  const path = url.slice(url.startsWith('/') ? 0 : origin.length).split(/[?#]/, 1)[0];
  if (!/^\/assets\/[A-Za-z0-9_.-]{1,255}\.js$/.test(path)) return;
  if (!line || !column || !Number.isSafeInteger(line) || !Number.isSafeInteger(column) || line < 1 || column < 1)
    return;
  const location = `${path}:${line}:${column}`;
  frames.push(
    typeof name === 'string' && name.length <= 120 && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(name)
      ? { location, function: name }
      : { location },
  );
}

// React's development hydration diff includes rendered text, props and URLs. Keep only
// component identifiers, never the diff itself, even when it starts beyond the message cap.
const HYDRATION = /^(?:Error: )?(?:Hydration failed|A tree hydrated|Text content does not match server-rendered HTML)/;

function hydrationComponents(message: string) {
  const components: string[] = [];
  for (const match of message.matchAll(/^[ \t]+<([A-Z][A-Za-z0-9_$]{0,79})(?=[ \t/>])/gm)) {
    components.push(match[1]);
    if (components.length === COMPONENT_LIMIT) break;
  }
  if (!components.length) {
    for (const match of message.matchAll(/^[ \t]+at ([A-Z][A-Za-z0-9_$]{0,79})(?= \(|\r?$)/gm)) {
      components.push(match[1]);
      if (components.length === COMPONENT_LIMIT) break;
    }
  }
  return components.length ? components : undefined;
}

export function sentryError(envelope: unknown, origin: string): ErrorReport {
  const lines = String(envelope ?? '').split('\n');
  for (let index = 0; index < lines.length - 1; index += 1) {
    let header: { type?: string } | null;
    try {
      header = JSON.parse(lines[index]);
    } catch {
      continue;
    }
    if (header?.type !== 'event') continue;
    let event: SentryEvent | null;
    try {
      event = JSON.parse(lines[index + 1]);
    } catch {
      return { message: 'Sentry 이벤트를 읽지 못했습니다' };
    }
    const exception = event?.exception?.values?.at(-1);
    const frames: SentryFrame[] = Array.isArray(exception?.stacktrace?.frames) ? exception.stacktrace.frames : [];
    const frame = frames.findLast((item) => item?.in_app !== false) ?? frames.at(-1);
    const file = frame && URL.parse(frame.abs_path ?? frame.filename ?? '', origin)?.pathname;
    const stack: NonNullable<ErrorReport['frames']> = [];
    // Sentry puts the innermost frame last. Keep same-origin vendor chunks too.
    for (let i = frames.length - 1; i >= 0 && stack.length < FRAME_LIMIT; i--) {
      const item = frames[i];
      if (item) addFrame(stack, origin, item.abs_path ?? item.filename, item.lineno, item.colno, item.function);
    }
    const message = exception?.value ?? event?.logentry?.formatted ?? event?.logentry?.message ?? event?.message;
    const hydration = typeof message === 'string' && HYDRATION.test(message);
    const components = event?.extra?.reactComponents;
    const names = Array.isArray(components)
      ? components
          .slice(0, COMPONENT_LIMIT)
          .filter((value) => typeof value === 'string' && /^[A-Z][\w$]{0,79}$/.test(value))
      : [];
    return Object.fromEntries(
      Object.entries({
        type: clip(exception?.type, 80),
        message: clip(hydration ? message.split('\n', 1)[0] : message, 300),
        components: names.length ? names : hydration ? hydrationComponents(message) : undefined,
        frames: stack.length ? stack : undefined,
        location: frame ? clip(`${file ?? '?'}:${frame.lineno ?? '?'}:${frame.colno ?? '?'}`, 200) : undefined,
        function: clip(frame?.function, 120),
        transaction: clip(event?.transaction, 120),
      }).filter(([, value]) => value !== undefined),
    );
  }
  return { message: 'Sentry 이벤트를 읽지 못했습니다' };
}

/**
 * What the debugger says about an uncaught page exception. The harness does not depend on the app
 * reporting its own errors: without this, a page whose error reporting is off or broken looks healthy.
 */
export function pageException(details: ExceptionDetails, origin: string): ErrorReport {
  const { exception } = details;
  const description = exception?.description ?? (typeof exception?.value === 'string' ? exception.value : details.text);
  const [summary = ''] = (description ?? '').split('\n', 1);
  const type = exception?.className;
  const message =
    (type && summary.startsWith(`${type}: `) ? summary.slice(type.length + 2) : summary) ||
    (typeof exception?.value === 'string' ? exception.value : details.text);
  const frame = details.stackTrace?.callFrames?.[0];
  const url = frame?.url || details.url;
  const line = frame?.lineNumber ?? details.lineNumber;
  const column = frame?.columnNumber ?? details.columnNumber;
  const frames: NonNullable<ErrorReport['frames']> = [];
  for (const call of details.stackTrace?.callFrames ?? []) {
    if (call.lineNumber !== undefined && call.columnNumber !== undefined) {
      addFrame(frames, origin, call.url, call.lineNumber + 1, call.columnNumber + 1, call.functionName);
      if (frames.length === FRAME_LIMIT) break;
    }
  }
  if (!frame && line !== undefined && column !== undefined) {
    addFrame(frames, origin, url, line + 1, column + 1, undefined);
  }
  return Object.fromEntries(
    Object.entries({
      type: clip(type, 80),
      message: clip(message, 300),
      components: description && HYDRATION.test(description) ? hydrationComponents(description) : undefined,
      frames: frames.length ? frames : undefined,
      // CDP positions are zero-based; reports use the one-based positions a stack trace prints.
      location:
        url && line !== undefined
          ? clip(`${URL.parse(url, origin)?.pathname ?? '?'}:${line + 1}:${(column ?? 0) + 1}`, 200)
          : undefined,
      function: clip(frame?.functionName, 120),
    }).filter(([, value]) => value !== undefined),
  );
}

// The guard fails every request it blocks, so a failed fetch the page did not catch is the
// harness's doing (or the environment's), never evidence of a product defect.
const NETWORK_ERROR =
  /Failed to fetch|NetworkError|Load failed|Network request failed|net::ERR_|ERR_BLOCKED_BY_CLIENT/i;
// An uncaught exception reaches both the debugger and the app's own error tunnel within moments.
const SAME_ERROR_MS = 5000;

// Report shape only: origin-relative path without query, identifier-like segments masked.
function requestWhere(url: string, origin: string) {
  const parsed = URL.parse(url);
  if (!parsed) return 'invalid-url';
  if (parsed.origin !== origin) return `external:${parsed.hostname}`;
  return (
    parsed.pathname
      .split('/')
      .map((part) => (/\d/.test(part) || part.length > 24 ? ':id' : part))
      .join('/') || '/'
  );
}
const SELECTOR =
  'a[href],button,select,summary,input[type=radio],input[type=checkbox],[role=link],[role=button],[role=tab],[role=menuitem],[role=option],[role=radio],[role=checkbox],[role=switch]';
const STATIC_LABELS = Object.entries(LABELS).flatMap(([intent, labels]) =>
  labels.map((label): [string, string] => [label, intent]),
);

// Serialized, authored DOM inspection only. No selectors, text, URL or executable code comes from the model.
function inspectDom({ origin, labels, selector, maxControls, requireHydration, target }: InspectOptions) {
  if (location.origin !== origin || !document.body) return null;
  const known = new Map<string | undefined, string>(labels);
  const width = document.documentElement.clientWidth;
  const viewport = visualViewport!;
  const locator = document.scrollingElement!;
  const controls = [];
  const found = document.querySelectorAll<ControlElement>(selector);
  const visiblePoint = (node: Element) => {
    const r = node.getBoundingClientRect();
    const left = Math.max(viewport.offsetLeft, r.left),
      right = Math.min(viewport.offsetLeft + viewport.width, r.right);
    const top = Math.max(viewport.offsetTop, r.top),
      bottom = Math.min(viewport.offsetTop + viewport.height, r.bottom);
    if (right - left < 3 || bottom - top < 3 || node.closest('[inert],[aria-hidden=true]')) return null;
    const x = (left + right) / 2,
      y = (top + bottom) / 2;
    const hit = document.elementFromPoint(x, y);
    if (!hit || !node.contains(hit)) return null;
    // Hit testing uses layout coordinates. CDP clicks in the visual viewport, which may
    // be panned after focusing a mobile input, even at scale 1.
    return { x: x - viewport.offsetLeft, y: y - viewport.offsetTop };
  };
  let hydrated = !requireHydration || Object.keys(document).some((key) => key.startsWith('__reactContainer$'));
  const baseTarget = document.querySelector<HTMLBaseElement>('base[target]')?.target;
  const forbiddenPath = /^\/(?:api|@fs|@vite|@id|node_modules)(?:\/|$)/;
  for (const [index, node] of found.entries()) {
    if (!hydrated)
      hydrated = Object.keys(node).some((key) => key.startsWith('__reactProps$') || key.startsWith('__reactFiber$'));
    if (controls.length >= maxControls) break;
    if (node.matches(':disabled,[aria-disabled=true]') || (node.matches('button,input') && node.form)) continue;
    let href = null;
    if (node.hasAttribute('href')) {
      const link = URL.parse(node.href);
      const destination = (node.target || baseTarget || '_self').toLowerCase();
      if (
        !link ||
        link.origin !== origin ||
        link.username ||
        link.password ||
        destination !== '_self' ||
        node.hasAttribute('download') ||
        forbiddenPath.test(link.pathname)
      )
        continue;
      href = link.href;
    }
    const point = visiblePoint(node);
    if (!point) continue;
    // None of these name sources are copied verbatim. A person, post, field value,
    // URL or prompt-like label that isn't in the static vocabulary stays unknown.
    const names = [node.getAttribute('aria-label'), node.getAttribute('title'), node.innerText];
    if (
      names.some((name) =>
        /삭제|탈퇴|로그아웃|제출|저장|게시|결제|구매|보내기|신고|delete|logout|sign out|submit|save|publish|purchase|send|report/i.test(
          name ?? '',
        ),
      )
    )
      continue;
    const intent = names.map((name) => known.get(name?.trim().replace(/\s+/g, ' '))).find(Boolean) ?? 'unknown';
    const tag = node.tagName;
    const declared = node.getAttribute('role');
    const role = (
      ['link', 'button', 'tab', 'menuitem', 'option', 'radio', 'checkbox', 'switch'] as (string | null)[]
    ).includes(declared)
      ? declared!
      : (({ A: 'link', SUMMARY: 'disclosure', SELECT: 'select', INPUT: node.type } as Record<string, string>)[tag] ??
        'button');
    const dialog = node.closest('dialog,[role=dialog]');
    const region = dialog
      ? 'dialog'
      : node.closest('nav,[role=navigation],header')
        ? 'navigation'
        : node.closest('footer')
          ? 'footer'
          : 'content';
    const details = tag === 'SUMMARY' ? node.parentElement?.closest('details') : null;
    const expanded = details ? String(details.open) : node.getAttribute('aria-expanded');
    const selected =
      node.getAttribute('aria-selected') ??
      node.getAttribute('aria-checked') ??
      node.getAttribute('aria-pressed') ??
      (tag === 'INPUT' ? String(node.checked) : null);
    const state =
      expanded === 'true'
        ? 'expanded'
        : expanded === 'false'
          ? 'collapsed'
          : selected === 'true'
            ? 'selected'
            : selected === 'false'
              ? 'unselected'
              : 'default';
    // An unknown action button might publish or otherwise mutate. Unknown same-origin
    // links and explicitly declared toggles/options still allow unscripted discovery.
    if (
      !href &&
      intent === 'unknown' &&
      !['tab', 'disclosure', 'option', 'radio', 'checkbox', 'switch'].includes(role) &&
      state === 'default'
    )
      continue;
    // Opening a native select cannot be explored without an option-oriented action; omit it.
    if (tag === 'SELECT') continue;
    const expectation =
      href && href !== location.href && URL.parse(href)!.hash === location.hash
        ? 'navigation'
        : expanded === 'false'
          ? 'expand'
          : expanded === 'true'
            ? 'collapse'
            : selected === 'false'
              ? 'select'
              : node.getAttribute('aria-haspopup') === 'dialog'
                ? 'dialog'
                : 'none';
    // Explore entry links or declared transient UI, not bare add/remove commands.
    if ((intent === 'add' || intent === 'remove') && expectation === 'none') continue;
    const row = { index, role, intent, region, state, expectation, href };
    if (
      target &&
      location.href === target.page &&
      (Object.keys(row) as (keyof typeof row)[]).every((key) => row[key] === target.control[key])
    )
      return point;
    controls.push(row);
  }
  if (target) return null;
  const renderedError = [...document.querySelectorAll('h1,[role=alert]')].some(
    (node) =>
      visiblePoint(node) &&
      (node.textContent.trim() === '페이지를 불러오지 못했습니다.' ||
        (node.matches('[role=alert]') && /^Error(?: \(참조 코드: [^)]+\))?$/.test(node.textContent.trim()))),
  );
  const notFound = [...document.querySelectorAll('[class*="content__title"]')].some(
    (node) => node.textContent.trim() === '개발 중인 페이지입니다' && visiblePoint(node),
  );
  const shownDialog = [...document.querySelectorAll('dialog[open],[role=dialog]')].some((node) => visiblePoint(node));
  const present = (node: Element) => {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && node.checkVisibility({ checkVisibilityCSS: true });
  };
  const capabilities = [];
  const passwords = [...document.querySelectorAll('input[autocomplete=new-password]')].filter(present);
  if (passwords.length >= 2) capabilities.push('password-change-form');
  if (
    [...document.querySelectorAll('input[type=search],[role=searchbox],input[type=text][aria-label]')].some(
      (node) =>
        present(node) &&
        (node.matches('input[type=search],[role=searchbox]') ||
          known.get(node.getAttribute('aria-label')!.trim().replace(/\s+/g, ' ')) === 'search'),
    )
  )
    capabilities.push('search-field');
  if ([...document.querySelectorAll('input[type=password][name=password]')].some(present))
    capabilities.push('login-form');
  // A sign-in gate opened in place of the destination (KOIN's LoginRequiredModal has no dialog
  // semantics): an overlay that says sign-in is required and offers a known login control.
  // The text is only matched, never copied into the report.
  const overlayOf = (node: Element) => {
    for (let current: Element | null = node; current && current !== document.body; current = current.parentElement)
      if (
        current.matches('dialog[open],[role=dialog],[aria-modal=true]') ||
        getComputedStyle(current).position === 'fixed'
      )
        return current;
    return null;
  };
  const gateText = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (text: Text) =>
      /로그인이 필요|로그인 후 이용|(?:log|sign) in to continue|requires? (?:a )?(?:log|sign)-?in/i.test(text.data)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP,
  });
  for (let text = gateText.nextNode(); text; text = gateText.nextNode()) {
    const overlay = text.parentElement && present(text.parentElement) && overlayOf(text.parentElement);
    if (
      overlay &&
      [...overlay.querySelectorAll<HTMLElement>('a,button,[role=button],[role=link]')].some(
        (node) => present(node) && known.get(node.innerText?.trim().replace(/\s+/g, ' ')) === 'login',
      )
    ) {
      capabilities.push('login-prompt');
      break;
    }
  }
  const surfaces = [
    ...new Set(
      [...document.querySelectorAll<HTMLElement>('h1,h2,[role=heading],header span')]
        .filter(present)
        .map((node) => known.get(node.innerText?.trim()))
        .filter(Boolean),
    ),
  ].sort();
  return {
    href: location.href,
    controls,
    ready: document.readyState === 'complete' && hydrated,
    overflow: locator.scrollWidth - width > 12,
    renderedError,
    notFound,
    shownDialog,
    capabilities,
    surfaces,
    canScrollUp: locator.scrollTop > 1,
    canScrollDown: locator.scrollHeight - locator.scrollTop > locator.clientHeight + 1,
    scrollTop: Math.round(locator.scrollTop),
  };
}

export interface GuardOptions {
  origin: string;
  mainFrame: string;
  /** Private nonce the local Stage proxy requires on a credential POST. */
  loginToken?: string;
  credentials?: boolean;
  /** `METHOD /path` keys of the bodyless fixture writes a trusted click may release, once each. */
  fixtureWrites?: Iterable<string>;
  signal?: AbortSignal;
  onFailure: (error: Error) => void;
}

/** The request policy enforced on one page, with what it counted. */
export interface PageGuard {
  counters(): RequestCounters;
  requestLog(): RequestCount[];
  errorReports(start?: number, end?: number): ErrorReport[];
  blockNavigation(): void;
  quiet(): boolean;
  canReauthenticate(): boolean;
  submitCredential(path: string, submit: () => unknown): Promise<void>;
  clickFixtureWrite(method: string, path: string, click: () => unknown): Promise<void>;
}

interface Permit {
  path: string;
  resolve: (value: unknown) => void;
}

export async function guardPage(
  cdp: CdpSession,
  { origin, mainFrame, loginToken, credentials = Boolean(loginToken), fixtureWrites, signal, onFailure }: GuardOptions,
): Promise<PageGuard> {
  const counters: RequestCounters = {
    mutation: 0,
    navigation: 0,
    external: 0,
    failedRead: 0,
    background: 0,
    reportedError: 0,
  };
  const requestLog = new Map<string, number>();
  // One entry per counted `reportedError`, so counter snapshots slice the errors between them.
  const reportedErrors: ErrorReport[] = [];
  const lastSeen = new Map<string, { source: string; at: number; report: ErrorReport }>();
  let blockedScripts = 0;
  const note = (key: string) => {
    if (requestLog.has(key) || requestLog.size < REQUEST_LOG_LIMIT) requestLog.set(key, (requestLog.get(key) ?? 0) + 1);
  };
  // Counts one page error. `source` is who told us: the debugger or the app's own error tunnel.
  const reportError = (error: ErrorReport, source: 'debugger' | 'app') => {
    if (NETWORK_ERROR.test(`${error.type ?? ''} ${error.message ?? ''}`)) {
      note('network-error (not counted)');
      return;
    }
    // A third-party script the guard blocked never defined its global; code that then names it is not a product defect.
    if (blockedScripts > 0 && error.type === 'ReferenceError') {
      note('blocked-dependency-error (not counted)');
      return;
    }
    const identity = `${error.type ?? ''}\n${error.message ?? ''}`;
    const earlier = lastSeen.get(identity);
    const now = Date.now();
    if (earlier && earlier.source !== source && now - earlier.at < SAME_ERROR_MS) {
      earlier.source = source;
      earlier.at = now;
      if (error.frames && error.frames.length > (earlier.report.frames?.length ?? 0)) {
        earlier.report.frames = error.frames;
      }
      if (error.components) earlier.report.components ??= error.components;
      return;
    }
    lastSeen.set(identity, { source, at: now, report: error });
    counters.reportedError += 1;
    reportedErrors.push(error);
    note(source === 'app' ? 'reported-error POST /monitoring' : 'uncaught-exception');
  };
  const pending = new Set<string>();
  let changed = Date.now();
  let loginPermit: Permit | undefined;
  let writePermit: (Permit & { method: string }) | undefined;
  const remainingWrites = new Set(fixtureWrites);
  const consumed = new Set();
  const fail = () => onFailure(new Error('Browser request policy could not be enforced'));
  const track = (url: string, type: string | undefined) => {
    const parsed = URL.parse(url);
    return parsed?.origin === origin && (type === 'Document' || parsed.pathname.startsWith('/api/'));
  };
  cdp.on('Fetch.requestPaused', (event) => {
    const { requestId, request } = event;
    const disposition = requestDisposition(event, { origin, mainFrame, permittedPath: loginPermit?.path });
    if (disposition === 'credential') {
      // The policy answers `credential` only for the path of a held permit.
      const { path: permittedPath, resolve } = loginPermit!;
      consumed.add(permittedPath);
      loginPermit = undefined;
      // The local Stage proxy also requires the private nonce. Deployed Stage gets the app's own
      // request unmodified (a header override would replace Chrome's cookie/origin handling).
      const params = loginToken
        ? {
            requestId,
            headers: [
              ...Object.entries(request.headers)
                .filter(([name]) => name.toLowerCase() !== LOGIN_HEADER)
                .map(([name, value]) => ({ name, value: String(value) })),
              { name: LOGIN_HEADER, value: loginToken },
            ],
          }
        : { requestId };
      void cdp.send('Fetch.continueRequest', params).then(resolve, fail);
    } else if (
      disposition === 'mutation' &&
      writePermit &&
      event.frameId === mainFrame &&
      ['Fetch', 'XHR'].includes(event.resourceType) &&
      !request.hasPostData &&
      !request.postData &&
      request.method === writePermit.method &&
      request.url === `${origin}${writePermit.path}`
    ) {
      const { resolve } = writePermit;
      writePermit = undefined;
      void cdp.send('Fetch.continueRequest', { requestId }).then(resolve, fail);
    } else if (disposition === 'read') {
      void cdp.send('Fetch.continueRequest', { requestId }).catch(fail);
    } else {
      counters[disposition] += 1;
      if (disposition === 'external' && event.resourceType === 'Script') blockedScripts += 1;
      if (disposition !== 'background') note(`${disposition} ${request.method} ${requestWhere(request.url, origin)}`);
      // The blocked Sentry envelope still tells us the page hit an uncaught error; only item types are read.
      else if (URL.parse(request.url)?.pathname === '/monitoring' && /"type":"event"/.test(request.postData ?? '')) {
        reportError(sentryError(request.postData, origin), 'app');
      }
      void cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(fail);
    }
  });
  cdp.on('Network.requestWillBeSent', ({ requestId, request, type }) => {
    if (track(request.url, type)) {
      changed = Date.now();
      pending.add(requestId);
    }
  });
  const complete = ({ requestId }: { requestId: string }) => {
    if (pending.delete(requestId)) changed = Date.now();
  };
  cdp.on('Network.loadingFinished', complete);
  cdp.on('Network.loadingFailed', complete);
  cdp.on('Network.responseReceived', ({ response, type }) => {
    // Policy-blocked requests usually fail without an HTTP response and count
    // separately. A failed Stage read cannot substantiate a product candidate.
    if (response.status >= 400 && track(response.url, type)) {
      counters.failedRead += 1;
      note(`failed-read ${response.status} ${requestWhere(response.url, origin)}`);
    }
  });
  cdp.on('Page.frameRequestedNavigation', ({ frameId, url }) => {
    if (frameId === mainFrame && URL.parse(url)?.origin !== origin) {
      counters.navigation += 1;
      note(`navigation GET ${requestWhere(url, origin)}`);
      void cdp.send('Page.stopLoading').catch(fail);
    }
  });
  cdp.on('Page.windowOpen', ({ url }) => {
    counters.navigation += 1;
    note(`window-open ${requestWhere(url, origin)}`);
  });
  cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) =>
    reportError(pageException(exceptionDetails, origin), 'debugger'),
  );
  cdp.on('Page.javascriptDialogOpening', ({ type }) => {
    counters.navigation += 1;
    note(`dialog ${type}`);
    void cdp.send('Page.handleJavaScriptDialog', { accept: false }).catch(fail);
  });
  await cdp.send('Network.enable');
  await cdp.send('Network.setBypassServiceWorker', { bypass: true });
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.setBlockedURLs', { urls: ['ws://*', 'wss://*'] });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  return {
    counters: () => ({ ...counters }),
    requestLog: () => [...requestLog].map(([request, count]) => ({ request, count })),
    errorReports: (start, end) => reportedErrors.slice(start, end),
    blockNavigation: () => {
      counters.navigation += 1;
      note('blocked-target');
    },
    quiet: () => pending.size === 0 && Date.now() - changed > 450,
    canReauthenticate: () => credentials && !consumed.has(REAUTH_PATH),
    async submitCredential(path, submit) {
      if (!credentials || loginPermit || consumed.has(path) || ![LOGIN_PATH, REAUTH_PATH].includes(path))
        throw new Error('Stage credential action is not available');
      const sent = new Promise((resolve) => {
        loginPermit = { path, resolve };
      });
      try {
        await submit();
        if (!(await Promise.race([sent.then(() => true), delay(8_000, false, { signal, ref: false })])))
          throw new Error('Stage credential request was not sent');
      } finally {
        loginPermit = undefined;
      }
    },
    async clickFixtureWrite(method, path, click) {
      const key = `${method} ${path}`;
      if (
        !credentials ||
        writePermit ||
        !['PUT', 'DELETE'].includes(method) ||
        !/^\/api\/clubs\/[1-9]\d*\/like(?:\/cancel)?$/.test(path) ||
        !remainingWrites.delete(key)
      )
        throw new Error('Browser fixture write is not permitted');
      const sent = new Promise((resolve) => {
        writePermit = { method, path, resolve };
      });
      try {
        await click();
        if (!(await Promise.race([sent.then(() => true), delay(8_000, false, { signal, ref: false })])))
          throw new Error('The UI did not send the permitted fixture request');
      } finally {
        writePermit = undefined;
      }
    },
  };
}

async function attachIsolated(debugPort: number, signal: AbortSignal): Promise<IsolatedBrowser> {
  const local = `http://127.0.0.1:${debugPort}`;
  const { webSocketDebuggerUrl, targetId } = await waitFor(
    'isolated Chrome',
    async () => {
      const options: RequestInit = {
        signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
        redirect: 'error',
      };
      const list = (await (await fetch(`${local}/json/list`, options)).json()) as {
        id: string;
        type: string;
        url: string;
      }[];
      const initialPage = list.find(({ type, url }) => type === 'page' && url === 'about:blank');
      if (!initialPage) return null;
      const browser = (await (await fetch(`${local}/json/version`, options)).json()) as {
        webSocketDebuggerUrl: string;
      };
      return { webSocketDebuggerUrl: browser.webSocketDebuggerUrl, targetId: initialPage.id };
    },
    15_000,
    signal,
  );
  const root = await connect(webSocketDebuggerUrl, signal);
  let onBlockedTarget: (() => void) | undefined;
  let failure: Error | undefined;
  let session: CdpClient | undefined;
  const interrupt = (error: Error) => {
    failure ??= error;
    root.close();
  };
  const unexpectedTarget = ({ targetInfo }: CdpEvents['Target.attachedToTarget']) => {
    onBlockedTarget?.();
    // Other tabs are paused before their scripts run. Worker and iframe targets
    // remain paused for the life of this isolated browser, never given network access.
    if (targetInfo.type === 'page')
      void root.send('Target.closeTarget', { targetId: targetInfo.targetId }).catch(interrupt);
  };
  root.on('Target.attachedToTarget', (event: CdpEvents['Target.attachedToTarget']) => {
    if (event.targetInfo.targetId === targetId) session = root.session(event.sessionId);
    else unexpectedTarget(event);
  });
  const autoAttach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: TARGET_FILTER };
  try {
    await root.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
    await root.send('Target.setAutoAttach', autoAttach);
    const cdp = await waitFor('isolated Chrome page', () => session, 5_000, signal);
    cdp.on('Target.attachedToTarget', unexpectedTarget);
    root.on('Browser.downloadWillBegin', () => onBlockedTarget?.());
    await cdp.send('Target.setAutoAttach', autoAttach);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    return {
      root,
      cdp,
      interrupt,
      setBlocked: (handler) => {
        onBlockedTarget = handler;
      },
      assertHealthy() {
        if (failure) throw failure;
      },
    };
  } catch (error) {
    root.close();
    throw error;
  }
}

/** What a `prepare` hook (sign-in, preflight) gets to drive the page before exploration starts. */
export interface SessionContext {
  cdp: CdpClient;
  page: Page;
  origin: string;
  submitStageLogin(submit: () => unknown): Promise<void>;
  submitStageReauth(submit: () => unknown): Promise<void>;
  clickFixtureWrite?: PageGuard['clickFixtureWrite'];
}

export interface BrowserSessionOptions {
  origin: string;
  viewport?: Viewport;
  signal?: AbortSignal;
  loginToken?: string;
  credentials?: boolean;
  fixtureWrites?: string[];
  prepare?: (context: SessionContext, signal: AbortSignal) => unknown;
  requireHydration?: boolean;
  binary?: string;
  entryPath?: string;
}

/** One isolated, policy-guarded Chrome page opened on the explored origin. */
export interface BrowserSession {
  /** Counters after `prepare` and before the entry point loaded. */
  initialCounters: RequestCounters;
  observe(): Promise<PageState>;
  goto(entry: string): Promise<void>;
  perform(action: PlannerAction, control: ControlRow | undefined, state: PageState): Promise<boolean>;
  counters: PageGuard['counters'];
  requestLog: PageGuard['requestLog'];
  errorReports: PageGuard['errorReports'];
  screenshot: Page['screenshotViewport'];
  close(): Promise<void>;
}

export async function openBrowserSession({
  origin,
  viewport = 'desktop',
  signal: overallSignal,
  loginToken,
  credentials = false,
  fixtureWrites,
  prepare,
  requireHydration = true,
  binary,
  entryPath = '/',
}: BrowserSessionOptions): Promise<BrowserSession> {
  const lifetime = new AbortController();
  const signal = overallSignal ? AbortSignal.any([lifetime.signal, overallSignal]) : lifetime.signal;
  const profile = await mkdtemp(path.join(os.tmpdir(), 'koin-web-explore-'));
  let chrome: ChromeProcess | undefined;
  let connection: IsolatedBrowser | undefined;
  const close = async () => {
    lifetime.abort();
    connection?.root.close();
    try {
      killChrome(chrome, profile);
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  };
  try {
    const debugPort = await freePort();
    chrome = await startChrome(profile, debugPort, { isolated: true, binary });
    const attached = await attachIsolated(debugPort, signal);
    connection = attached;
    const { cdp } = attached;
    const { frameTree } = await cdp.send<FrameTree>('Page.getFrameTree');
    const guard = await guardPage(cdp, {
      origin,
      mainFrame: frameTree.frame.id,
      loginToken,
      credentials: Boolean(loginToken) || credentials,
      fixtureWrites,
      signal,
      onFailure: attached.interrupt,
    });
    attached.setBlocked(guard.blockNavigation);
    const dimensions = VIEWPORTS[viewport];
    await cdp.send('Emulation.setDeviceMetricsOverride', dimensions);
    if (viewport === 'mobile') {
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: MOBILE_UA, acceptLanguage: 'ko-KR' });
    }
    await cdp.send('Runtime.runIfWaitingForDebugger');
    const page = createPage(cdp, { signal, clickTimeoutMs: 10_000 });
    const context: SessionContext = {
      cdp,
      page,
      origin,
      submitStageLogin: (submit) => guard.submitCredential(LOGIN_PATH, submit),
      submitStageReauth: (submit) => guard.submitCredential(REAUTH_PATH, submit),
      ...(fixtureWrites ? { clickFixtureWrite: guard.clickFixtureWrite } : {}),
    };
    if (prepare) await prepare(context, signal);
    const initialCounters = guard.counters();
    const target = (entry: string) => {
      const url = new URL(entry, origin);
      if (url.origin !== origin || url.username || url.password)
        throw new Error('Entry must stay on the explored origin');
      return url.href;
    };
    const { errorText } = await cdp.send<Navigation>('Page.navigate', { url: target(entryPath) });
    if (errorText) throw new Error('Could not open the exploration entry point');
    await waitFor(
      'exploration entry point',
      () => page.evaluate(`location.origin === ${JSON.stringify(origin)}`),
      10_000,
      signal,
    );
    const floor = (await cdp.send<NavigationHistory>('Page.getNavigationHistory')).currentIndex;
    // `Value` is what `inspectDom` answers: the page state, or the point of the requested control.
    const probe = <Value>(target?: RequestedTarget) => {
      const state = `(${inspectDom})(${JSON.stringify({
        origin,
        labels: STATIC_LABELS,
        selector: SELECTOR,
        maxControls: CONTROLS_LIMIT,
        requireHydration,
        target,
      })})`;
      return page.evaluate<Value>(
        !target && guard.canReauthenticate()
          ? `(() => { const state = ${state}; return state && {...state, authPrompt: Boolean(${passwordPromptExpression(origin)})}; })()`
          : state,
      );
    };
    return {
      initialCounters,
      async observe() {
        let previous: string | undefined;
        const state = await waitFor(
          'settled exploration UI',
          async () => {
            attached.assertHealthy();
            const current = await probe<DomState | null>();
            if (!current?.ready || !guard.quiet()) {
              previous = undefined;
              return null;
            }
            const key = JSON.stringify(current);
            if (key === previous) return current;
            previous = key;
            return null;
          },
          10_000,
          signal,
        );
        const history = await cdp.send<NavigationHistory>('Page.getNavigationHistory');
        const prior = history.entries[history.currentIndex - 1];
        return { ...state, canGoBack: history.currentIndex > floor && URL.parse(prior?.url)?.origin === origin };
      },
      // Open another registered screen in the same signed-in session.
      async goto(entry) {
        attached.assertHealthy();
        const { errorText: failed } = await cdp.send<Navigation>('Page.navigate', { url: target(entry) });
        if (failed) throw new Error('Could not open the screen');
        await waitFor('screen', () => page.evaluate(`location.origin === ${JSON.stringify(origin)}`), 10_000, signal);
        await delay(300, undefined, { signal });
      },
      async perform(action, control, state) {
        attached.assertHealthy();
        if (action === 'click') {
          const point = await probe<Point | null>({ page: state.href, control });
          if (!point) return false;
          await page.clickPoint(point);
        } else if (action === 'back') {
          const history = await cdp.send<NavigationHistory>('Page.getNavigationHistory');
          const prior = history.entries[history.currentIndex - 1];
          if (history.currentIndex <= floor || URL.parse(prior?.url)?.origin !== origin) return false;
          await cdp.send('Page.navigateToHistoryEntry', { entryId: prior.id });
        } else if (action === 'scroll-down' || action === 'scroll-up') {
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: dimensions.width / 2,
            y: dimensions.height / 2,
            deltaX: 0,
            deltaY: Math.ceil(dimensions.height * 0.7) * (action === 'scroll-up' ? -1 : 1),
          });
        } else if (action === 'confirm-auth' && state.authPrompt && guard.canReauthenticate()) {
          await confirmStagePassword(context, (label, test) => waitFor(label, test, 12_000, signal));
        } else return false;
        // React events, router transitions and CSS animations need to start before sampling.
        await delay(300, undefined, { signal });
        return true;
      },
      counters: guard.counters,
      requestLog: guard.requestLog,
      errorReports: guard.errorReports,
      screenshot: page.screenshotViewport,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
