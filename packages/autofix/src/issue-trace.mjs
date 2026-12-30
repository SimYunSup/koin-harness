const labels = {
  cache_match: '캐시 조회',
  cache_put: '캐시 저장',
  fetch: '외부 요청 시작',
  log: '로그 기록',
  span: '실행 구간 시작',
};
const publicRoute =
  /^(?:(?:GET|POST|HEAD|PUT|PATCH|DELETE) (?:\/(?:api\/image|api\/graduation\/agree|auth|graduation|timetable|store|room|cafeteria)?|환경 파일 탐색 경로|(?:API|웹) 경로 \(비공개\))|기타 요청)$/;

/** Render only the bounded, public event projection. Never include a log message or raw route. */
export function renderTrace(trace) {
  const { worker, route, version, at, status, events, omitted, failure } = trace ?? {};
  if (
    !['koin-web', 'koin-api'].includes(worker) ||
    typeof route !== 'string' ||
    !publicRoute.test(route) ||
    (version !== null && (typeof version !== 'string' || !/^[a-f0-9]{8}$/.test(version))) ||
    !Number.isSafeInteger(at) ||
    at <= 0 ||
    at > 8640000000000000 - 32400000 ||
    (status !== null && (!Number.isInteger(status) || status < 100 || status > 599)) ||
    !Number.isSafeInteger(omitted) ||
    omitted < 0 ||
    !['connection', 'promise', 'unknown'].includes(failure) ||
    !Array.isArray(events) ||
    events.length > 16 ||
    (omitted && events.length !== 16) ||
    events.some(
      (event, index) =>
        !Object.hasOwn(labels, event?.kind) ||
        !Number.isSafeInteger(event.at) ||
        event.at <= 0 ||
        event.at > at ||
        (index > 0 && event.at < events[index - 1].at),
    )
  )
    throw new Error('Invalid public trace');

  const time = (value) => new Date(value).toISOString();
  const lines = [
    '### Cloudflare Worker 실행 기록',
    '',
    `- Worker: ${worker}`,
    `- 분류된 경로: ${route}`,
    `- 발생 시각: ${time(at)}`,
    `- HTTP 상태: ${status === null ? '기록 없음' : status}`,
    ...(version ? [`- 버전 접두어: ${version}`] : []),
    ...events.map((event) => `- ${time(event.at)} · ${labels[event.kind]}`),
    ...(omitted ? [`- 중간 이벤트 ${omitted}개 생략`] : []),
    '',
    '이 기록은 관측된 이벤트의 분류와 시각만 보여줍니다. 개별 작업의 실행 시간이나 원인은 확정하지 않습니다.',
  ];
  return lines.join('\n');
}
