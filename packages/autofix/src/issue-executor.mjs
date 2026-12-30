import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { issueSignature, managedBody, managedIssue, renderGroup, renderIssue } from './issue-report.mjs';
import { reproduce } from './issue-replay.mjs';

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

// Match what a maintainer can distinguish on GitHub, not timestamps or raw provider IDs.
function identity(body) {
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
    const sample = field('- 기준 발생: ');
    const evidence =
      sample &&
      /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{3})? KST · (.+) · (HTTP (?:[1-5]\d\d|상태 기록 없음))$/.exec(
        sample.replaceAll('**', ''),
      );
    if (evidence) return JSON.stringify([heading, category, evidence[1], evidence[2]]);
    return !sample && field('- 접수 시각: ') ? JSON.stringify([heading, category, null]) : null;
  }
  const route = field('- 확인된 요청 경로: ');
  const source = field('- 확인된 앱 소스 위치: ');
  if (!route || !source) return null;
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
export function createIssueExecutor({ request, api, pending, replay = reproduce }) {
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
    if (saved.action === 'suppress') {
      const answer = await request({ ...envelope, action: 'suppress', receiptId: saved.receiptId });
      if (answer?.status !== 'suppressed' || answer.receiptId !== saved.receiptId) fail();
      await pending.clear();
      return { status: 'suppressed' };
    }
    const answer = await request({ ...envelope, receiptId: saved.receiptId, issueUrl: saved.issueUrl });
    if (answer?.status !== 'published' || answer.issueUrl !== saved.issueUrl) fail();
    await pending.clear();
    return { status: 'published', issueUrl: saved.issueUrl };
  }
  async function evidence(number) {
    if (!Number.isSafeInteger(number) || number < 1) fail();
    let after = 0;
    const records = [];
    do {
      const item = await request({ ...envelope, action: 'evidence', number, after });
      if (
        item?.status !== 'evidence' ||
        item.number !== number ||
        !/^[a-f0-9]{64}$/.test(item.marker) ||
        (item.nextAfter !== null && (!Number.isSafeInteger(item.nextAfter) || item.nextAfter <= after))
      )
        fail();
      if (item.draft) renderIssue(item.draft);
      records.push({ draft: item.draft, marker: `<!-- koin-provider-issue:${item.marker} -->` });
      after = item.nextAfter;
    } while (after !== null && records.length < 100);
    if (after !== null) fail();
    return records;
  }
  async function refresh(number, publish) {
    await checkAuth();
    const endpoint = `repos/${UPSTREAM}/issues/${number}`;
    const existing = await api('GET', endpoint);
    if (
      existing?.pull_request ||
      existing?.state !== 'open' ||
      existing.user?.login !== ACCOUNT ||
      existing.number !== number ||
      issueUrl(existing.html_url) !== `https://github.com/${UPSTREAM}/issues/${number}`
    )
      fail();
    const records = await evidence(number);
    const original = records.find((item) => managedIssue(existing, item.marker));
    if (!original || records.some((r) => !r.draft?.evidence)) throw new Error('No complete matching bot report');
    const entries = [];
    for (const { draft } of records) entries.push({ draft, replay: await replay(draft) });
    const report = renderGroup(entries);
    const body = managedBody(report, original.marker);
    const result = {
      number,
      count: entries.length,
      title: report.title,
      results: entries.map(({ draft, replay }) => ({
        path: draft.evidence.path,
        status: draft.evidence.status,
        message: draft.evidence.message.slice(0, 180),
        frame: draft.evidence.frames[0],
        replay,
      })),
    };
    if (!publish) return result;
    const current = await api('GET', endpoint);
    if (
      current?.state !== 'open' ||
      current.body !== existing.body ||
      current.title !== existing.title ||
      current.user?.login !== ACCOUNT ||
      current.id !== existing.id ||
      current.pull_request
    )
      fail();
    const updated = await api('PATCH', endpoint, { title: report.title, body });
    if (updated?.number !== number || updated.body !== body || updated.title !== report.title) fail();
    return {
      number,
      status: 'updated',
      issueUrl: issueUrl(updated.html_url),
      count: entries.length,
      expected: entries.filter((e) => e.replay.status === 'expected').length,
      reproduced: entries.filter((e) => e.replay.status === 'reproduced').length,
      inconclusive: entries.filter((e) => e.replay.status === 'inconclusive').length,
    };
  }
  async function findExisting({ marker, draft }) {
    const signature = draft && issueSignature(draft);
    const expected = draft && !draft.evidence && identity(draft.body);
    let found;
    let oldest = Infinity;
    for (let index = 1; index <= 20; index++) {
      const issues = await api(
        'GET',
        `repos/${UPSTREAM}/issues?state=all&creator=${ACCOUNT}&per_page=100&page=${index}`,
      );
      if (!Array.isArray(issues) || issues.length > 100 || (index === 20 && issues.length === 100)) fail();
      for (const issue of issues) {
        if (issue?.pull_request || issue?.user?.login !== ACCOUNT || typeof issue.body !== 'string') continue;
        const own = issue.body.split(/\r?\n/).includes(marker);
        const exact =
          issue.state === 'open' &&
          (signature ? issue.body.split(/\r?\n/).includes(signature) : expected && identity(issue.body) === expected);
        if (!own && !exact) continue;
        const url = issueUrl(issue.html_url);
        if (issue.number !== Number(ISSUE_URL.exec(url)[1])) fail();
        // A replay of this exact receipt wins even if its issue was closed meanwhile.
        if (own) return url;
        if (issue.number < oldest) {
          found = url;
          oldest = issue.number;
        }
      }
      if (issues.length < 100) break;
    }
    return found;
  }
  async function recover(saved) {
    if (saved.issueUrl || saved.action === 'suppress') return acknowledge(saved);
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
    renderIssue(response);
    const intent = { version: 1, receiptId };
    // A GitHub outage during preflight is safe to retry. Drop the draft before
    // POST so an ambiguous write can only be reconciled by its marker.
    if (!saved) await pending.save({ ...intent, draft: response });
    await checkAuth();
    const marker = markerFor(receiptId);
    const checked = response.notFoundCandidate === true ? await replay(response) : undefined;
    // Recover a prior POST of this receipt, but never attach a normal response to a different report.
    const expected = checked?.status === 'expected';
    const existing = await findExisting({ marker, draft: expected ? undefined : response });
    if (existing) {
      const reused = { ...intent, issueUrl: existing };
      await pending.save(reused);
      return acknowledge(reused);
    }
    if (expected) {
      const suppressed = { ...intent, action: 'suppress' };
      await pending.save(suppressed);
      return acknowledge(suppressed);
    }
    const draft = renderIssue(response, checked ?? (response.evidence ? await replay(response) : undefined));
    const body = managedBody(draft, marker);
    await pending.save(intent);
    const created = await api('POST', `repos/${UPSTREAM}/issues`, { title: draft.title, body });
    const url = issueUrl(created?.html_url);
    if (
      created?.user?.login !== ACCOUNT ||
      created?.number !== Number(ISSUE_URL.exec(url)[1]) ||
      created?.body !== body
    )
      fail();
    const published = { ...intent, issueUrl: url };
    await pending.save(published);
    return acknowledge(published);
  }
  return { poll, list, status, refresh, evidence };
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
    const executor = createIssueExecutor({ request: workerRequest, api: ghApi, pending: await pendingStore() });
    let result;
    if (
      process.argv.length === 4 &&
      ['--preview', '--refresh', '--evidence'].includes(mode) &&
      /^[1-9]\d{0,8}$/.test(process.argv[3])
    ) {
      const number = Number(process.argv[3]);
      result =
        mode === '--evidence'
          ? (await executor.evidence(number)).map((row) => row.draft?.evidence)
          : await executor.refresh(number, mode === '--refresh');
    } else if (process.argv.length === 3 && mode === '--list') result = await executor.list();
    else if (process.argv.length === 3 && mode === '--status') result = await executor.status();
    else if (mode === undefined) result = await executor.poll();
    else throw new Error('Invalid invocation');
    console.log(JSON.stringify(result));
  } catch {
    console.error('Issue delivery unavailable');
    process.exitCode = 1;
  }
}
