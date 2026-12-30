#!/usr/bin/env bun
import { openBrowserSession } from './web-explore-browser.ts';
import type { BrowserSession, ErrorReport, PageState } from './web-explore-browser.ts';
import type { CdpClient } from './web-scenario.ts';
import { DEPLOYED_STAGE } from './web-explore-policy.ts';

export interface ReplayEvidence {
  path: string | null;
  method: string | null;
  status: number | null;
  message: string;
  frames: string[];
  at: number | null;
}

export interface ReplayObservation {
  path: string | null;
  documentStatus: number | null;
  apiStatuses: number[];
  messages: string[];
  renderedError: boolean;
  notFound: boolean;
  blocked: boolean;
}

export interface ReplayResult {
  status: 'reproduced' | 'not-reproduced' | 'inconclusive';
  summary: string;
}

// This is deliberately a small catalog of anonymous *browser views*, not a URL sanitizer.
// An issue supplies exactly one path; numeric IDs are only accepted in public read-only view slots.
export function safeReplayPath(path: unknown, method: unknown): path is string {
  if (method !== null && method !== 'GET') return false;
  if (typeof path !== 'string' || path.length > 80 || !/^\/[a-z0-9/-]*$/.test(path)) return false;
  if (
    ['/', '/store', '/room', '/articles', '/timetable', '/auth', '/cafeteria', '/bus/route', '/bus/shuttle'].includes(
      path,
    )
  )
    return true;
  return /^\/(?:store\/[1-9]\d{0,8}(?:\/(?:info|reviews|events))?|articles\/[1-9]\d{0,8}|room\/[1-9]\d{0,8}|clubs\/[1-9]\d{0,8})$/.test(
    path,
  );
}

function parseEvidence(input: unknown): ReplayEvidence | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const item = input as Partial<ReplayEvidence>;
  if (
    !safeReplayPath(item.path, item.method) ||
    (item.status !== null && (!Number.isInteger(item.status) || item.status! < 100 || item.status! > 599)) ||
    typeof item.message !== 'string' ||
    item.message.length > 1000 ||
    !Array.isArray(item.frames) ||
    item.frames.length > 64 ||
    !item.frames.every((frame) => typeof frame === 'string') ||
    (item.at !== null && (!Number.isSafeInteger(item.at) || item.at! < 0))
  )
    return null;
  return item as ReplayEvidence;
}

// Only exact, same-origin public-resource responses associated with the selected view count.
// Other failing assets, list requests, background calls and unrelated 404s are not evidence.
export function relevantResponsePath(entry: string, response: string): boolean {
  if (response === entry) return true;
  const store = /^\/store\/([1-9]\d{0,8})(?:\/(info|reviews|events))?$/.exec(entry);
  if (store) {
    const [, id, subview] = store;
    return (
      response === `/api/shops/${id}` ||
      (subview === 'reviews' && response === `/api/shops/${id}/reviews`) ||
      (subview === 'events' && response === `/api/shops/${id}/events`)
    );
  }
  const article = /^\/articles\/([1-9]\d{0,8})$/.exec(entry);
  if (article) return response === `/api/v2/articles/${article[1]}`;
  const room = /^\/room\/([1-9]\d{0,8})$/.exec(entry);
  if (room) return response === `/api/lands/${room[1]}`;
  return (
    ({ '/store': '/api/shops', '/articles': '/api/articles', '/room': '/api/lands' } as Record<string, string>)[
      entry
    ] === response
  );
}

function sameOriginPath(url: string): string | null {
  const parsed = URL.parse(url);
  return parsed?.origin === DEPLOYED_STAGE && !parsed.username && !parsed.password ? parsed.pathname : null;
}

function comparableMessage(message: string): string {
  return message
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/https?:\/\/[^\s<>"'`]+/gi, '[주소]')
    .replace(/^(?:Error|AxiosError|TypeError|SyntaxError|RangeError|ReferenceError): /, '');
}

export function classifyReplay(evidence: ReplayEvidence, observation: ReplayObservation): ReplayResult {
  const path = evidence.path!; // The caller first checks safeReplayPath.
  const statuses = [observation.documentStatus, ...observation.apiStatuses].filter((s): s is number => s !== null);
  const documentStatus = observation.documentStatus ?? '미확인';
  const apiStatus = observation.apiStatuses.length ? observation.apiStatuses.join(', ') : '미확인';
  const expectedMessage = comparableMessage(evidence.message);
  const messageMatched =
    expectedMessage.length > 0 &&
    observation.messages.some((message) => comparableMessage(message) === expectedMessage);
  const statusMatched = evidence.status !== null && statuses.includes(evidence.status);
  const boundary = observation.renderedError || observation.notFound;
  const statusMatch =
    evidence.status === null ? '원본 상태 미상' : `원본 ${evidence.status} ${statusMatched ? '일치' : '불일치/미확인'}`;
  const details = `문서 HTTP ${documentStatus}; 관련 API HTTP ${apiStatus} (${statusMatch}); 원문 오류 ${messageMatched ? '일치' : '불일치/미확인'}; 오류 화면 ${boundary ? '확인' : '미확인'}`;
  if (observation.blocked || observation.path !== path) {
    const diversion = observation.blocked
      ? '읽기 외 요청/이동 차단'
      : observation.path === '/auth'
        ? '로그인 화면으로 이동'
        : observation.path
          ? '다른 경로로 이동'
          : '문서 경로 미확인';
    return { status: 'inconclusive', summary: `Stage ${path}: ${diversion}; 확인 불가 (${details}).` };
  }
  if (messageMatched && (statusMatched || evidence.status === null))
    return { status: 'reproduced', summary: `Stage ${path}: ${details}; 원래 오류 재현.` };
  if (statusMatched || messageMatched || boundary)
    return { status: 'inconclusive', summary: `Stage ${path}: ${details}; 상태 또는 원문 오류를 함께 확인하지 못함.` };
  return { status: 'not-reproduced', summary: `Stage ${path}: ${details}; 원래 오류 미재현.` };
}

function listen(cdp: CdpClient, entry: string, observation: ReplayObservation): void {
  const requests = new Map<string, { method: string; path: string | null }>();
  cdp.on<{ requestId: string; request: { method: string; url: string } }>(
    'Network.requestWillBeSent',
    ({ requestId, request }) => {
      requests.set(requestId, { method: request.method, path: sameOriginPath(request.url) });
      if (requests.size > 500) requests.clear();
    },
  );
  cdp.on<{ requestId: string; type: string; response: { status: number; url: string } }>(
    'Network.responseReceived',
    ({ requestId, type, response }) => {
      const request = requests.get(requestId);
      requests.delete(requestId);
      const route = sameOriginPath(response.url);
      if (request?.method !== 'GET' || request.path !== route || !route) return;
      if (type === 'Document') {
        observation.path = route;
        if (route === entry) observation.documentStatus = response.status;
      } else if (route !== entry && relevantResponsePath(entry, route)) {
        if (!observation.apiStatuses.includes(response.status) && observation.apiStatuses.length < 4)
          observation.apiStatuses.push(response.status);
      }
    },
  );
}

export async function replayStage(evidence: ReplayEvidence): Promise<ReplayResult> {
  if (!safeReplayPath(evidence.path, evidence.method))
    return { status: 'inconclusive', summary: 'Stage: 허용된 익명 공개 조회 경로가 아니어서 확인하지 않음.' };
  const path = evidence.path;
  const observation: ReplayObservation = {
    path: null,
    documentStatus: null,
    apiStatuses: [],
    messages: [],
    renderedError: false,
    notFound: false,
    blocked: false,
  };
  const timeout = AbortSignal.timeout(35_000);
  let session: BrowserSession | undefined;
  try {
    session = await openBrowserSession({
      origin: DEPLOYED_STAGE,
      entryPath: path,
      viewport: 'mobile',
      requireHydration: false,
      binary: process.env.CHROME_BIN,
      signal: timeout,
      prepare: ({ cdp }) => listen(cdp, path, observation),
    });
    const state: PageState | null = await session.observe().catch(() => null);
    if (state) {
      observation.path = sameOriginPath(state.href) ?? observation.path;
      observation.renderedError = state.renderedError;
      observation.notFound = state.notFound;
    }
    const counters = session.counters();
    const requests = session.requestLog();
    // Isolated Chrome also counts background worker targets it blocks. They are
    // not top-frame redirects; use the final path and recorded navigation events.
    observation.blocked =
      counters.mutation > 0 || requests.some(({ request }) => /^(?:navigation |window-open )/.test(request));
    observation.messages = session
      .errorReports()
      .map((report: ErrorReport) => report.message)
      .filter((m): m is string => typeof m === 'string');
    const result = classifyReplay(evidence, observation);
    if (path.startsWith('/room') && requests.some(({ request }) => request.includes('external:oapi.map.naver.com')))
      return {
        status: 'inconclusive',
        summary: `Stage ${path}: 문서 HTTP ${observation.documentStatus ?? '미확인'}. 격리 브라우저가 네이버 지도 SDK를 차단해 지도 초기화·해제 동작은 확인할 수 없습니다.`,
      };
    if (result.status === 'not-reproduced' && /appInterface|webkit\.messageHandlers/.test(evidence.message))
      return {
        status: 'inconclusive',
        summary: `Stage ${path}: 일반 모바일 Chromium에서는 같은 예외가 없었습니다. 앱 웹뷰의 네이티브 브리지가 필요합니다.`,
      };
    if ((!state || !observation.documentStatus) && result.status === 'not-reproduced')
      return { status: 'inconclusive', summary: `Stage ${path}: 화면 안정화 또는 문서 응답을 확인할 수 없습니다.` };
    return result;
  } catch {
    return { status: 'inconclusive', summary: `Stage ${path}: 브라우저 조회가 완료되지 않아 확인 불가.` };
  } finally {
    await session?.close();
  }
}

async function main(): Promise<void> {
  try {
    let size = 0;
    const chunks: Uint8Array[] = [];
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 16_384) throw new Error('Input too large');
      chunks.push(chunk);
    }
    const evidence = parseEvidence(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
    const result = evidence
      ? await replayStage(evidence)
      : { status: 'inconclusive', summary: 'Stage: 입력이 허용된 익명 공개 조회 증거가 아니어서 확인하지 않음.' };
    console.log(JSON.stringify(result));
  } catch {
    console.log(JSON.stringify({ status: 'inconclusive', summary: 'Stage: 입력 또는 실행을 확인할 수 없음.' }));
  }
}

if (import.meta.main) await main();
