import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOT_ID, OPERATOR_ID, configuration } from './config.ts';
import { collect as poll, watch, type Comment, type State } from './watch.ts';

const config = configuration({
  PR_REVIEW_REPOS: 'example/one,example/two,example/three',
  PR_REVIEW_DEFAULT_FAMILY: 'sol',
});
function collect(...args: [Parameters<typeof poll>[0], string, (typeof pull)[], Comment[]]) {
  return poll(...args, config.defaultFamily);
}

const since = '2026-12-10T10:00:00Z';
const now = '2026-12-10T10:01:00Z';
const member = { id: 123, type: 'User' };
const pull = {
  number: 5,
  created_at: '2026-12-09T10:00:00Z',
  user: member,
  draft: false,
  head: { sha: 'a'.repeat(40) },
};
const old = { since, pending: {} };
const comment: Comment = {
  body: '@whatever-thinking-ai',
  user: member,
  author_association: 'MEMBER',
  issue_url: 'https://api.github.com/repos/BCSDLab/KOIN_iOS/issues/5',
  created_at: since,
};
const inline = {
  ...comment,
  issue_url: undefined,
  pull_request_url: 'https://api.github.com/repos/BCSDLab/KOIN_iOS/pulls/5',
};

test('runtime settings reject absent or unsafe allowlists and privileged default families', () => {
  for (const repos of [undefined, '', '*', 'org/..', 'org/repo?query', 'org/repo,']) {
    assert.throws(() => configuration({ PR_REVIEW_REPOS: repos, PR_REVIEW_DEFAULT_FAMILY: 'sol' }), /REPOS/);
  }
  for (const family of [undefined, 'astra', 'fable', 'other']) {
    assert.throws(() => configuration({ PR_REVIEW_REPOS: 'org/repo', PR_REVIEW_DEFAULT_FAMILY: family }), /FAMILY/);
  }
  assert.deepEqual(
    [...configuration({ PR_REVIEW_REPOS: 'org/one, org/two,org/one', PR_REVIEW_DEFAULT_FAMILY: 'opus' }).repos],
    ['org/one', 'org/two'],
  );
});

test('first ready PR triggers once, later pushes require a new mention', () => {
  const fresh = { ...pull, created_at: since };
  const first = poll(old, now, [fresh], [], 'opus');
  assert.equal(first.pending[5].family, 'opus');
  const pushed = { ...fresh, head: { sha: 'c'.repeat(40) } };
  const later = '2026-12-10T10:02:00Z';
  const done = { ...first, pending: {} };
  assert.deepEqual(poll(done, later, [pushed], [], 'opus').pending, {});
  assert.equal(poll(done, later, [pushed], [{ ...inline, created_at: now }], 'opus').pending[5].head, pushed.head.sha);
  const draft = collect(old, now, [{ ...fresh, draft: true }], []);
  assert.deepEqual(draft.pending, {});
  assert.equal(collect(draft, later, [fresh], []).pending[5].head, fresh.head.sha);
  assert.equal(
    collect(old, now, [fresh], [{ ...comment, body: '@whatever-thinking-ai opus' }]).pending[5].family,
    'opus',
  );
});

test('no backfill, implicit review, or retry on a new revision', () => {
  assert.deepEqual(collect(undefined, now, [pull], [comment]).pending, {});
  assert.deepEqual(collect(old, now, [pull], []).pending, {});
  const queued = collect(old, now, [pull], [comment]);
  assert.deepEqual(queued.pending, { 5: { attempt: 0, head: pull.head.sha, family: 'sol' } });
  assert.deepEqual(collect(queued, now, [{ ...pull, head: { sha: 'b'.repeat(40) } }], []).pending, {});
});

test('inline or ordinary mentions only count from authorized humans in the current time window', () => {
  for (const change of [
    { user: null },
    { user: { id: BOT_ID, type: 'User' } },
    { user: { id: 43, type: 'Bot' } },
    { author_association: 'CONTRIBUTOR' },
    { body: '@whatever-thinking-ai-team' },
    { body: '@whatever-thinking-ai review fable' },
    { body: 'a@whatever-thinking-ai' },
    { created_at: now },
    { created_at: '2026-12-10T09:59:59Z' },
  ]) {
    assert.deepEqual(collect(old, now, [pull], [{ ...comment, ...change }]).pending, {});
  }
  assert.deepEqual(collect(old, now, [{ ...pull, draft: true }], [comment]).pending, {});
  const opus = { ...inline, body: '@WHATEVER-THINKING-AI review opus' };
  assert.equal(collect(old, now, [pull], [opus]).pending[5].family, 'opus');
  const operator = { ...comment, user: { id: OPERATOR_ID, type: 'User' }, body: '@whatever-thinking-ai astra' };
  assert.equal(collect(old, now, [pull], [operator, opus, comment]).pending[5].family, 'astra');
});

test('one failed repository keeps its cursor while sibling requests retry at most three times', async () => {
  const [united, android, ios] = config.repos;
  const state: State = { [united]: old, [android]: old, [ios]: old };
  const attempts: string[] = [];
  const saves: State[] = [];
  for (let tick = 0; tick < 4; tick++) {
    await assert.rejects(
      watch(state, {
        ...config,
        async gh(args) {
          const path = args.at(-1)!;
          if (path.includes(united)) throw new Error('unavailable');
          if (path.includes('/pulls?')) return JSON.stringify([[pull]]);
          return JSON.stringify([path.includes(`${ios}/pulls/comments`) && !tick ? [inline] : []]);
        },
        save(snapshot) {
          saves.push(structuredClone(snapshot));
        },
        async dispatch(repo, n, job) {
          attempts.push(`${repo}#${n}:${job.attempt}`);
          throw new Error('temporary error');
        },
        log() {},
      }),
      /could not be polled/,
    );
  }
  assert.deepEqual(
    attempts,
    [0, 1, 2].map((n) => `${ios}#5:${n}`),
  );
  assert.deepEqual(saves.at(-1)?.[ios]?.pending, {});
  assert.equal(state[united]?.since, since);
});
