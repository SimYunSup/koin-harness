import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEPLOYED_STAGE, LOGIN_HEADER, LOGIN_PATH, REAUTH_PATH } from './web-explore-policy.ts';
import type { CdpClient, Page } from './web-scenario.ts';
import type { Screen } from './web-suite.ts';

export interface StageConfigOptions {
  readOnly?: boolean;
  readinessPath?: string;
  allowLogin?: boolean;
}

/** Runs the click that submits a credential form; the explorer wraps it to permit that one POST. */
export type CredentialSubmit = (submit: () => Promise<unknown>) => Promise<unknown>;

/** The browser handles the Stage sign-in steps need. */
export interface StageContext {
  cdp: Pick<CdpClient, 'send'>;
  page: {
    evaluate: Page['evaluate'];
    click(description: string, locator: string): Promise<unknown>;
  };
  origin: string;
  submitStageLogin?: CredentialSubmit;
  submitStageReauth?: CredentialSubmit;
}

/** Resolves once `probe` is truthy. Callers bind their own timeout and abort signal. */
export type StageWaitFor = (description: string, probe: () => Promise<unknown>) => Promise<unknown>;

export type StageScreen = Pick<Screen, 'id' | 'path' | 'access'>;

export type StageBlocker = 'stage-origin-unverified' | 'missing-stage-credentials' | 'stage-login-unavailable';

/** Route parameters the Stage fixture account must be able to bind. */
export type FixtureKey = 'postId' | 'userId' | 'shopId' | 'ownReviewId' | 'otherReviewId';
export type FixtureBindings = Partial<Record<FixtureKey, number>>;
export type FixtureDependency =
  | 'joined-callvan-post'
  | 'second-callvan-participant'
  | 'fixture-shop'
  | 'account-owned-review'
  | 'reportable-other-review';

export interface StageFindings {
  stageOrigin: 'verified' | 'unverified';
  login: 'not-requested' | 'verified' | StageBlocker;
  fixtures: Partial<Record<FixtureDependency, 'not-checked' | 'verified' | 'unavailable'>>;
}

/** A protected screen's concrete route, or the prerequisite that keeps it from being opened. */
export type StageRoute =
  | { path: string; blocked?: undefined }
  | { blocked: StageBlocker | FixtureDependency; path?: undefined };

export interface StagePreflight {
  findings: StageFindings;
  routes: Map<string, StageRoute>;
}

/** Page region to capture, in CSS pixels of the whole document. */
export interface Clip {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

export interface PasswordPrompt {
  field: HTMLInputElement;
  submit: HTMLButtonElement;
}

interface CallvanPost {
  id: number;
  is_joined?: boolean;
  current_participants: number;
}

interface CallvanDetail {
  id: number;
  participants?: { is_me?: boolean; user_id: number }[];
}

interface ShopReview {
  is_mine?: boolean;
  is_reported?: boolean;
  review_id: number;
}

// Verify the actual Worker binding before any credential-bearing request. Keep the
// app's real gateway, transport, credential checks and session cookies unchanged.
export async function stageConfig(
  directory: string,
  webDir: string,
  { readOnly = false, readinessPath, allowLogin = false }: StageConfigOptions = {},
): Promise<string> {
  const file = path.join(directory, 'vite.config.mjs');
  const app = path.relative(directory, path.join(webDir, 'vite.config.ts')).replaceAll('\\', '/');
  const target = path.join(webDir, 'src/utils/ssr/apiTarget.ts').replaceAll('\\', '/');
  const credentialPaths = allowLogin ? [LOGIN_PATH, REAUTH_PATH] : [];
  const module = `import * as actual from ${JSON.stringify(target)};
    export * from ${JSON.stringify(target)};
    import {env} from 'cloudflare:workers';
    export function getApiBaseUrl() {
      const base = actual.getApiBaseUrl();
      if (env.KOIN_API || base !== 'https://api.stage.koreatech.in') throw new Error('Stage API required');
      return base;
    }
    export async function fetchApiRequest(request) {
      const url = new URL(request.url);
      if (url.origin !== getApiBaseUrl()) throw new Error('Stage API required');
      ${
        readOnly
          ? `if (url.pathname.replace(/\\/+$/, '').toLowerCase() === '/user/authenticate' ||
        (request.method !== 'GET' && request.method !== 'HEAD' &&
        !(request.method === 'POST' && ${JSON.stringify(credentialPaths.map((item) => item.slice(4)))}.includes(url.pathname) && !url.search))) {
        return new Response(null, {status: 405});
      }`
          : ''
      }
      const result = await actual.fetchApiRequest(${readOnly ? "new Request(request, {redirect: 'manual'})" : 'request'});
      if (url.pathname !== '/v2/web/auth/session') return result;
      const proof = new Response(result.body, result);
      proof.headers.set('X-Harness-Stage-Origin', url.origin);
      return proof;
    }`;
  await writeFile(
    file,
    `import original from ${JSON.stringify(app)};
    export default async env => {
      if (env.command !== 'serve' || env.isPreview) throw new Error('Stage verifier is dev-only');
      const config = await original(env);
      return {...config, ${readOnly ? 'server: {...config.server, hmr: false},' : ''} plugins: [{
        name: 'stage-only-api-transport', enforce: 'pre',
        ${
          readOnly
            ? `configureServer(server) {
          const loginToken = process.env.HARNESS_STAGE_LOGIN_TOKEN;
          server.middlewares.use((req, res, next) => {
            const credentialRequest = loginToken && req.method === 'POST' &&
              ${JSON.stringify(credentialPaths)}.includes(req.url) &&
              req.headers[${JSON.stringify(LOGIN_HEADER)}] === loginToken;
            delete req.headers[${JSON.stringify(LOGIN_HEADER)}];
            if (req.method !== 'GET' && req.method !== 'HEAD' && !credentialRequest) {
              res.statusCode = 405;
              return res.end();
            }
            if (req.url !== ${JSON.stringify(readinessPath)}) return next();
            res.statusCode = 204;
            res.end();
          });
        },`
            : ''
        }
        resolveId(id, importer, options) {
          if (options.ssr && id === 'utils/ssr/apiTarget') return '\\0stage-only-transport';
        },
        load(id) { if (id === '\\0stage-only-transport') return ${JSON.stringify(module)}; }
      }, ...config.plugins]};
    };`,
  );
  return file;
}

// Only the harness owns these inputs. Never send them to Vite/Chrome as environment variables.
const loginId = process.env.KOIN_STAGE_LOGIN_ID;
const password = process.env.MAESTRO_USER_PASSWORD;
// Build a fresh environment so a new provider token is private without a code change.
const childKeys = new Set(
  'PATH PATHEXT SYSTEMROOT WINDIR COMSPEC TEMP TMP TMPDIR HOME USERPROFILE HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA PROGRAMFILES PROGRAMFILES(X86) PROGRAMDATA SYSTEMDRIVE NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE LANG LC_ALL TZ DISPLAY XDG_RUNTIME_DIR AUTOFIX_OFFLINE_SMOKE WORKERS_CI'.split(
    ' ',
  ),
);
export function screenChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([key]) => childKeys.has(key.toUpperCase())));
}

const bySelector = (selector: string | null) => `() => document.querySelector(${JSON.stringify(selector)})`;
const button = (label: string) =>
  `() => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)} && b.getClientRects().length)`;

async function enterField(
  { cdp, page, origin }: StageContext,
  selector: string | null,
  value: string | undefined,
  allowedPath?: string,
  locator = bySelector(selector),
) {
  await page.click('stage account field', locator);
  if (
    !(await page.evaluate(
      `location.origin === ${JSON.stringify(origin)} &&
        (${!allowedPath} || location.pathname.replace(/\\/$/, '') === ${JSON.stringify(allowedPath ?? '')}) &&
        ${selector ? `document.activeElement.matches(${JSON.stringify(selector)})` : `document.activeElement === (${locator})()`}`,
    ))
  )
    throw new Error('Unexpected origin or focused stage account field');
  await cdp.send('Input.insertText', { text: value });
}

async function proveAnonymousStage(context: StageContext, waitFor: StageWaitFor) {
  const { cdp, page, origin } = context;
  if (origin !== 'http://localhost:3000' || process.env.AUTOFIX_OFFLINE_SMOKE === '1') return false;
  await cdp.send('Page.navigate', { url: `${origin}/auth?redirect=/setting` });
  await waitFor('local preview origin', () => page.evaluate(`location.origin === ${JSON.stringify(origin)}`));
  return page.evaluate<boolean>(`location.origin === ${JSON.stringify(origin)} &&
    fetch('/api/v2/web/auth/session', {cache:'no-store', redirect:'error', signal:AbortSignal.timeout(10000)}).then(async r =>
      r.status === 200 && r.headers.get('X-Harness-Stage-Origin') === 'https://api.stage.koreatech.in' &&
      (await r.json()).authenticated === false)`);
}

async function signIn(context: StageContext, waitFor: StageWaitFor) {
  const { page, origin, submitStageLogin = (submit) => submit() } = context;
  await waitFor('hydrated stage login form', () =>
    page.evaluate(
      `location.origin === ${JSON.stringify(origin)} && ['/auth','/auth/'].includes(location.pathname) && Boolean(document.querySelector('input[name=userId]') && Object.keys(document.querySelector('input[name=userId]')).some(k => k.startsWith('__reactProps$')))`,
    ),
  );
  await enterField(context, 'input[name=userId]', loginId, '/auth');
  await enterField(context, 'input[type=password][name=password]', password, '/auth');
  await submitStageLogin(() => page.click('submit stage login', bySelector('form button[type=submit]')));
  try {
    await waitFor('stage login to complete', () =>
      page.evaluate(
        `location.origin === ${JSON.stringify(origin)} && ['/setting','/setting/'].includes(location.pathname)`,
      ),
    );
  } catch (error) {
    // Where the app stopped, the login responses' HTTP status and any visible toast; never the typed values.
    const where = await page
      .evaluate(
        `JSON.stringify({path: location.pathname, login: performance.getEntriesByType('resource').filter(e => new URL(e.name).pathname.startsWith('/api/v2/web/auth/')).map(e => new URL(e.name).pathname.slice(17) + ':' + e.responseStatus), toast: [...document.querySelectorAll('[role=status],[role=alert],.Toastify__toast,[class*=toast]')].map(n => n.textContent.trim()).filter(Boolean).join(' | ').slice(0, 80)})`,
      )
      .catch(() => null);
    throw new Error(`${(error as Error).message}${where ? ` ${where}` : ''}`);
  }
  if (!(await authenticated(page, origin))) throw new Error('Stage session was not authenticated after login');
}

/** Deployed Stage login through the app's own form; the harness permits only that one credential POST. */
export async function signInDeployedStage(context: StageContext, waitFor: StageWaitFor): Promise<void> {
  const { cdp, origin } = context;
  if (origin !== DEPLOYED_STAGE || !loginId || !password)
    throw new Error('Deployed Stage credentials are not configured');
  const { errorText } = await cdp.send<{ errorText?: string }>('Page.navigate', {
    url: `${origin}/auth?redirect=/setting`,
  });
  if (errorText) throw new Error('Stage login page could not be opened');
  await signIn(context, waitFor);
}

export function authenticated(page: Pick<Page, 'evaluate'>, origin = 'http://localhost:3000'): Promise<boolean> {
  if (origin !== 'http://localhost:3000' && origin !== DEPLOYED_STAGE) return Promise.resolve(false);
  // The local preview additionally proves its transport reached the Stage API.
  const proof =
    origin === DEPLOYED_STAGE ? '' : `r.headers.get('X-Harness-Stage-Origin') === 'https://api.stage.koreatech.in' && `;
  return page.evaluate<boolean>(
    `location.origin === ${JSON.stringify(origin)} && fetch('/api/v2/web/auth/session', {cache:'no-store', redirect:'error', signal:AbortSignal.timeout(10000)}).then(async r =>
      r.status === 200 && ${proof}(await r.json()).authenticated === true)`,
  );
}

const CURRENT_PASSWORD = 'input[type=password][placeholder="비밀번호를 입력해주세요"]';

// The app's existing prompt uses an aria-hidden backdrop. Verify the visual
// hit points, field and confirm button in the same prompt, not an ARIA role.
export function currentPasswordPrompt(origin: string, selector: string): PasswordPrompt | null {
  if (location.origin !== origin) return null;
  const visible = (node: Element) => {
    const rect = node.getBoundingClientRect();
    if (rect.width < 3 || rect.height < 3) return false;
    return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  };
  const matches = [...document.querySelectorAll<HTMLInputElement>(selector)].filter(
    (field) => visible(field) && !field.form && !field.disabled && field.autocomplete !== 'new-password',
  );
  if (matches.length !== 1) return null;
  const [field] = matches;
  const controls = field.parentElement;
  const prompt = controls?.parentElement?.parentElement;
  if (
    !prompt ||
    ![...prompt.querySelectorAll('div')].some(
      (node) =>
        node.childElementCount === 0 &&
        node.textContent.trim() === '보안을 위해 비밀번호 입력이 필요합니다.' &&
        visible(node),
    )
  )
    return null;
  const buttons = [...controls!.querySelectorAll<HTMLButtonElement>('button[type=button]')].filter(
    (node) => !node.disabled && node.textContent.trim() === '확인하기' && visible(node),
  );
  return buttons.length === 1 ? { field, submit: buttons[0] } : null;
}

export const passwordPromptExpression = (origin: string): string =>
  `(${currentPasswordPrompt})(...${JSON.stringify([origin, CURRENT_PASSWORD])})`;

export async function confirmStagePassword(context: StageContext, waitFor: StageWaitFor): Promise<void> {
  const { origin, page, submitStageReauth } = context;
  const prompt = passwordPromptExpression(origin);
  if (
    !password ||
    !submitStageReauth ||
    !(await authenticated(page, origin)) ||
    !(await page.evaluate(`Boolean(${prompt})`))
  )
    throw new Error('Stage password prompt was not verified');
  await enterField(context, null, password, undefined, `() => (${prompt})?.field`);
  await submitStageReauth(() => page.click('confirm stage account password', `() => (${prompt})?.submit`));
  await waitFor('stage password confirmation to finish', () => page.evaluate(`!(${prompt})`));
}

// Reauthentication is an application navigation: the password confirmation is deliberately
// not persisted across hard reloads. Never replace it by writing Zustand or browser storage.
export async function openProfile(context: StageContext, waitFor: StageWaitFor): Promise<void> {
  const { cdp, page, origin } = context;
  await cdp.send('Page.navigate', { url: `${origin}/setting` });
  await page.click('authenticated profile settings', button('프로필'));
  await enterField(context, CURRENT_PASSWORD, password);
  await page.click('confirm stage account password', button('확인하기'));
  await waitFor('password-confirmed profile', () =>
    page.evaluate(`location.pathname === '/auth/modifyinfo' || location.pathname === '/auth/modifyinfo/'`),
  );
}

// Runs in the signed-in browser once. Return only route bindings (ephemeral positive IDs).
// Never serialize a response, participant, review or resolved URL into an artifact.
async function fixtureBindings(templates: string[], postId: number | null | undefined, shopId: number) {
  if (location.origin !== 'http://localhost:3000') throw new Error('Unexpected preview origin');
  const needed = (key: FixtureKey) => templates.some((template) => template.includes(`:${key}`));
  const id = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
  const get = async <Body>(path: string): Promise<Body | null> => {
    try {
      const response = await fetch(`/api${path}`, {
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  };
  const bindings: FixtureBindings = {};
  if (needed('postId')) {
    if (postId === null) {
      const { posts } = (await get<{ posts?: CallvanPost[] }>('/callvan?joined=true&page=1&limit=50')) ?? {};
      const joined = Array.isArray(posts) ? posts.filter((p) => p?.is_joined === true && id(p.id)) : [];
      postId = (needed('userId') ? (joined.find((p) => p.current_participants > 1) ?? joined[0]) : joined[0])?.id;
    }
    const detail = id(postId) ? await get<CallvanDetail>(`/callvan/posts/${postId}`) : null;
    if (
      detail?.id === postId &&
      Array.isArray(detail?.participants) &&
      detail.participants.some((p) => p?.is_me === true)
    ) {
      bindings.postId = postId;
      const other = detail.participants.find((p) => p?.is_me === false && id(p.user_id));
      if (other && needed('userId')) bindings.userId = other.user_id;
    }
  }
  if (needed('shopId') && id(shopId) && (await get<{ id: number }>(`/shops/${shopId}`))?.id === shopId) {
    bindings.shopId = shopId;
    for (const [key, own] of [
      ['ownReviewId', true],
      ['otherReviewId', false],
    ] as const) {
      if (!needed(key)) continue;
      const { reviews } =
        (await get<{ reviews?: ShopReview[] }>(`/shops/${shopId}/reviews${own ? '/me' : ''}?sorter=LATEST`)) ?? {};
      const review =
        Array.isArray(reviews) &&
        reviews.find((r) => r?.is_mine === own && (own || r.is_reported === false) && id(r.review_id));
      if (review) bindings[key] = review.review_id;
    }
  }
  return bindings;
}

const dependencies: Record<FixtureKey, FixtureDependency> = {
  postId: 'joined-callvan-post',
  userId: 'second-callvan-participant',
  shopId: 'fixture-shop',
  ownReviewId: 'account-owned-review',
  otherReviewId: 'reportable-other-review',
};

// Kept separate from the route cache so callers cannot accidentally write IDs into evidence.
export async function stagePreflight(
  context: StageContext,
  screens: readonly StageScreen[],
  waitFor: StageWaitFor,
): Promise<StagePreflight> {
  const protectedScreens = screens.filter((s) => s.access === 'authenticated');
  const stageOrigin = await proveAnonymousStage(context, waitFor).catch(() => false);
  const findings: StageFindings = {
    stageOrigin: stageOrigin ? 'verified' : 'unverified',
    login: 'not-requested',
    fixtures: {},
  };
  let blocked: StageBlocker | null = null;
  if (protectedScreens.length) {
    if (!stageOrigin) blocked = 'stage-origin-unverified';
    else if (!loginId || !password) blocked = 'missing-stage-credentials';
    else {
      try {
        await signIn(context, waitFor);
      } catch {
        blocked = 'stage-login-unavailable';
      }
    }
    findings.login = blocked ?? 'verified';
  }
  const templates = protectedScreens.map((s) => s.path);
  let bindings: FixtureBindings = {};
  if (!blocked && templates.some((p) => p.includes(':'))) {
    const input = process.env.KOIN_STAGE_CALLVAN_POST_ID;
    const args = [
      templates,
      input ? (Number.isSafeInteger(Number(input)) ? Number(input) : -1) : null,
      Number(process.env.KOIN_STAGE_SHOP_ID || 11),
    ];
    bindings =
      (await context.page
        .evaluate<FixtureBindings | null>(`(${fixtureBindings})(...${JSON.stringify(args)})`)
        .catch(() => null)) ?? {};
  }
  const routes = new Map<string, StageRoute>();
  for (const { id, path } of protectedScreens) {
    let unavailable: StageBlocker | FixtureDependency | null = blocked;
    const route = path.replace(/:(\w+)/g, (_: string, key: FixtureKey) => {
      const available = Number.isSafeInteger(bindings[key]) && (bindings[key] ?? 0) > 0;
      findings.fixtures[dependencies[key]] = blocked ? 'not-checked' : available ? 'verified' : 'unavailable';
      if (!available) unavailable ??= dependencies[key];
      return available ? String(bindings[key]) : '';
    });
    routes.set(id, unavailable ? { blocked: unavailable } : { path: route });
  }
  return { findings, routes };
}

// Record only the public label (or the empty chat composer), never a whole signed-in
// viewport containing profile details, review content, or chat messages.
function visibleClip(selector: string | null, label: string | null): Clip | null {
  const nodes = selector ? document.querySelectorAll(selector) : document.querySelectorAll('body *');
  for (const element of nodes) {
    const text = [...element.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim() === label);
    if (selector ? !(element instanceof HTMLTextAreaElement && element.value === '') : !text) continue;
    if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    element.scrollIntoView({ block: 'center', behavior: 'instant' });
    const range = document.createRange();
    if (text) range.selectNodeContents(text);
    const { x, y, width, height } = text ? range.getBoundingClientRect() : element.getBoundingClientRect();
    if (!(width > 0 && height > 0) || !element.contains(document.elementFromPoint(x + width / 2, y + height / 2)))
      continue;
    return { x: scrollX + x, y: scrollY + y, width, height, scale: 1 };
  }
  return null;
}

export function targetClip(
  page: Pick<Page, 'evaluate'>,
  { target, targetText }: Pick<Screen, 'target' | 'targetText'>,
): Promise<Clip | null> {
  return page.evaluate<Clip | null>(`(${visibleClip})(...${JSON.stringify([target, targetText])})`);
}
