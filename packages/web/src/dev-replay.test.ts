import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnostic, instrumentClient, replaySteps, selectReplay } from './dev-replay.ts';
import type { Candidate, TraceRow } from './web-explore.ts';
import type { PageState } from './web-explore-browser.ts';

const candidate: Candidate = {
  entry: '/timetable',
  view: '/timetable',
  status: 'reproduced',
  replay: 'matched',
  signature: 'uncaught-error-reported',
  expected: null,
  observed: null,
  repeated: null,
  reproduction: { steps: [], capabilities: [], surfaces: [] },
};
const report = {
  runId: '10000000-0000-4000-8000-000000000001',
  target: 'https://stage.koreatech.in',
  environment: 'stage',
  appSha: 'a'.repeat(40),
  access: 'authenticated',
  viewport: 'mobile' as const,
  entry: null,
  candidates: [candidate],
};
const counters = { navigation: 0, mutation: 0, external: 0, background: 0, failedRead: 0, reportedError: 0 };
const state: PageState = {
  href: 'http://localhost:3000/timetable',
  ready: true,
  canGoBack: false,
  capabilities: [],
  surfaces: [],
  overflow: false,
  renderedError: false,
  shownDialog: false,
  notFound: false,
  canScrollDown: false,
  canScrollUp: false,
  scrollTop: 0,
  controls: [],
};
const session = {
  initialCounters: counters,
  counters: () => counters,
  observe: async () => state,
  perform: async () => assert.fail('no interaction expected'),
};

test('authenticated mobile on-load finding selects its sweep entry and needs no model action', async () => {
  const selected = await selectReplay(report, 1, report.appSha);
  assert.equal(selected.authenticated, true);
  assert.equal(selected.entry, '/timetable');
  assert.equal(await replaySteps(session, selected.candidate.reproduction.steps, selected.candidate.view), 'completed');
  assert.equal(await replaySteps(session, [], '/auth'), 'diverged');
  assert.equal(
    await replaySteps({ ...session, counters: () => ({ ...counters, mutation: 1 }) }, [], '/timetable'),
    'blocked',
  );
});

test('wrong revision, candidate, target or arbitrary route cannot start a replay', async () => {
  await assert.rejects(selectReplay(report, 1, 'b'.repeat(40)));
  await assert.rejects(selectReplay(report, 0, report.appSha));
  await assert.rejects(selectReplay({ ...report, target: 'https://koreatech.in' }, 1, report.appSha));
  await assert.rejects(
    selectReplay({ ...report, candidates: [{ ...candidate, entry: '/api/user' }] }, 1, report.appSha),
  );
});

test('click occurrence selects the live control and missing occurrences do not fall back', async () => {
  const control = { intent: 'list', role: 'button', region: 'content' } as const;
  const controls = [1, 2].map(
    (index) => ({ ...control, index, href: null, state: 'default', expectation: 'none' }) as const,
  );
  const step: TraceRow = {
    action: 'click',
    goal: 'navigate',
    intent: 'list',
    control,
    occurrence: 2,
    from: '/timetable',
    to: '/timetable/list',
    outcome: 'changed',
  };
  let clicked = 0;
  const observe = async () => ({ ...state, controls, href: state.href + (clicked ? '/list' : '') });
  assert.equal(await replaySteps({ ...session, observe }, [{ ...step, occurrence: 3 }], step.to!), 'diverged');
  assert.equal(
    await replaySteps(
      {
        ...session,
        observe,
        perform: async (_, row) => {
          clicked = row!.index;
          return true;
        },
      },
      [step],
      step.to!,
    ),
    'completed',
  );
  assert.equal(clicked, 2);
});

test('recoverable React failures still reach Sentry and evidence keeps no props, user text or URL secrets', () => {
  const client = instrumentClient('return { onRecoverableError: (error) => captureException(error) }');
  const events: string[] = [];
  const sent: Error[] = [];
  const { onRecoverableError } = new Function('globalThis', 'captureException', client)(
    { __koinDevReplay: (value: string) => events.push(value) },
    (error: Error) => sent.push(error),
  );
  const error = new Error('Hydration failed because the server rendered HTML did not match\n+ private user text');
  onRecoverableError(error, {
    componentStack:
      '\n    at div (<anonymous>)\n    at Timetable (http://localhost:3000/src/app.tsx?token=private:3:4)',
  });
  assert.deepEqual(sent, [error]);
  const [message, components] = events[0].split('\0');
  assert.deepEqual(diagnostic('react', message, components), {
    source: 'react',
    hydration: true,
    componentStack: ['div', 'Timetable'],
    frames: ['/src/app.tsx:3:4'],
  });
  assert.deepEqual(
    diagnostic('console', 'A tree hydrated but some attributes differ: private', '', {
      callFrames: [
        { url: 'http://localhost:3000/src/app.tsx?token=private', lineNumber: 2, columnNumber: 3 },
        { url: 'https://example.org/src/private.ts' },
      ],
    }),
    { source: 'console', hydration: true, componentStack: [], frames: ['/src/app.tsx:3:4'] },
  );
  assert.equal(diagnostic('exception', 'Failed to load private data').hydration, false);
});
