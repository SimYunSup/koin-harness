#!/usr/bin/env bun
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { screenEntries } from './web-explore.ts';
import type { Candidate, TraceRow } from './web-explore.ts';
import { openBrowserSession } from './web-explore-browser.ts';
import type { BrowserSession, ExceptionDetails, Viewport } from './web-explore-browser.ts';
import { ACTIONS, DEPLOYED_STAGE } from './web-explore-policy.ts';
import { killTree, startServer, waitFor, waitForServer } from './web-scenario.ts';
import type { CdpClient } from './web-scenario.ts';
import { stageConfig, stagePreflight } from './web-screen-auth.ts';
import { beginScreenRun, RUN_ID_PATTERN, verifyRevisions } from './web-screen-evidence.ts';

const origin = 'http://localhost:3000';
const binding = '__koinDevReplay';
type Status = 'completed' | 'blocked' | 'diverged';
type Source = 'console' | 'exception' | 'react';
type Stack = ExceptionDetails['stackTrace'];
interface Report {
  runId: string;
  target: string;
  environment: string;
  appSha: string;
  access: string;
  viewport: Viewport;
  entry: string | null;
  candidates: Candidate[];
}

export async function selectReplay(report: Report, number: number, head: string) {
  const candidate = report.candidates?.[number - 1];
  const entry = candidate?.entry ?? report.entry;
  if (
    report.target !== DEPLOYED_STAGE ||
    report.environment !== 'stage' ||
    typeof report.runId !== 'string' ||
    !RUN_ID_PATTERN.test(report.runId) ||
    !/^[a-f0-9]{40}$/.test(head) ||
    report.appSha !== head ||
    !['anonymous', 'authenticated'].includes(report.access) ||
    !['mobile', 'desktop'].includes(report.viewport) ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !Array.isArray(report.candidates) ||
    !Array.isArray(candidate?.reproduction?.steps) ||
    !entry ||
    (entry !== '/' && !(await screenEntries(report.access)).includes(entry))
  )
    throw new Error('Expected a Stage candidate and its exact app revision');
  return { entry, candidate, authenticated: report.access === 'authenticated' };
}

function matchesView(href: string, view: string | null) {
  const url = new URL(href);
  const parts = url.pathname.split('/').filter(Boolean).slice(0, 8);
  const expected = view?.split('/').filter(Boolean);
  return (
    url.origin === origin &&
    expected?.length === parts.length &&
    expected.every((part, i) => part === ':page' || part === parts[i])
  );
}

export async function replaySteps(
  session: Pick<BrowserSession, 'initialCounters' | 'counters' | 'observe' | 'perform'>,
  steps: TraceRow[],
  view: string,
): Promise<Status> {
  let state = await session.observe();
  // As in local exploration, embedded navigations are denied but do not invalidate the initial load.
  const start = { ...session.initialCounters, navigation: session.counters().navigation };
  const blocked = () => {
    const now = session.counters();
    return now.navigation > start.navigation || now.mutation > start.mutation || now.failedRead > start.failedRead;
  };
  for (const { action, control, occurrence, from, to } of steps) {
    if (blocked()) return 'blocked';
    if (!matchesView(state.href, from) || !ACTIONS.includes(action) || action === 'stop') return 'diverged';
    let remaining = occurrence ?? 0;
    const row =
      action === 'click' && control
        ? state.controls.find(
            (item) =>
              item.intent === control.intent &&
              item.role === control.role &&
              item.region === control.region &&
              --remaining === 0,
          )
        : undefined;
    if (action === 'click' && !row) return 'diverged';
    if (!(await session.perform(action, row, state))) return 'diverged';
    state = await session.observe();
    if (!matchesView(state.href, to)) return blocked() ? 'blocked' : 'diverged';
  }
  if (blocked()) return 'blocked';
  return matchesView(state.href, view) ? 'completed' : 'diverged';
}

// Never retain the React diff (props, form values, server/client text), arbitrary messages or URLs.
export function diagnostic(source: Source, message: string, components = '', stack?: Stack): Diagnostic {
  const hydration =
    /hydration failed|hydration mismatch|hydration error|hydrating|hydrated but|did not match|server html|server rendered html|react\.dev\/link\/hydration-mismatch/i.test(
      message,
    );
  const componentStack: string[] = [];
  const frames: string[] = [];
  for (const line of components.split('\n')) {
    const match = /^\s+at ([A-Za-z_$][\w$]{0,99})(?: \((.*)\))?\s*$/.exec(line);
    if (!match) continue;
    componentStack.push(match[1]);
    const location = /^http:\/\/localhost:3000(\/src\/[\w$./-]+\.[jt]sx?)(?:\?[^ ]*)?:(\d+):(\d+)$/.exec(match[2]);
    if (location) frames.push(`${location[1]}:${location[2]}:${location[3]}`);
    if (componentStack.length === 80) break;
  }
  for (const frame of stack?.callFrames ?? []) {
    const url = URL.parse(frame.url ?? '');
    if (url?.origin !== origin || !/^\/src\/[\w$./-]+\.[jt]sx?$/.test(url.pathname)) continue;
    frames.push(`${url.pathname}:${(frame.lineNumber ?? 0) + 1}:${(frame.columnNumber ?? 0) + 1}`);
  }
  return { source, hydration, componentStack, frames };
}

interface Diagnostic {
  source: Source;
  hydration: boolean;
  componentStack: string[];
  frames: string[];
}
type ConsoleEvent = { type: string; args: { value?: unknown; description?: string }[]; stackTrace?: Stack };

async function listen(cdp: CdpClient, diagnostics: Diagnostic[]) {
  const add = (item: Diagnostic) => {
    if (diagnostics.length < 64) diagnostics.push(item);
    else if (item.hydration) {
      const index = diagnostics.findIndex((previous) => !previous.hydration);
      if (index !== -1) diagnostics[index] = item;
    }
  };
  cdp.on<ConsoleEvent>('Runtime.consoleAPICalled', ({ type, args, stackTrace }) => {
    if (type !== 'error' && type !== 'warning') return;
    const text = args.map(({ value, description }) => (typeof value === 'string' ? value : description)).join('\n');
    const item = diagnostic('console', text, '', stackTrace);
    if (item.hydration || type === 'error') add(item);
  });
  cdp.on<{ exceptionDetails: ExceptionDetails }>('Runtime.exceptionThrown', ({ exceptionDetails: details }) => {
    add(diagnostic('exception', details.exception?.description ?? details.text ?? '', '', details.stackTrace));
  });
  cdp.on<{ name: string; payload: string }>('Runtime.bindingCalled', ({ name, payload }) => {
    if (name !== binding) return;
    const separator = payload.indexOf('\0');
    if (separator >= 0) add(diagnostic('react', payload.slice(0, separator), payload.slice(separator + 1)));
  });
  await cdp.send('Runtime.addBinding', { name: binding });
}

// The app handles recoverable errors itself, so neither console nor exceptionThrown is sufficient.
// Instrument only the local Vite client module, preserving both original Sentry callbacks.
export function instrumentClient(code: string) {
  const callback = /onRecoverableError:\s*(reportRecoverableError|\(error\) => captureException\(error\))/;
  if (!callback.test(code)) throw new Error('Unsupported React client entry');
  return code.replace(
    callback,
    `onRecoverableError: (error, info) => {
    globalThis.__koinDevReplay?.(String(error) + '\\0' + (info?.componentStack ?? ''));
    return ($1)(error, info);
  }`,
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      result: { type: 'string' },
      candidate: { type: 'string' },
      checkout: { type: 'string' },
    },
  });
  if (!values.result || !values.checkout || !values.candidate) throw new Error('Missing arguments');
  const checkout = await realpath(values.checkout);
  const number = Number(values.candidate);
  const file = await realpath(values.result);
  const report: Report = JSON.parse(await readFile(file, 'utf8'));
  const identity = await beginScreenRun(checkout);
  const { entry, candidate, authenticated } = await selectReplay(report, number, identity.appSha);
  if (authenticated && !(process.env.KOIN_STAGE_LOGIN_ID && process.env.MAESTRO_USER_PASSWORD))
    throw new Error('Missing Stage account');
  const webDir = path.join(checkout, 'apps', 'web');
  const root = path.join(webDir, '.wrangler');
  await mkdir(root, { recursive: true });
  const runtime = await mkdtemp(path.join(root, 'dev-replay-'));
  const diagnostics: Diagnostic[] = [];
  const signal = AbortSignal.timeout(180_000);
  let status: Status = 'blocked';
  let server, session;
  try {
    const loginToken = authenticated ? randomBytes(32).toString('hex') : undefined;
    const readinessPath = `/__koin_replay_${randomBytes(18).toString('hex')}`;
    await stageConfig(runtime, webDir, { readOnly: true, readinessPath, allowLogin: authenticated });
    const config = path.join(runtime, 'replay.mjs');
    await writeFile(
      config,
      `import stage from './vite.config.mjs';
      export default async env => {
        const config = await stage(env);
        // Node may otherwise bind only ::1 while Bun resolves localhost to 127.0.0.1 in Docker.
        config.server.host = '127.0.0.1';
        config.plugins.unshift({name: 'react-dev-replay', enforce: 'pre', transform(code, id, options) {
          if (!options?.ssr && id.split('?')[0].endsWith('/src/client.tsx')) {
            // With HMR disabled TanStack does not load @vite/client. Install Vite's public
            // defines before sentryClient and the rest of the application evaluate.
            return "import '/@vite/env';\\n" + (${instrumentClient})(code);
          }
        }});
        return config;
      };`,
    );
    server = await startServer(webDir, 3000, config, { loginToken });
    await waitForServer(server, origin, { probePath: readinessPath, signal });
    session = await openBrowserSession({
      origin,
      signal,
      loginToken,
      credentials: authenticated,
      entryPath: entry,
      viewport: report.viewport,
      binary: process.env.CHROME_BIN,
      async prepare(context, lifetime) {
        const { findings } = await stagePreflight(
          context,
          authenticated ? [{ id: 'stage-session', access: 'authenticated', path: '/setting' }] : [],
          (label, test) => waitFor(label, test, 18_000, lifetime),
        );
        if (findings.stageOrigin !== 'verified' || (authenticated && findings.login !== 'verified'))
          throw new Error('Stage preflight failed');
        await listen(context.cdp, diagnostics);
      },
    });
    try {
      status = await replaySteps(session, candidate.reproduction.steps, candidate.view);
    } catch (error) {
      // Preserve a captured failure even if hydration never settles enough to observe the page.
      if (!diagnostics.length) throw error;
    }
  } finally {
    killTree(server);
    await session?.close();
    await rm(runtime, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  verifyRevisions(checkout, identity);
  const hydration = diagnostics.some((item) => item.hydration);
  const evidence = {
    schemaVersion: 1,
    runId: report.runId,
    appSha: report.appSha,
    candidate: number,
    status,
    hydration,
    diagnostics,
  };
  const output = path.join(path.dirname(file), `dev-replay-${number}.json`);
  const temporary = `${output}.${identity.runId}`;
  await writeFile(temporary, `${JSON.stringify(evidence, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await rename(temporary, output);
  console.log(`Stage development replay: ${status}; hydration diagnostic: ${hydration}`);
  if (status !== 'completed') process.exitCode = 1;
}

if (import.meta.main)
  main().catch((error) => {
    if (
      error instanceof Error &&
      /^Timed out after \d+ms waiting for (?:settled exploration UI|exploration entry point|the web dev server at http:\/\/localhost:3000)$/.test(
        error.message,
      )
    ) {
      console.error(error.message);
    }
    console.error(
      'Development replay failed. Use --result result.json --candidate N --checkout DIR with clean checkouts, matching Stage revision, installed dependencies and approved Stage credentials for authenticated runs.',
    );
    process.exitCode = 1;
  });
