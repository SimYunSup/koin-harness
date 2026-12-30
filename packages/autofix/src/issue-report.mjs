import { createHash } from 'node:crypto';
import { renderTrace } from './issue-trace.mjs';

const headings = new Set([
  '## Cloudflare Workers Issues · koin-web',
  '## Cloudflare Workers Issues · koin-api',
  '## Sentry · koin-united-prod',
  '## Sentry · koin-united-preview',
]);
const labels = {
  reproduced: '재현됨',
  'not-reproduced': '재현 안 됨',
  inconclusive: '확인 불가',
  expected: '정상 동작',
};
const hash = (text) => createHash('sha256').update(text).digest('hex');
const cell = (value) =>
  String(value)
    .replaceAll('|', '\\|')
    .replace(/[\r\n`]/g, ' ');
const kst = (at) => new Date(at + 9 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
const pathOf = (e) => (e.path ? `${e.method ? `${e.method} ` : ''}${e.path}` : '경로 미기록');

/** An exact symptom, not just "TypeError" or a response code. Never include provider account IDs. */
export function issueSignature(draft) {
  const e = draft.evidence;
  if (
    !e ||
    !e.message ||
    (!e.path && !e.frames.length && /^(?:브라우저 (?:오류|\w+Error)|Worker 오류)$/.test(e.message))
  )
    return null;
  return `<!-- koin-provider-symptom:${hash(JSON.stringify([draft.body.split('\n', 1)[0], e.method, e.path, e.status, e.message, e.frames[0]]))} -->`;
}

function validate(draft) {
  if (
    typeof draft?.title !== 'string' ||
    !draft.title.trim() ||
    draft.title.length > 240 ||
    /\p{Cc}/u.test(draft.title) ||
    typeof draft.body !== 'string' ||
    !draft.body.trim() ||
    draft.body.length > 50_000 ||
    /(?![\t\n\r])\p{Cc}/u.test(draft.body)
  )
    throw new Error('Invalid public issue draft');
  if (/@|https?:|[<>]/i.test(draft.title + draft.body))
    throw new Error('Unexpected link, mention or markup in public issue');
  const lines = draft.body.split('\n');
  const found = lines.filter((line) => line.startsWith('## '));
  if (found.length !== 1 || !headings.has(found[0]) || lines[0] !== found[0])
    throw new Error('Missing canonical issue heading');
  if (draft.trace != null && found[0] !== `## Cloudflare Workers Issues · ${draft.trace.worker}`)
    throw new Error('Trace Worker does not match the issue');
  const e = draft.evidence;
  if (
    e &&
    (typeof e.message !== 'string' ||
      e.message.length > 1000 ||
      !Array.isArray(e.frames) ||
      e.frames.length > 12 ||
      e.frames.some((s) => !/^apps\/(?:web|api)\/src\/[A-Za-z0-9_.$()/-]{1,180}:\d+(?::\d+)?$/.test(s)) ||
      /[<>@`\r\n]|https?:/i.test(e.message) ||
      (e.path !== null && !/^\/[A-Za-z0-9_:/.-]{0,200}$/.test(e.path)) ||
      (e.method !== null && !['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'].includes(e.method)) ||
      (e.status !== null && (!Number.isInteger(e.status) || e.status < 100 || e.status > 599)))
  )
    throw new Error('Invalid public evidence');
  return found[0];
}

function replayResult(result) {
  if (
    !Object.hasOwn(labels, result?.status) ||
    typeof result.summary !== 'string' ||
    /[\r\n@<>]|https?:/i.test(result.summary) ||
    result.summary.length > 750
  )
    throw new Error('Invalid replay result');
  return `**${labels[result.status]}** — ${result.summary}`;
}

export function renderIssue(draft, replay) {
  const heading = validate(draft);
  const signature = issueSignature(draft);
  const lines = [heading];
  if (replay) lines.push('', `### 재현 확인 · ${kst(Date.now())} KST`, '', replayResult(replay));
  lines.push('', draft.body.slice(heading.length).trim());
  if (draft.trace) lines.push('', renderTrace(draft.trace));
  if (signature) lines.push('', signature);
  return { title: draft.title, body: lines.join('\n') };
}

/** Preserve every distinct route/message when earlier delivery grouped reports too broadly. */
export function renderGroup(entries) {
  if (!entries.length) throw new Error('No confirmed evidence available');
  const first = entries[0].draft;
  const heading = validate(first);
  if (entries.length === 1) return renderIssue(first, entries[0].replay);
  const lines = [heading, '', `### 경로별 재현 결과 · ${kst(Date.now())} KST`, ''];
  const signatures = new Set();
  const paths = new Set();
  const counts = { reproduced: 0, 'not-reproduced': 0, inconclusive: 0, expected: 0 };
  const rows = [];
  const commonFrame = first.evidence.frames[0];
  const singleFrame = commonFrame && entries.every(({ draft }) => draft.evidence.frames[0] === commonFrame);
  for (const { draft, replay } of entries) {
    if (validate(draft) !== heading) throw new Error('Mixed provider scopes');
    const e = draft.evidence;
    paths.add(e.path);
    const label = replayResult(replay);
    counts[replay.status]++;
    const signature = issueSignature(draft);
    if (signature) signatures.add(signature);
    const location = !singleFrame && e.frames[0] ? `<br>\`${cell(e.frames[0])}\`` : '';
    rows.push(
      `| \`${cell(pathOf(e))}\` | ${e.status ?? '—'} | \`${cell(e.message)}\`${location} | ${cell(label)} | ${e.at ? kst(e.at) : '—'} |`,
    );
  }
  lines.push(
    `접수 ${entries.length}건 · 재현 ${counts.reproduced}건 · 미재현 ${counts['not-reproduced']}건 · 확인 불가 ${counts.inconclusive}건` +
      (counts.expected ? ` · 정상 동작 ${counts.expected}건` : ''),
    '',
  );
  if (singleFrame) lines.push(`공통 소스 위치: \`${commonFrame}\``, '');
  lines.push(
    '| 요청 경로 | HTTP | 원본 오류 메시지 · 소스 | 재현 확인 | 관측 시각(KST) |',
    '|---|---:|---|---|---|',
    ...rows,
  );
  if (signatures.size) lines.push('', ...signatures);
  const body = lines.join('\n');
  if (body.length > 64000) throw new Error('Report exceeds GitHub limit');
  const shopGroup = entries.every(
    ({ draft }) =>
      /^\/store\/[1-9]\d*$/.test(draft.evidence.path) &&
      draft.evidence.status === 404 &&
      draft.evidence.message.includes('존재하지 않는 상점'),
  );
  const lead = entries.find(({ replay }) => replay.status !== 'expected')?.draft ?? first;
  const title = shopGroup
    ? `[koin-web] GET /store/:id · HTTP 404 · 존재하지 않는 상점입니다 (${paths.size}개 경로)`
    : `${lead.title.slice(0, 130)} 외 ${entries.length - 1}건`;
  return { title, body };
}

export function managedBody(report, marker) {
  const content = `${report.body.trimEnd()}\n\n${marker}`;
  return `${content}\n<!-- koin-provider-content:${hash(report.title + '\n' + content)} -->`;
}

export function managedIssue(issue, marker) {
  if (!issue.body?.split(/\r?\n/).includes(marker)) return false;
  const bound = /\n<!-- koin-provider-content:([0-9a-f]{64}) -->$/.exec(issue.body);
  if (bound) return bound[1] === hash(issue.title + '\n' + issue.body.slice(0, bound.index));
  // Pre-digest bot publications: an edit could be a human note, so never replace it.
  return Boolean(issue.created_at && issue.created_at === issue.updated_at && issue.body.endsWith(marker));
}
