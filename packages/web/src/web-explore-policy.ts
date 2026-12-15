import { spawn } from 'node:child_process';

export const DEPLOYED_STAGE = 'https://stage.koreatech.in';
export const LOGIN_PATH = '/api/v2/web/auth/login';
export const REAUTH_PATH = '/api/user/check/password';
export const LOGIN_HEADER = 'x-koin-harness-login';
const READ_METHODS = new Set(['GET', 'HEAD']);

export function requestDisposition({ request, resourceType, frameId }, { origin, mainFrame, permittedPath }) {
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
export const LABELS = {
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
export const ACTIONS = ['click', 'back', 'scroll-down', 'scroll-up', 'confirm-auth', 'stop'];
export const GOALS = ['navigate', 'inspect', 'compare-options', 'return', 'look-for-controls', 'done'];
const GOALS_FOR_ACTION = {
  click: ['navigate', 'inspect', 'compare-options', 'return'],
  'confirm-auth': ['navigate', 'inspect'],
  back: ['return'],
  'scroll-down': ['look-for-controls'],
  'scroll-up': ['look-for-controls'],
  stop: ['done'],
};

export function plannerView(state, available, trace, stepsLeft, visitedViews = []) {
  return {
    view: state.view,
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
    recent: trace
      .slice(-10)
      .map(({ action, goal, intent, from, to, outcome }) => ({ action, goal, intent, from, to, outcome })),
    visitedViews,
    stepsLeft,
  };
}

export function validateDecision(decision, available) {
  if (
    decision === null ||
    typeof decision !== 'object' ||
    Object.keys(decision).sort().join(',') !== 'action,control,goal' ||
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
function ompResponse(body, { signal, executable = 'omp' }) {
  return new Promise((resolve, reject) => {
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
    const chunks = [];
    child.stdout.on('data', (chunk) => {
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
        const response = JSON.parse(reply);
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

export function createPlanner({ model, signal, executable, request = ompResponse }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/.test(model ?? ''))
    throw new Error('WEB_EXPLORE_MODEL must be an explicit provider/model from the OMP login');
  return async (view) => {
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
          '`visitedViews` counts how often each view was already reached. Strongly prefer untried controls and controls likely to reach unvisited views; ' +
          'leave views you have already covered, scroll to reveal more controls, then inspect or compare reversible options. ' +
          'Never probe security, modify records, submit forms, or type credentials. The optional confirm-auth action only lets the harness verify an already approved test account. ' +
          'The stop action is offered only near the end of the step budget; use it only when nothing untried remains. Reply with exactly {"action":"...","control":0}. ' +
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
              required: ['action', 'control'],
              properties: {
                action: { type: 'string', enum: ACTIONS },
                control: { type: 'integer' },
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
      const choice = JSON.parse(messages[0].content[0].text);
      if (!choice || typeof choice !== 'object' || Object.keys(choice).sort().join(',') !== 'action,control')
        throw new Error('Invalid OMP planner decision shape');
      const { action, control } = choice;
      const expectation = action === 'click' && view.controls.find(({ id }) => id === control)?.expectation;
      const goal =
        expectation === 'select'
          ? 'compare-options'
          : ['expand', 'collapse', 'dialog'].includes(expectation)
            ? 'inspect'
            : GOALS_FOR_ACTION[action]?.[0];
      return validateDecision({ action, control, goal }, view);
    } catch {
      throw Object.assign(new Error('OMP decision rejected'), { code: 'INVALID_OMP_DECISION' });
    }
  };
}
