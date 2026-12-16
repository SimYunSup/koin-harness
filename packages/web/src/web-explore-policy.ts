import { spawn } from 'node:child_process';
import type { ControlRow } from './web-explore-browser.ts';

export const DEPLOYED_STAGE = 'https://stage.koreatech.in';
export const LOGIN_PATH = '/api/v2/web/auth/login';
export const REAUTH_PATH = '/api/user/check/password';
export const LOGIN_HEADER = 'x-koin-harness-login';
const READ_METHODS = new Set(['GET', 'HEAD']);

/** What the request policy decides for one paused request. */
export type RequestDisposition = 'navigation' | 'external' | 'credential' | 'background' | 'mutation' | 'read';

/** The part of a paused CDP request (`Fetch.requestPaused`) the policy reads. */
export interface PolicyRequest {
  request: { url: string; method: string };
  resourceType: string;
  frameId: string;
}

export interface RequestPolicy {
  origin: string;
  mainFrame: string;
  /** Path of the one credential POST the harness itself is sending right now, if any. */
  permittedPath?: string;
}

export function requestDisposition(
  { request, resourceType, frameId }: PolicyRequest,
  { origin, mainFrame, permittedPath }: RequestPolicy,
): RequestDisposition {
  const url = URL.parse(request.url);
  const document = resourceType === 'Document';
  if (
    !url ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    (url.protocol !== 'http:' && origin !== DEPLOYED_STAGE)
  )
    return document ? 'navigation' : 'external';
  if (document && frameId !== mainFrame) return 'navigation';
  // A credential POST is allowed only while the harness itself holds a one-shot permit
  // for exactly this path (its own login/reauth click), on any approved origin.
  if (
    request.method === 'POST' &&
    permittedPath &&
    frameId === mainFrame &&
    ['Fetch', 'XHR'].includes(resourceType) &&
    url.pathname === permittedPath &&
    !url.search
  )
    return 'credential';
  // These independent background calls still fail at CDP; they do not make the
  // user's read-only navigation a mutation. Never exempt queries or another path.
  // `/monitoring` is the web app's own Sentry tunnel (apps/web/src/routes/monitoring.ts).
  if (
    request.method === 'POST' &&
    !url.search &&
    (url.pathname === '/monitoring' ||
      (origin === DEPLOYED_STAGE && ['/api/abtest/assign', '/cdn-cgi/rum'].includes(url.pathname)))
  )
    return 'background';
  if (!READ_METHODS.has(request.method)) return 'mutation';
  // Authentication links with tokens can have side effects even when loaded via GET.
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname).replace(/\/+$/, '').toLowerCase();
  } catch {
    return 'navigation';
  }
  if (['/api/user/authenticate', LOGIN_PATH, REAUTH_PATH].includes(pathname)) return 'mutation';
  if (document && /^\/(?:api|@fs|@vite|@id|node_modules)(?:\/|$)/.test(pathname)) return 'navigation';
  return 'read';
}

// This is an intent vocabulary, not a route or action catalog. A label can name a
// planner control only when the UI itself exposes that exact visible/static name.
export const LABELS: Record<string, string[]> = {
  home: ['홈', 'Home', 'KOIN', '코인'],
  menu: ['메뉴', '메뉴 버튼', '전체 메뉴', 'Menu'],
  school: ['학교생활', '캠퍼스', '학교생활 가이드', '교내시설', '캠퍼스 정보'],
  community: ['커뮤니티', 'Community'],
  services: ['서비스', '생활편의', '전체 서비스', '전체보기', '전체 보기', 'View all'],
  transit: ['교통', '버스', '버스 교통편', '버스 시간표', '가장 빠른 버스', '시간표 보러가기', '버스 노선'],
  busType: ['셔틀', '셔틀버스', '시내버스', '고속버스', '교내 셔틀', '시외버스'],
  dining: ['식단', '오늘의 식단', '학식', 'Cafeteria', 'Dining'],
  breakfast: ['아침', 'Breakfast'],
  lunch: ['점심', 'Lunch'],
  dinner: ['저녁', 'Dinner'],
  calendar: ['달력', '날짜 선택', '오늘', '이전 주', '다음 주', '지난 주', 'Today', 'Calendar'],
  notice: ['공지사항', '공지', 'Notice', 'Notices'],
  lostAndFound: ['분실물', '습득물', 'Lost and Found'],
  clubs: ['동아리', 'Clubs'],
  shops: ['주변 상점', '주변상점', '상점', '혜택 상점', '제휴 상점', 'Stores'],
  timetable: ['시간표', '강의 시간표', 'Timetable'],
  housing: ['복덕방', '주거정보', 'Housing'],
  callvan: ['콜밴', '콜밴팟', '콜밴팟 모집', '콜밴 찾기', 'Callvan'],
  settings: ['설정', 'Settings'],
  profile: ['프로필', 'Profile'],
  login: ['로그인', '로그인하기', '로그인 하기', 'Log in', 'Login', 'Sign in'],
  passwordChange: ['비밀번호 변경', '비밀번호 바꾸기', 'Change password', 'Change Password'],
  accountProfile: ['내 프로필', '내 정보 수정하기', '정보수정', '정보 변경', 'My Profile', 'My profile'],
  notifications: ['알림', 'Notifications'],
  messages: ['쪽지', 'Messages'],
  filters: ['필터', '분류', '정렬', '카테고리', 'Filter', 'Sort'],
  search: ['검색', '건물 검색', '건물명 검색', 'Search'],
  add: ['추가', '강의 추가', '시간표 추가', 'Add'],
  remove: ['제거', '강의 제거', '시간표 제거', 'Remove'],
  tabs: ['전체', '목록', '상세', '이용 안내', '정보', '메뉴 보기', 'All', 'Details'],
  all: ['전체 선택', '모두 보기', 'Select all'],
  more: ['더보기', '더 보기', '펼치기', 'More', 'Show more'],
  less: ['접기', 'Show less'],
  previous: ['이전', '이전 페이지', 'Previous'],
  next: ['다음 페이지', 'Next page'],
  back: ['뒤로', '뒤로가기', '뒤로가기 버튼', 'Back'],
  close: ['닫기', '닫기 버튼', '취소', 'Close', 'Cancel'],
};
export type PlannerAction = 'click' | 'back' | 'scroll-down' | 'scroll-up' | 'confirm-auth' | 'stop';
export type PlannerGoal = 'navigate' | 'inspect' | 'compare-options' | 'return' | 'look-for-controls' | 'done';

/** A control as the planner sees it: no selector, text or URL. */
export interface PlannerControl extends Pick<ControlRow, 'role' | 'intent' | 'region' | 'state' | 'expectation'> {
  id: number;
  repeated: boolean;
  tried: number;
}

/** What may be chosen right now. */
export interface PlannerChoices {
  controls: PlannerControl[];
  actions: PlannerAction[];
}

/** One earlier step, reduced to what the planner may read. */
export interface PlannerMove {
  action: PlannerAction;
  goal: PlannerGoal;
  intent: string | null;
  from: string;
  to: string | null;
  outcome: string;
}

export interface VisitedView {
  view: string;
  visits: number;
}

const objectives = ['follow-detail', 'compare-options', 'check-return'] as const;
type Objective = (typeof objectives)[number];

export interface Journey {
  start: number;
  origin: string;
  intent: string | null;
  objective: Objective;
}

export interface PlannerView extends PlannerChoices {
  view: string;
  capabilities: string[];
  recent: PlannerMove[];
  journey?: Journey;
  surfaces: string[];
  dialog: boolean;
  recovery: boolean;
  visitedViews: VisitedView[];
  stepsLeft: number;
}

/** A planner reply. The fields are only what the planner claims until `validateDecision` has checked them. */
export interface PlannerDecision {
  objective: Objective | 'continue';
  action: PlannerAction;
  control: number;
  goal: PlannerGoal;
}

export type Planner = (view: PlannerView) => PlannerDecision | Promise<PlannerDecision>;

export const ACTIONS: PlannerAction[] = ['click', 'back', 'scroll-down', 'scroll-up', 'confirm-auth', 'stop'];
export const GOALS: PlannerGoal[] = ['navigate', 'inspect', 'compare-options', 'return', 'look-for-controls', 'done'];
const GOALS_FOR_ACTION: Record<PlannerAction, PlannerGoal[]> = {
  click: ['navigate', 'inspect', 'compare-options', 'return'],
  'confirm-auth': ['navigate', 'inspect'],
  back: ['return'],
  'scroll-down': ['look-for-controls'],
  'scroll-up': ['look-for-controls'],
  stop: ['done'],
};

export function plannerView(
  state: Pick<PlannerView, 'view' | 'capabilities' | 'surfaces'> & { shownDialog: boolean },
  available: PlannerChoices,
  trace: PlannerMove[],
  stepsLeft: number,
  visitedViews: VisitedView[] = [],
  journey?: Journey,
  recovery = false,
): PlannerView {
  return {
    view: state.view,
    surfaces: state.surfaces,
    dialog: state.shownDialog,
    journey,
    recovery,
    controls: available.controls.map(({ id, role, intent, region, state, expectation, repeated, tried }) => ({
      id,
      role,
      intent,
      region,
      state,
      expectation,
      repeated,
      tried,
    })),
    actions: available.actions,
    capabilities: state.capabilities,
    recent: trace.map(({ action, goal, intent, from, to, outcome }) => ({ action, goal, intent, from, to, outcome })),
    visitedViews,
    stepsLeft,
  };
}

export function validateDecision(decision: PlannerDecision | null, available: PlannerView): PlannerDecision {
  if (
    decision === null ||
    typeof decision !== 'object' ||
    Object.keys(decision).sort().join(',') !== 'action,control,goal,objective' ||
    (decision.objective === 'continue' ? !available.journey : !objectives.includes(decision.objective)) ||
    !available.actions.includes(decision.action) ||
    !GOALS_FOR_ACTION[decision.action]?.includes(decision.goal) ||
    !Number.isSafeInteger(decision.control) ||
    (decision.action === 'click'
      ? !available.controls.some(({ id }) => id === decision.control)
      : decision.control !== 0)
  )
    throw new Error('Invalid planner decision');
  return decision;
}

const RESPONSE_LIMIT = 64 * 1024;
const PLANNER_TIMEOUT = 45_000;

/** The `/v1/responses` body sent through the OMP gateway. */
export interface PlannerRequest {
  model: string;
  store: boolean;
  max_output_tokens: number;
  reasoning: { effort: string };
  instructions: string;
  input: string;
  text: { format: { type: string; name: string; strict: boolean; schema: object } };
}

/** The parts of the gateway's `/v1/responses` reply that are checked before a decision is read. */
export interface PlannerResponse {
  status?: string;
  model?: string;
  output?: { type: string; content?: { type: string; text: string }[] }[];
}

export interface PlannerRequestOptions {
  signal: AbortSignal;
  executable?: string;
}

export type PlannerRequester = (body: PlannerRequest, options: PlannerRequestOptions) => Promise<PlannerResponse>;

export interface PlannerOptions {
  model: string | undefined;
  signal?: AbortSignal;
  executable?: string;
  request?: PlannerRequester;
}

function ompResponse(body: PlannerRequest, { signal, executable = 'omp' }: PlannerRequestOptions) {
  return new Promise<PlannerResponse>((resolve, reject) => {
    // OMP owns the saved login. Never pass API keys, Stage credentials, or process stdout through.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(PATH|PATHEXT|HOME|USERPROFILE|USER|LOGNAME|SYSTEMROOT|WINDIR|TMP|TEMP|TMPDIR|LANG|LC_.*|XDG_.*|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS)$/i.test(
          key,
        ),
      ),
    );
    const child = spawn(executable, ['auth-gateway', 'stdio'], {
      signal,
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      killSignal: 'SIGKILL',
    });
    let size = 0;
    let oversized = false;
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > RESPONSE_LIMIT) {
        oversized = true;
        child.kill('SIGKILL');
      } else chunks.push(chunk);
    });
    child.stdin.on('error', reject);
    child.once('error', reject);
    child.once('close', (code) => {
      try {
        if (oversized) throw new Error('Planner response exceeded its bound');
        if (code !== 0) throw new Error('OMP planner process failed');
        const [ready, reply, extra] = Buffer.concat(chunks).toString('utf8').trim().split('\n');
        if (extra !== undefined || JSON.parse(ready).ready !== true) throw new Error('Invalid OMP gateway framing');
        const response = JSON.parse(reply) as { id?: number; status?: number; body?: PlannerResponse };
        if (response.id !== 1 || response.status !== 200 || !response.body)
          throw new Error('OMP planner request failed');
        resolve(response.body);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(`${JSON.stringify({ id: 1, method: 'POST', path: '/v1/responses', body })}\n`);
  });
}

export function createPlanner({ model, signal, executable, request = ompResponse }: PlannerOptions) {
  if (!model || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/.test(model))
    throw new Error('WEB_EXPLORE_MODEL must be an explicit provider/model from the OMP login');
  return async (view: PlannerView): Promise<PlannerDecision> => {
    const deadline = AbortSignal.timeout(PLANNER_TIMEOUT);
    const reply = await request(
      {
        model,
        store: false,
        max_output_tokens: 2048,
        reasoning: { effort: 'low' },
        instructions:
          'You are testing a campus web app as an ordinary visitor, hunting for bugs nobody has found yet. Use only available action enums and control IDs. ' +
          'Use roles, intent and state to infer what visible controls offer. `tried` counts how often a control was already pressed in this and earlier runs; ' +
          'Choose your own user task from visible controls, not a tour of unrelated pages. Start with an untried branch; visitedViews includes previous runs. ' +
          'Choose objective follow-detail to follow one item to useful information, compare-options to try alternatives and inspect their effects, or check-return to leave and return to the original state. ' +
          'With an active journey choose continue until you have examined the result or exhausted reasonable alternatives. Use recent outcomes, surfaces, dialog and changed control states to decide. ' +
          'On recovery change one thing, scroll, dismiss, or go back; do not repeat a stalled action. Never bypass a policy block. When done or stuck, start a different objective on another branch. ' +
          'Never probe security, modify records, submit forms, or type credentials. The optional confirm-auth action only lets the harness verify an already approved test account. ' +
          'Use stop only when nothing untried remains. Reply with exactly {"action":"...","control":0,"objective":"..."}. ' +
          'For click use the visible control’s numeric id; for every other action control is 0. No prose or extra keys.',
        input: JSON.stringify(view),
        text: {
          format: {
            type: 'json_schema',
            name: 'web_qa_decision',
            strict: true,
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['action', 'control', 'objective'],
              properties: {
                action: { type: 'string', enum: ACTIONS },
                control: { type: 'integer' },
                objective: { type: 'string', enum: view.journey ? [...objectives, 'continue'] : objectives },
              },
            },
          },
        },
      },
      { executable, signal: signal ? AbortSignal.any([signal, deadline]) : deadline },
    );
    const messages = reply.output?.filter(({ type }) => type === 'message') ?? [];
    if (
      reply.status !== 'completed' ||
      reply.model !== model ||
      messages.length !== 1 ||
      messages[0].content?.length !== 1 ||
      messages[0].content[0].type !== 'output_text'
    )
      throw new Error('Planner did not supply a decision');
    try {
      const choice = JSON.parse(messages[0].content[0].text) as Omit<PlannerDecision, 'goal'> | null;
      if (!choice || typeof choice !== 'object' || Object.keys(choice).sort().join(',') !== 'action,control,objective')
        throw new Error('Invalid OMP planner decision shape');
      const { action, control } = choice;
      const expectation = action === 'click' && view.controls.find(({ id }) => id === control)?.expectation;
      const inspected: readonly (string | false | undefined)[] = ['expand', 'collapse', 'dialog'];
      const goal =
        expectation === 'select'
          ? 'compare-options'
          : inspected.includes(expectation)
            ? 'inspect'
            : GOALS_FOR_ACTION[action]?.[0];
      return validateDecision({ ...choice, goal }, view);
    } catch {
      throw Object.assign(new Error('OMP decision rejected'), { code: 'INVALID_OMP_DECISION' });
    }
  };
}
