import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { renderIssue } from './issue-report.mjs';

const EXECUTOR_ID = 'koin-rocky-umpc';
const ORIGIN = 'https://bcsd-error-automation.bcsdlab.workers.dev';
const UPSTREAM = 'BCSDLab/BCSD_united';
const ACCOUNT = 'whatever-thinking-ai';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ISSUE_URL = /^https:\/\/github\.com\/BCSDLab\/BCSD_united\/issues\/([1-9]\d*)$/;
const PROJECTS = {
  cloudflare: { 'koin-web': 'web', 'koin-api': 'api' },
  sentry: { 'koin-united-prod': 'web', 'koin-united-preview': 'web' },
};
const fail = () => {
  throw new Error('Invalid issue delivery response');
};
const markerFor = (receiptId) => `<!-- koin-provider-issue:${createHash('sha256').update(receiptId).digest('hex')} -->`;
const issueUrl = (url) => {
  const match = typeof url === 'string' && ISSUE_URL.exec(url);
  if (!match || !Number.isSafeInteger(Number(match[1]))) fail();
  return url;
};
const envelope = { version: 1, executorId: EXECUTOR_ID };

function identity(body, profile) {
  if (typeof body !== 'string') return null;
  const lines = body.split(/\r?\n/);
  const headings = lines.filter((line) =>
    /^## (?:Cloudflare Workers Issues · koin-(?:web|api)|Sentry · koin-united-(?:prod|preview))$/.test(line),
  );
  if (headings.length !== 1) return null;
  const [heading] = headings;
  const field = (prefix) => {
    const matches = lines.filter((line) => line.startsWith(prefix));
    return matches.length === 1 ? matches[0].slice(prefix.length) : null;
  };
  const category = field('- 오류 분류: ');
  if (!category) return null;
  if (heading.startsWith('## Cloudflare')) {
    if (!['image', 'graduation'].includes(profile)) return null;
    const sample = field('- 기준 발생: ');
    const evidence =
      sample &&
      /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{3})? KST · (.+) · (HTTP [1-5]\d\d)$/.exec(sample.replaceAll('**', ''));
    // A timestamp alone, a generic path, or an absent response is not an issue identity.
    if (
      !evidence ||
      (profile === 'image' && (evidence[1] !== 'GET /api/image' || evidence[2] !== 'HTTP 502')) ||
      (profile === 'graduation' && (evidence[1] !== 'POST /api/graduation/agree' || evidence[2] !== 'HTTP 500'))
    )
      return null;
    return JSON.stringify([heading, category, evidence[1], evidence[2]]);
  }
  const route = field('- 확인된 요청 경로: ');
  const source = field('- 확인된 앱 소스 위치: ');
  if (!route || route === '없음' || !source || source === '없음' || category === '브라우저 오류') return null;
  return JSON.stringify([heading, category, route, source]);
}

function receipt(value) {
  if (!value || typeof value !== 'object' || !UUID.test(value.receiptId ?? '')) fail();
  return value.receiptId;
}

function page(value, after) {
  if (
    value?.status !== 'published-issues' ||
    !Array.isArray(value.issues) ||
    value.issues.length > 100 ||
    !(value.nextAfter === null || (Number.isSafeInteger(value.nextAfter) && value.nextAfter > after))
  )
    fail();
  let previous = after;
  const issues = value.issues.map((item) => {
    if (
      !Number.isSafeInteger(item?.number) ||
      item.number <= previous ||
      !Object.hasOwn(PROJECTS, item.source) ||
      PROJECTS[item.source][item.project] !== item.app
    )
      fail();
    previous = item.number;
    return { number: item.number, source: item.source, project: item.project, app: item.app };
  });
  if (value.nextAfter !== null && (!issues.length || value.nextAfter !== previous)) fail();
  return { issues, nextAfter: value.nextAfter };
}

/** Dependencies are injectable so delivery and crash recovery can be tested without network credentials. */
export function createIssueExecutor({ request, api, pending }) {
  async function checkAuth() {
    if ((await api('GET', 'user'))?.login !== ACCOUNT) throw new Error('Unexpected GitHub publisher');
  }
  async function list() {
    const issues = [];
    let after = 0;
    for (let pages = 0; pages < 10_000; pages++) {
      const result = page(await request({ ...envelope, action: 'list', after }), after);
      issues.push(...result.issues);
      if (result.nextAfter === null) return issues;
      after = result.nextAfter;
    }
    fail();
  }
  async function status() {
    await checkAuth();
    page(await request({ ...envelope, action: 'list', after: 0 }), 0);
    return { status: 'ok' };
  }
  async function acknowledge(saved) {
    const answer = await request({ ...envelope, receiptId: saved.receiptId, issueUrl: saved.issueUrl });
    if (answer?.status !== 'published' || answer.issueUrl !== saved.issueUrl) fail();
    await pending.clear();
    return { status: 'published', issueUrl: saved.issueUrl };
  }
  async function findExisting({ marker, draft }) {
    const expected = draft && identity(draft.body, draft.profile);
    if (!expected && !marker) return null;
    let found;
    for (let index = 1; index <= 20; index++) {
      const issues = await api(
        'GET',
        `repos/${UPSTREAM}/issues?state=all&creator=${ACCOUNT}&per_page=100&page=${index}`,
      );
      if (!Array.isArray(issues) || issues.length > 100 || (index === 20 && issues.length === 100)) fail();
      for (const issue of issues) {
        if (issue?.pull_request || issue?.user?.login !== ACCOUNT || typeof issue.body !== 'string') continue;
        const own = marker && issue.body.split('\n').includes(marker);
        // Historical screenshot reports have a different title but the same reviewed route and HTTP status.
        const exact = expected && issue.state === 'open' && identity(issue.body, draft.profile) === expected;
        if (!own && !exact) continue;
        const url = issueUrl(issue.html_url);
        if (issue.number !== Number(ISSUE_URL.exec(url)[1]) || (found && found !== url)) fail();
        found = url;
      }
      if (issues.length < 100) break;
    }
    return found;
  }
  async function recover(saved) {
    if (saved.issueUrl) return acknowledge(saved);
    // The intent was durably recorded before the GitHub write. If its outcome is unknown,
    // never issue another POST: recover the exact marked issue or stop for inspection.
    await checkAuth();
    const found = await findExisting({ marker: markerFor(saved.receiptId) });
    if (!found) throw new Error('Issue publication outcome requires inspection');
    await pending.save({ ...saved, issueUrl: found });
    return acknowledge({ ...saved, issueUrl: found });
  }
  async function poll() {
    const saved = await pending.load();
    if (saved) {
      receipt(saved);
      if (saved.version !== 1 || (saved.issueUrl != null && issueUrl(saved.issueUrl) !== saved.issueUrl)) fail();
      if (!saved.draft) return recover(saved);
      if (saved.draft.receiptId !== saved.receiptId) fail();
    }
    const response = saved?.draft ?? (await request(envelope));
    if (response?.status === 'idle' || response?.status === 'suppressed') return { status: response.status };
    if (response?.status === 'duplicate') return { status: 'duplicate', issueUrl: issueUrl(response.issueUrl) };
    if (response?.status !== 'ready') fail();
    const receiptId = receipt(response);
    if (typeof response.profile !== 'string' || response.profile.length > 64 || typeof response.cached !== 'boolean')
      fail();
    const draft = renderIssue(response);
    const intent = { version: 1, receiptId };
    // A GitHub outage during preflight is safe to retry. Drop the draft before
    // POST so an ambiguous write can only be reconciled by its marker.
    if (!saved) await pending.save({ ...intent, draft: response });
    await checkAuth();
    const existing = await findExisting({ draft: { ...draft, profile: response.profile } });
    if (existing) {
      const reused = { ...intent, issueUrl: existing };
      await pending.save(reused);
      return acknowledge(reused);
    }
    const marker = markerFor(receiptId);
    await pending.save(intent);
    const created = await api('POST', `repos/${UPSTREAM}/issues`, {
      title: draft.title,
      body: `${draft.body.trimEnd()}\n\n${marker}`,
    });
    const url = issueUrl(created?.html_url);
    if (
      created?.user?.login !== ACCOUNT ||
      created?.number !== Number(ISSUE_URL.exec(url)[1]) ||
      created?.body !== `${draft.body.trimEnd()}\n\n${marker}`
    )
      fail();
    const published = { ...intent, issueUrl: url };
    await pending.save(published);
    return acknowledge(published);
  }
  return { poll, list, status };
}

async function secureRead(name, max) {
  const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > max || stat.mode & 0o077)
      throw new Error('Invalid private state');
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

function ghApi(method, endpoint, body) {
  const result = spawnSync(
    'gh',
    ['api', '--hostname', 'github.com', '--method', method, endpoint, ...(body === undefined ? [] : ['--input', '-'])],
    {
      input: body === undefined ? undefined : JSON.stringify(body),
      encoding: 'utf8',
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        GH_CONFIG_DIR: path.join(process.env.HOME, '.local/share/koin-stage-qa/github'),
        GH_PROMPT_DISABLED: '1',
      },
    },
  );
  if (result.error || result.status !== 0) throw new Error('GitHub issue API unavailable');
  try {
    return JSON.parse(result.stdout);
  } catch {
    fail();
  }
}

async function workerRequest(input) {
  const token = (await secureRead('./issue.token', 4096)).trim();
  if (!token || /\s/.test(token)) throw new Error('Invalid issue credential');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(`${ORIGIN}/executor/issues`, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'X-Executor-Id': EXECUTOR_ID, Authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
    });
    if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? ''))
      fail();
    const reader = response.body?.getReader();
    if (!reader) fail();
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512 * 1024) fail();
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new Error('Worker issue API unavailable');
  } finally {
    clearTimeout(timer);
  }
}

async function pendingStore() {
  const filename = './pending-issue.json';
  const syncDirectory = async () => {
    const dir = await open('.', constants.O_RDONLY);
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  };
  return {
    async load() {
      try {
        return JSON.parse(await secureRead(filename, 512 * 1024));
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    async save(value) {
      const temporary = `./.pending-issue-${randomUUID()}.json`;
      const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        await file.writeFile(JSON.stringify(value));
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await rename(temporary, filename);
        await syncDirectory();
      } finally {
        await unlink(temporary).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    },
    async clear() {
      await unlink(filename);
      await syncDirectory();
    },
  };
}

if (import.meta.main) {
  try {
    const mode = process.argv[2];
    if (process.argv.length > 3 || (mode !== undefined && mode !== '--list' && mode !== '--status'))
      throw new Error('Invalid invocation');
    const executor = createIssueExecutor({ request: workerRequest, api: ghApi, pending: await pendingStore() });
    const result =
      mode === '--list' ? await executor.list() : mode === '--status' ? await executor.status() : await executor.poll();
    console.log(JSON.stringify(result));
  } catch {
    console.error('Issue delivery unavailable');
    process.exitCode = 1;
  }
}
