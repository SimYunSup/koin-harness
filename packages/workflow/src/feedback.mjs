#!/usr/bin/env node
// 계약: 리뷰·자동화 실행·버그 이슈의 결과를 피드백 원장으로 모으고, 반복되는 군집과 리뷰어 변경의 회귀를 판정한다.
// - collect: GitHub에서 읽기만 한다. 리뷰어 지적과 그에 대한 사람의 첫 답글, 자동화 실패 댓글의 분류 코드,
//   bug 라벨·하니스 발행 이슈와 이를 닫은 PR을 원장(JSON)으로 쓴다. 원장은 저장소 밖에 둔다.
// - clusters: 원장에서 같은 서명이 서로 다른 PR·이슈 --min개 이상에서 반복된 군집만 고른다.
// - gate: 같은 PR들에 대해 바꾼 리뷰어가 낸 지적(후보)을 원장의 사람 판정과 대조한다.
//   기각된 지적(기획 결정·중복)이 다시 나오거나, 수용된 지적의 유지율이 --min-retention 미만이면 실패한다.
// 한계: 답글 분류는 고정 규칙이며 --labels 파일의 사람 판정이 우선한다. 리뷰어를 실행하지 않는다.
// 후보 지적은 리뷰어를 각 PR의 같은 head에서 다시 실행해 얻은 결과를 사용자가 넣는다.
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const GH = process.platform === 'win32' ? 'gh.exe' : 'gh';
const usage = `Usage:
  feedback.mjs collect --repo OWNER/REPO --reviewer LOGIN [--reviewer LOGIN] [--automation LOGIN] [--labels FILE] --out FILE
  feedback.mjs clusters LEDGER [--min 3] [--markdown]
  feedback.mjs gate LEDGER CANDIDATE [--min-retention 1]`;

export const REPLY_CLASSES = ['accepted', 'product-decision', 'duplicate', 'deferred', 'unclear'];
/** 사람이 기각한 지적. 같은 PR을 다시 리뷰할 때 나오면 안 된다. */
export const REJECTED = new Set(['product-decision', 'duplicate']);
const BODY_LIMIT = 400;
const FAILURE_MARKER = /^<!-- autofix-failure:v1:(\d+):([0-9a-f]{40}):([a-z-]+) -->/;
const LEGACY_FAILURE = /^(?:자동 리뷰 실행 또는 독립 검증에 실패|독립 검증 또는 실행에 실패)/;
const HARNESS_ISSUE = /^<!-- koin-harness:v1:stage:/;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

const clip = (text) => (text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text);

/** 사람 답글을 고정 규칙으로 분류한다. 순서가 판정이다: 중복 → 수정함 → 기획·디자인 결정 → 미룸. */
export function classifyReply(body) {
  if (/중복/.test(body)) return 'duplicate';
  if (/(?:수정|반영|복원|분리|변경|추가|제거|적용|고치|고쳤|교체)(?:했|하였|함|해 ?두었|했습니다)/.test(body))
    return 'accepted';
  if (/피그마|figma|시안|명세|기획|합의|결정|정책|MVP/i.test(body)) return 'product-decision';
  if (/후속|추후|별도 (?:작업|이슈|PR)|다른 이슈|타 이슈/.test(body)) return 'deferred';
  return 'unclear';
}

export function severityOf(body) {
  return /^\*\*\[(P[0-9])\]\*\*/.exec(body)?.[1] ?? null;
}

const pullOf = (url) => Number(/\/pulls?\/(\d+)/.exec(url ?? '')?.[1]) || null;

/**
 * 리뷰 댓글 목록에서 리뷰어 지적과 사람의 첫 답글을 짝짓는다.
 * 리뷰어 자신의 후속 답글이나 다른 봇의 답글은 판정으로 쓰지 않는다. labels가 있으면 규칙 분류보다 우선한다.
 */
export function reviewFindings(comments, reviewers, labels = {}) {
  const reviewerSet = new Set(reviewers);
  const replies = new Map();
  for (const comment of [...comments].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const parent = comment.in_reply_to_id;
    if (!parent || reviewerSet.has(comment.user?.login) || comment.user?.type === 'Bot') continue;
    if (!replies.has(parent)) replies.set(parent, comment);
  }
  return comments
    .filter((comment) => reviewerSet.has(comment.user?.login) && !comment.in_reply_to_id)
    .map((comment) => {
      const reply = replies.get(comment.id);
      const label = labels[String(comment.id)];
      requireValue(label === undefined || REPLY_CLASSES.includes(label), `Unknown label for ${comment.id}: ${label}`);
      return {
        id: comment.id,
        pull: pullOf(comment.pull_request_url),
        path: comment.path,
        line: comment.line ?? comment.original_line ?? null,
        severity: severityOf(comment.body),
        body: clip(comment.body),
        url: comment.html_url,
        reply: reply
          ? {
              author: reply.user.login,
              class: label ?? classifyReply(reply.body),
              labeled: label !== undefined,
              body: clip(reply.body),
            }
          : label
            ? { author: null, class: label, labeled: true, body: null }
            : null,
      };
    })
    .sort((a, b) => a.id - b.id);
}

/**
 * 자동화가 남긴 PR 실패 댓글. 분류 표식이 없는 이전 형식은 `unclassified`로 센다.
 * 표식은 누구나 댓글에 쓸 수 있으므로 봇 계정이나 --automation으로 지정한 계정의 댓글만 읽는다.
 */
export function runFailures(comments, automation = []) {
  const trusted = new Set(automation);
  const failures = [];
  for (const comment of comments) {
    if (comment.user?.type !== 'Bot' && !trusted.has(comment.user?.login)) continue;
    const marker = FAILURE_MARKER.exec(comment.body);
    if (!marker && !LEGACY_FAILURE.test(comment.body)) continue;
    const thread = /\/(pull|issues)\/(\d+)/.exec(comment.html_url ?? '');
    if (!thread) continue;
    const subject = Number(thread[2]);
    // 표식의 PR 번호가 댓글이 달린 PR과 다르면 다른 스레드에서 옮겨 온 표식이므로 세지 않는다.
    if (marker && (thread[1] !== 'pull' || Number(marker[1]) !== subject)) continue;
    failures.push({
      subject,
      kind: thread[1] === 'pull' ? 'pull' : 'issue',
      headSha: marker?.[2] ?? null,
      code: marker?.[3] ?? 'unclassified',
      at: comment.created_at,
      url: comment.html_url,
    });
  }
  return failures.sort((a, b) => a.at.localeCompare(b.at));
}

const ISSUE_TAG = /^\[([^\]]+)\]/;

/** bug 라벨이거나 화면 순회 발행 표식이 있는 이슈와, 본문·제목에서 그 이슈를 가리키며 병합된 PR. */
export function bugIssues(issues, pulls) {
  const fixes = new Map();
  for (const pull of pulls) {
    if (!pull.merged_at) continue;
    const text = `${pull.title}\n${pull.body ?? ''}`;
    const numbers = new Set(
      [...text.matchAll(/(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)|\(#(\d+)\)/gi)].map((m) =>
        Number(m[1] ?? m[2]),
      ),
    );
    for (const number of numbers) fixes.set(number, [...(fixes.get(number) ?? []), pull.number]);
  }
  return issues
    .filter((issue) => !issue.pull_request)
    .filter((issue) => issue.labels?.some((label) => label.name === 'bug') || HARNESS_ISSUE.test(issue.body ?? ''))
    .map((issue) => ({
      number: issue.number,
      title: issue.title,
      url: issue.html_url,
      source: HARNESS_ISSUE.test(issue.body ?? '') ? 'harness' : 'human',
      area: ISSUE_TAG.exec(issue.title)?.[1] ?? null,
      createdAt: issue.created_at,
      fixedBy: (fixes.get(issue.number) ?? []).filter((number) => number !== issue.number).sort((a, b) => a - b),
    }))
    .sort((a, b) => a.number - b.number);
}

export function buildLedger({
  repo,
  reviewers,
  automation,
  collectedAt,
  reviewComments,
  issueComments,
  issues,
  pulls,
  labels,
}) {
  return {
    version: 1,
    repo,
    collectedAt,
    reviewers,
    reviewFindings: reviewFindings(reviewComments, reviewers, labels),
    runFailures: runFailures(issueComments, automation),
    bugIssues: bugIssues(issues, pulls),
  };
}

function validateLedger(ledger) {
  requireValue(ledger?.version === 1, 'Ledger version must be 1');
  for (const key of ['reviewFindings', 'runFailures', 'bugIssues'])
    requireValue(Array.isArray(ledger[key]), `Ledger ${key} must be an array`);
  return ledger;
}

/**
 * 서명별로 서로 다른 PR·이슈 수를 센다. 같은 PR에서 여러 번 나온 것은 한 번이다.
 * - review:<답글 분류>: 기각·미룸·불명확 답글. 수용은 군집이 아니라 수용률로만 보고한다.
 * - run-failure:<분류 코드>
 * - missed-defect:<영역>: 사람이 올린 버그 이슈(하니스가 먼저 찾지 못한 결함)
 */
export function clusters(ledger, min = 3) {
  validateLedger(ledger);
  requireValue(Number.isInteger(min) && min >= 1, '--min must be a positive integer');
  const groups = new Map();
  const add = (signature, subject, evidence) => {
    const group = groups.get(signature) ?? { signature, subjects: new Set(), evidence: [] };
    group.subjects.add(subject);
    group.evidence.push(evidence);
    groups.set(signature, group);
  };
  for (const finding of ledger.reviewFindings) {
    if (!finding.reply || finding.reply.class === 'accepted') continue;
    add(`review:${finding.reply.class}`, `pull/${finding.pull}`, finding.url);
  }
  for (const failure of ledger.runFailures)
    add(`run-failure:${failure.code}`, `${failure.kind}/${failure.subject}`, failure.url);
  for (const issue of ledger.bugIssues) {
    if (issue.source === 'human') add(`missed-defect:${issue.area ?? 'untagged'}`, `issue/${issue.number}`, issue.url);
  }
  const answered = ledger.reviewFindings.filter((finding) => finding.reply);
  const accepted = answered.filter((finding) => finding.reply.class === 'accepted').length;
  return {
    min,
    review: {
      findings: ledger.reviewFindings.length,
      answered: answered.length,
      accepted,
      acceptanceRate: answered.length ? accepted / answered.length : null,
    },
    clusters: [...groups.values()]
      .filter((group) => group.subjects.size >= min)
      .map((group) => ({
        signature: group.signature,
        subjects: [...group.subjects].sort(),
        occurrences: group.evidence.length,
        evidence: group.evidence.slice(0, 10),
      }))
      .sort((a, b) => b.subjects.length - a.subjects.length || a.signature.localeCompare(b.signature)),
  };
}

export function clustersMarkdown(report) {
  const rate = report.review.acceptanceRate === null ? '없음' : `${Math.round(report.review.acceptanceRate * 100)}%`;
  const lines = [
    `리뷰 지적 ${report.review.findings}개 · 답글 ${report.review.answered}개 · 수용 ${report.review.accepted}개 (${rate})`,
    '',
    `| 군집 | 대상 수 (≥${report.min}) | 발생 | 근거 |`,
    '| --- | --- | --- | --- |',
  ];
  for (const cluster of report.clusters)
    lines.push(
      `| \`${cluster.signature}\` | ${cluster.subjects.length} | ${cluster.occurrences} | ${cluster.evidence
        .slice(0, 3)
        .map((url, index) => `[${index + 1}](${url})`)
        .join(' ')} |`,
    );
  if (report.clusters.length === 0) lines.push('| 기준을 넘은 군집 없음 | - | - | - |');
  return `${lines.join('\n')}\n`;
}

/** 한글이 섞인 지적문을 비교하기 위한 문자 2-gram 집합. 공백·문장부호·마크다운 표기는 지운다. */
function bigrams(text) {
  const normalized = text
    .toLowerCase()
    .replace(/^\*\*\[p[0-9]\]\*\*/, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
  const grams = new Set();
  for (let index = 0; index < normalized.length - 1; index++) grams.add(normalized.slice(index, index + 2));
  return grams;
}

export function similarity(a, b) {
  const left = bigrams(a);
  const right = bigrams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/** 같은 PR·파일에서 줄이 5줄 이내이고 문장이 비슷하거나, 줄과 무관하게 문장이 매우 비슷하면 같은 지적이다. */
export function sameFinding(a, b) {
  if (a.pull !== b.pull || a.path !== b.path) return false;
  const score = similarity(a.body, b.body);
  const near = a.line !== null && b.line !== null && Math.abs(a.line - b.line) <= 5;
  return (near && score >= 0.3) || score >= 0.6;
}

function validateCandidate(candidate) {
  const { pulls, findings } = candidate ?? {};
  requireValue(
    Array.isArray(pulls) &&
      pulls.length > 0 &&
      pulls.every((pull) => Number.isSafeInteger(pull) && pull > 0) &&
      new Set(pulls).size === pulls.length,
    'Candidate must list the re-reviewed pull numbers in pulls',
  );
  requireValue(Array.isArray(findings), 'Candidate must have a findings array');
  for (const finding of findings) {
    requireValue(pulls.includes(finding?.pull), 'Candidate finding must belong to a pull listed in pulls');
    requireValue(typeof finding.path === 'string' && finding.path, 'Candidate finding needs a path');
    requireValue(
      finding.line === null || Number.isSafeInteger(finding.line),
      'Candidate line must be an integer or null',
    );
    requireValue(typeof finding.body === 'string' && finding.body, 'Candidate finding needs a body');
  }
  return { pulls: new Set(pulls), findings };
}

/**
 * 후보의 `pulls`에 적힌(다시 리뷰한) PR만 비교한다. 다시 리뷰하지 않은 PR의 판정은 결과에 넣지 않는다.
 * 다시 리뷰했는데 지적이 하나도 없는 PR도 비교하므로, 수용된 지적을 모두 잃은 후보는 통과하지 못한다.
 * 실패 조건: 기각된 지적의 재발, 후보 안의 중복 지적, 수용된 지적의 유지율 < minRetention.
 */
export function gate(ledger, candidate, minRetention = 1) {
  validateLedger(ledger);
  requireValue(minRetention >= 0 && minRetention <= 1, '--min-retention must be between 0 and 1');
  const { pulls, findings } = validateCandidate(candidate);
  const labeled = ledger.reviewFindings.filter((finding) => finding.reply && pulls.has(finding.pull));
  const repeated = [];
  const kept = [];
  const lost = [];
  for (const finding of labeled) {
    const match = findings.find((candidateFinding) => sameFinding(finding, candidateFinding));
    if (REJECTED.has(finding.reply.class) && match) repeated.push({ finding: finding.url, class: finding.reply.class });
    if (finding.reply.class === 'accepted') (match ? kept : lost).push(finding.url);
  }
  const duplicates = [];
  for (const [index, finding] of findings.entries())
    for (const other of findings.slice(index + 1))
      if (sameFinding(finding, other))
        duplicates.push({ pull: finding.pull, path: finding.path, lines: [finding.line, other.line] });
  const acceptedTotal = kept.length + lost.length;
  const retention = acceptedTotal ? kept.length / acceptedTotal : null;
  return {
    pass: repeated.length === 0 && duplicates.length === 0 && (retention === null || retention >= minRetention),
    pulls: [...pulls].sort((a, b) => a - b),
    compared: labeled.length,
    rejectedRepeated: repeated,
    duplicatesWithinRun: duplicates,
    accepted: { kept: kept.length, lost, retention, minRetention },
  };
}

function gh(args, timeout = 120_000) {
  return new Promise((resolve, reject) => {
    execFile(
      GH,
      args,
      { timeout, maxBuffer: 256 * 1024 * 1024, windowsHide: true, env: { ...process.env, GH_PROMPT_DISABLED: '1' } },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${stderr.trim() || error.message}`));
        else resolve(stdout);
      },
    );
  });
}

async function ghList(endpoint) {
  const separator = endpoint.includes('?') ? '&' : '?';
  const lines = await gh(['api', '--paginate', `${endpoint}${separator}per_page=100`, '--jq', '.[]']);
  return lines
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

async function collect(values) {
  const repo = values.repo;
  requireValue(/^[\w.-]+\/[\w.-]+$/.test(repo ?? ''), 'collect needs --repo OWNER/REPO');
  requireValue(values.reviewer?.length > 0, 'collect needs at least one --reviewer');
  requireValue(values.out, 'collect needs --out FILE');
  const labels = values.labels ? JSON.parse(await readFile(values.labels, 'utf8')) : {};
  const [reviewComments, issueComments, issues, pulls] = await Promise.all([
    ghList(`repos/${repo}/pulls/comments`),
    ghList(`repos/${repo}/issues/comments`),
    ghList(`repos/${repo}/issues?state=all`),
    ghList(`repos/${repo}/pulls?state=all`),
  ]);
  const ledger = buildLedger({
    repo,
    reviewers: values.reviewer,
    automation: values.automation ?? [],
    collectedAt: new Date().toISOString(),
    reviewComments,
    issueComments,
    issues,
    pulls,
    labels,
  });
  await writeFile(values.out, `${JSON.stringify(ledger, null, 2)}\n`);
  console.log(
    `findings ${ledger.reviewFindings.length} · failures ${ledger.runFailures.length} · bug issues ${ledger.bugIssues.length} → ${values.out}`,
  );
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      reviewer: { type: 'string', multiple: true },
      automation: { type: 'string', multiple: true },
      labels: { type: 'string' },
      out: { type: 'string' },
      min: { type: 'string', default: '3' },
      markdown: { type: 'boolean', default: false },
      'min-retention': { type: 'string', default: '1' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...files] = positionals;
  if (values.help || !command) {
    console.log(usage);
    return;
  }
  const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
  if (command === 'collect') return collect(values);
  if (command === 'clusters') {
    requireValue(files.length === 1, usage);
    const report = clusters(await readJson(files[0]), Number(values.min));
    process.stdout.write(values.markdown ? clustersMarkdown(report) : `${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  if (command === 'gate') {
    requireValue(files.length === 2, usage);
    const result = gate(await readJson(files[0]), await readJson(files[1]), Number(values['min-retention']));
    console.log(JSON.stringify(result, null, 2));
    if (!result.pass) process.exitCode = 1;
    return;
  }
  throw new Error(usage);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[feedback] ${error.message}`);
    process.exitCode = 2;
  });
}
