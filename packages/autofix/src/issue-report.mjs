import { renderTrace } from './issue-trace.mjs';

const headings = new Set([
  '## Cloudflare Workers Issues · koin-web',
  '## Cloudflare Workers Issues · koin-api',
  '## Sentry · koin-united-prod',
  '## Sentry · koin-united-preview',
]);

/** A Worker draft is already a public projection; do not infer browser impact or diagnose from its profile. */
export function renderIssue(draft) {
  if (
    typeof draft?.title !== 'string' ||
    !draft.title.trim() ||
    draft.title.length > 200 ||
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
  const cloudflare = found[0].startsWith('## Cloudflare');
  if (!cloudflare && draft.trace != null) throw new Error('Sentry cannot carry a Cloudflare trace');
  if (draft.trace != null && found[0] !== `## Cloudflare Workers Issues · ${draft.trace.worker}`)
    throw new Error('Trace Worker does not match the issue');
  const body = draft.trace == null ? draft.body : `${draft.body.trimEnd()}\n\n${renderTrace(draft.trace)}`;
  return {
    title: draft.title,
    body: `${body}\n\n공개 가능한 오류 분류와 위치가 같은 알림은 이 이슈에 함께 기록합니다. 같은 원인으로 확정한 것은 아닙니다.`,
  };
}
