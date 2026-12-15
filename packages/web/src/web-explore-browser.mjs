import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connect, createPage, freePort, killChrome, startChrome, waitFor } from './web-scenario.mjs';
import { LABELS, LOGIN_HEADER, LOGIN_PATH, REAUTH_PATH, requestDisposition } from './web-explore-policy.mjs';
import { confirmStagePassword, passwordPromptExpression } from './web-screen-auth.mjs';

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

const clip = (value, limit) => (typeof value === 'string' && value ? value.slice(0, limit) : undefined);

/**
 * What a blocked Sentry envelope says about its error: exception type and message, the innermost
 * app frame and the route. Lets an issue name the error instead of only counting it.
 */
export function sentryError(envelope) {
  const lines = String(envelope ?? '').split('\n');
  for (let index = 0; index < lines.length - 1; index += 1) {
    let header;
    try {
      header = JSON.parse(lines[index]);
    } catch {
      continue;
    }
    if (header?.type !== 'event') continue;
    let event;
    try {
      event = JSON.parse(lines[index + 1]);
    } catch {
      return { message: 'Sentry 이벤트를 읽지 못했습니다' };
    }
    const exception = event?.exception?.values?.at(-1);
    const frames = Array.isArray(exception?.stacktrace?.frames) ? exception.stacktrace.frames : [];
    const frame = frames.findLast((item) => item?.in_app !== false) ?? frames.at(-1);
    const file = frame && (URL.parse(frame.abs_path ?? frame.filename ?? '')?.pathname ?? frame.filename);
    return Object.fromEntries(
      Object.entries({
        type: clip(exception?.type, 80),
        message: clip(
          exception?.value ?? event?.logentry?.formatted ?? event?.logentry?.message ?? event?.message,
          300,
        ),
        location: frame ? clip(`${file ?? '?'}:${frame.lineno ?? '?'}:${frame.colno ?? '?'}`, 200) : undefined,
        function: clip(frame?.function, 120),
        transaction: clip(event?.transaction, 120),
      }).filter(([, value]) => value !== undefined),
    );
  }
  return { message: 'Sentry 이벤트를 읽지 못했습니다' };
}

// Report shape only: origin-relative path without query, identifier-like segments masked.
function requestWhere(url, origin) {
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
const STATIC_LABELS = Object.entries(LABELS).flatMap(([intent, labels]) => labels.map((label) => [label, intent]));

// Serialized, authored DOM inspection only. No selectors, text, URL or executable code comes from the model.
function inspectDom({ origin, labels, selector, maxControls, requireHydration, target }) {
  if (location.origin !== origin || !document.body) return null;
  const known = new Map(labels);
  const width = document.documentElement.clientWidth;
  const height = visualViewport.height;
  const locator = document.scrollingElement;
  const controls = [];
  const found = document.querySelectorAll(selector);
  const visiblePoint = (node) => {
    const r = node.getBoundingClientRect();
    const left = Math.max(0, r.left),
      right = Math.min(width, r.right);
    const top = Math.max(0, r.top),
      bottom = Math.min(height, r.bottom);
    if (right - left < 3 || bottom - top < 3 || node.closest('[inert],[aria-hidden=true]')) return null;
    const x = (left + right) / 2,
      y = (top + bottom) / 2;
    const hit = document.elementFromPoint(x, y);
    return hit && node.contains(hit) ? { x, y } : null;
  };
  let hydrated = !requireHydration || Object.keys(document).some((key) => key.startsWith('__reactContainer$'));
  const baseTarget = document.querySelector('base[target]')?.target;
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
    const role = ['link', 'button', 'tab', 'menuitem', 'option', 'radio', 'checkbox', 'switch'].includes(declared)
      ? declared
      : ({ A: 'link', SUMMARY: 'disclosure', SELECT: 'select', INPUT: node.type }[tag] ?? 'button');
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
      href && href !== location.href && URL.parse(href).hash === location.hash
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
    if (target && location.href === target.page && Object.keys(row).every((key) => row[key] === target.control[key]))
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
  const present = (node) => {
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
          known.get(node.getAttribute('aria-label').trim().replace(/\s+/g, ' ')) === 'search'),
    )
  )
    capabilities.push('search-field');
  if ([...document.querySelectorAll('input[type=password][name=password]')].some(present))
    capabilities.push('login-form');
  // A sign-in gate opened in place of the destination (KOIN's LoginRequiredModal has no dialog
  // semantics): an overlay that says sign-in is required and offers a known login control.
  // The text is only matched, never copied into the report.
  const overlayOf = (node) => {
    for (let current = node; current && current !== document.body; current = current.parentElement)
      if (
        current.matches('dialog[open],[role=dialog],[aria-modal=true]') ||
        getComputedStyle(current).position === 'fixed'
      )
        return current;
    return null;
  };
  const gateText = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (text) =>
      /로그인이 필요|로그인 후 이용|(?:log|sign) in to continue|requires? (?:a )?(?:log|sign)-?in/i.test(text.data)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP,
  });
  for (let text = gateText.nextNode(); text; text = gateText.nextNode()) {
    const overlay = text.parentElement && present(text.parentElement) && overlayOf(text.parentElement);
    if (
      overlay &&
      [...overlay.querySelectorAll('a,button,[role=button],[role=link]')].some(
        (node) => present(node) && known.get(node.innerText?.trim().replace(/\s+/g, ' ')) === 'login',
      )
    ) {
      capabilities.push('login-prompt');
      break;
    }
  }
  const surfaces = [
    ...new Set(
      [...document.querySelectorAll('h1,h2,[role=heading],header span')]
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

export async function guardPage(
  cdp,
  { origin, mainFrame, loginToken, credentials = Boolean(loginToken), fixtureWrites, signal, onFailure },
) {
  const counters = { mutation: 0, navigation: 0, external: 0, failedRead: 0, background: 0, reportedError: 0 };
  const requestLog = new Map();
  // One entry per counted `reportedError`, so counter snapshots slice the errors between them.
  const reportedErrors = [];
  const note = (key) => {
    if (requestLog.has(key) || requestLog.size < REQUEST_LOG_LIMIT) requestLog.set(key, (requestLog.get(key) ?? 0) + 1);
  };
  const pending = new Set();
  let changed = Date.now();
  let loginPermit;
  let writePermit;
  const remainingWrites = new Set(fixtureWrites);
  const consumed = new Set();
  const fail = () => onFailure(new Error('Browser request policy could not be enforced'));
  const track = (url, type) => {
    const parsed = URL.parse(url);
    return parsed?.origin === origin && (type === 'Document' || parsed.pathname.startsWith('/api/'));
  };
  cdp.on('Fetch.requestPaused', (event) => {
    const { requestId, request } = event;
    const disposition = requestDisposition(event, { origin, mainFrame, permittedPath: loginPermit?.path });
    if (disposition === 'credential') {
      const { path: permittedPath, resolve } = loginPermit;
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
      if (disposition !== 'background') note(`${disposition} ${request.method} ${requestWhere(request.url, origin)}`);
      // The blocked Sentry envelope still tells us the page hit an uncaught error; only item types are read.
      else if (URL.parse(request.url)?.pathname === '/monitoring' && /"type":"event"/.test(request.postData ?? '')) {
        counters.reportedError += 1;
        reportedErrors.push(sentryError(request.postData));
        note('reported-error POST /monitoring');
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
  const complete = ({ requestId }) => {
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

async function attachIsolated(debugPort, signal) {
  const local = `http://127.0.0.1:${debugPort}`;
  const { webSocketDebuggerUrl, targetId } = await waitFor(
    'isolated Chrome',
    async () => {
      const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]), redirect: 'error' };
      const list = await (await fetch(`${local}/json/list`, options)).json();
      const initialPage = list.find(({ type, url }) => type === 'page' && url === 'about:blank');
      if (!initialPage) return null;
      const browser = await (await fetch(`${local}/json/version`, options)).json();
      return { webSocketDebuggerUrl: browser.webSocketDebuggerUrl, targetId: initialPage.id };
    },
    15_000,
    signal,
  );
  const root = await connect(webSocketDebuggerUrl, signal);
  let onBlockedTarget;
  let failure;
  let session;
  const interrupt = (error) => {
    failure ??= error;
    root.close();
  };
  const unexpectedTarget = ({ targetInfo }) => {
    onBlockedTarget?.();
    // Other tabs are paused before their scripts run. Worker and iframe targets
    // remain paused for the life of this isolated browser, never given network access.
    if (targetInfo.type === 'page')
      void root.send('Target.closeTarget', { targetId: targetInfo.targetId }).catch(interrupt);
  };
  root.on('Target.attachedToTarget', (event) => {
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
}) {
  const lifetime = new AbortController();
  const signal = overallSignal ? AbortSignal.any([lifetime.signal, overallSignal]) : lifetime.signal;
  const profile = await mkdtemp(path.join(os.tmpdir(), 'koin-web-explore-'));
  let chrome;
  let connection;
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
    connection = await attachIsolated(debugPort, signal);
    const { cdp } = connection;
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const guard = await guardPage(cdp, {
      origin,
      mainFrame: frameTree.frame.id,
      loginToken,
      credentials: Boolean(loginToken) || credentials,
      fixtureWrites,
      signal,
      onFailure: connection.interrupt,
    });
    connection.setBlocked(guard.blockNavigation);
    const dimensions = VIEWPORTS[viewport];
    await cdp.send('Emulation.setDeviceMetricsOverride', dimensions);
    if (viewport === 'mobile') {
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: MOBILE_UA, acceptLanguage: 'ko-KR' });
    }
    await cdp.send('Runtime.runIfWaitingForDebugger');
    const page = createPage(cdp, { signal, clickTimeoutMs: 10_000 });
    const context = {
      cdp,
      page,
      origin,
      submitStageLogin: (submit) => guard.submitCredential(LOGIN_PATH, submit),
      submitStageReauth: (submit) => guard.submitCredential(REAUTH_PATH, submit),
      ...(fixtureWrites ? { clickFixtureWrite: guard.clickFixtureWrite } : {}),
    };
    if (prepare) await prepare(context, signal);
    const initialCounters = guard.counters();
    const target = (entry) => {
      const url = new URL(entry, origin);
      if (url.origin !== origin || url.username || url.password)
        throw new Error('Entry must stay on the explored origin');
      return url.href;
    };
    const { errorText } = await cdp.send('Page.navigate', { url: target(entryPath) });
    if (errorText) throw new Error('Could not open the exploration entry point');
    await waitFor(
      'exploration entry point',
      () => page.evaluate(`location.origin === ${JSON.stringify(origin)}`),
      10_000,
      signal,
    );
    const floor = (await cdp.send('Page.getNavigationHistory')).currentIndex;
    const probe = (target) => {
      const state = `(${inspectDom})(${JSON.stringify({
        origin,
        labels: STATIC_LABELS,
        selector: SELECTOR,
        maxControls: CONTROLS_LIMIT,
        requireHydration,
        target,
      })})`;
      return page.evaluate(
        !target && guard.canReauthenticate()
          ? `(() => { const state = ${state}; return state && {...state, authPrompt: Boolean(${passwordPromptExpression(origin)})}; })()`
          : state,
      );
    };
    return {
      initialCounters,
      async observe() {
        let previous;
        const state = await waitFor(
          'settled exploration UI',
          async () => {
            connection.assertHealthy();
            const current = await probe();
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
        const history = await cdp.send('Page.getNavigationHistory');
        const prior = history.entries[history.currentIndex - 1];
        return { ...state, canGoBack: history.currentIndex > floor && URL.parse(prior?.url)?.origin === origin };
      },
      // Open another registered screen in the same signed-in session.
      async goto(entry) {
        connection.assertHealthy();
        const { errorText: failed } = await cdp.send('Page.navigate', { url: target(entry) });
        if (failed) throw new Error('Could not open the screen');
        await waitFor('screen', () => page.evaluate(`location.origin === ${JSON.stringify(origin)}`), 10_000, signal);
        await delay(300, undefined, { signal });
      },
      async perform(action, control, state) {
        connection.assertHealthy();
        if (action === 'click') {
          const point = await probe({ page: state.href, control });
          if (!point) return false;
          await page.clickPoint(point);
        } else if (action === 'back') {
          const history = await cdp.send('Page.getNavigationHistory');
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
