import { spawnSync } from 'node:child_process';

const PROD = 'https://koreatech.in';
const DETAIL = /^\/(store|articles)\/([1-9]\d{0,7})$/;
const outcome = (status, summary) => ({ status, summary });
const unavailable = (summary) => outcome('inconclusive', summary);

/** Only known public, anonymous product URLs. No provider-supplied host, query, headers or request body. */
async function checkDetail(evidence, match, read, notFoundCandidate = false) {
  const [, kind, id] = match;
  const api = kind === 'store' ? `/api/shops/${id}` : `/api/v2/articles/${id}`;
  const get = (path, accept) =>
    read(`${PROD}${path}`, {
      signal: AbortSignal.timeout(12_000),
      redirect: 'manual',
      credentials: 'omit',
      headers: { Accept: accept },
    });
  const page = await get(evidence.path, 'text/html');
  await page.body?.cancel();
  if (
    !page.headers.get('content-type')?.includes('text/html') ||
    page.status === 403 ||
    page.status === 429 ||
    (page.status >= 300 && page.status < 400)
  )
    return unavailable(`운영 문서를 확인하지 못했습니다(HTTP ${page.status}).`);
  const response = await get(api, 'application/json');
  const summary = `운영 GET ${evidence.path} → ${page.status}, GET ${api} → ${response.status}`;
  if (response.status !== evidence.status || page.status !== evidence.status) {
    await response.body?.cancel();
    return page.ok && response.ok
      ? outcome('not-reproduced', `${summary}. 이전 HTTP ${evidence.status} 응답이 나타나지 않았습니다.`)
      : unavailable(`${summary}. 관측된 HTTP ${evidence.status}와 응답이 다릅니다.`);
  }
  if (!response.headers.get('content-type')?.includes('application/json') || !response.body) {
    await response.body?.cancel();
    return unavailable(`${summary}. 상태는 같지만 API 오류 메시지를 확인할 수 없습니다.`);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 32768) {
      await reader.cancel();
      return unavailable(`${summary}. 오류 응답 크기 제한을 넘었습니다.`);
    }
    chunks.push(value);
  }
  const raw = JSON.parse(Buffer.concat(chunks, length).toString('utf8'))?.message;
  const message = evidence.message;
  if (typeof raw !== 'string' || !message) return unavailable(`${summary}. 상태 일치, 메시지 대조 불가.`);
  // Compare locally. Do not republish response data, which may contain a signed static asset URL.
  const sameMessage = raw.length >= 6 && raw === message.split(' · at ', 1)[0].replace(/^(?:Error|KoinError):\s*/, '');
  const articleFailure =
    kind === 'articles' &&
    /URL로 부터 데이터를 불러오던 중 문제가 발생했습니다/.test(raw) &&
    /URL로 부터 데이터를 불러오던 중 문제가 발생했습니다/.test(message);
  if (!sameMessage && !articleFailure)
    return unavailable(`${summary}. 상태는 같지만 동일 오류 메시지는 확인되지 않았습니다.`);
  const missingMessage =
    kind === 'store' ? `존재하지 않는 상점입니다. shopId: ${id}` : `게시글이 존재하지 않습니다. articleId: ${id}`;
  if (notFoundCandidate && page.status === 404 && raw === missingMessage && message === raw)
    return outcome('expected', `${summary}. API 오류 원문 일치. 존재하지 않는 항목의 정상적인 404 응답입니다.`);
  return outcome(
    'reproduced',
    `${summary}. ${sameMessage ? 'API 오류 원문 일치' : 'URL 조회 실패 문구 일치(주소 제외)'}.`,
  );
}

function stageBrowser(evidence) {
  const result = spawnSync('./replay-issue', [], {
    input: JSON.stringify(evidence),
    encoding: 'utf8',
    timeout: 95_000,
    maxBuffer: 64 * 1024,
    env: { HOME: process.env.HOME, PATH: process.env.PATH },
  });
  if (result.error || result.status !== 0) return unavailable('Stage 브라우저에서 검증을 완료하지 못했습니다.');
  const value = JSON.parse(result.stdout);
  if (
    !['reproduced', 'not-reproduced', 'inconclusive'].includes(value?.status) ||
    typeof value.summary !== 'string' ||
    value.summary.length > 750 ||
    /[<>@\r\n]|https?:|\p{Cc}/u.test(value.summary)
  )
    throw new Error('Invalid browser observation');
  return value;
}

export async function reproduce(draft, { read = fetch, browser = stageBrowser } = {}) {
  const evidence = draft.evidence;
  if (!evidence?.path) {
    // An expired occurrence sometimes leaves only a public shop ID. Verify the API,
    // but never present the inferred detail URL as a recorded browser request.
    const id = /^존재하지 않는 상점입니다\. shopId: ([1-9]\d{0,7})(?:$| · at )/.exec(evidence?.message ?? '')?.[1];
    if (id && draft.body.startsWith('## Cloudflare Workers Issues · koin-web')) {
      const path = `/store/${id}`;
      try {
        const checked = await checkDetail({ ...evidence, path, status: 404 }, DETAIL.exec(path), read);
        return unavailable(`원래 요청 경로는 기록에 없습니다. 오류의 공개 상점 번호로 별도 확인: ${checked.summary}`);
      } catch {
        return unavailable(`원래 요청 경로가 없으며 상점 ${id}의 별도 조회도 완료하지 못했습니다.`);
      }
    }
    return unavailable('요청 경로가 기록되지 않아 같은 화면을 다시 열 수 없습니다.');
  }
  if (evidence.method && evidence.method !== 'GET')
    return unavailable(`${evidence.method} 요청은 재전송하지 않았습니다. 쓰기 요청은 별도 격리 재현이 필요합니다.`);
  if (draft.body.startsWith('## Cloudflare Workers Issues · koin-api'))
    return unavailable('웹 화면이 아닌 API Worker 오류입니다. API 입력을 별도로 확인해야 합니다.');
  const detail = DETAIL.exec(evidence.path);
  try {
    if (
      detail &&
      evidence.method === 'GET' &&
      draft.body.startsWith('## Cloudflare Workers Issues · koin-web') &&
      Number.isInteger(evidence.status) &&
      evidence.status >= 400 &&
      evidence.status < 600
    )
      return await checkDetail(evidence, detail, read, draft.notFoundCandidate === true);
    return await browser(evidence);
  } catch {
    return unavailable('재현 요청을 끝내지 못했습니다. 확인되지 않은 결과를 정상 응답으로 처리하지 않습니다.');
  }
}
