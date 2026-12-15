import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { BOT_ID } from './config.ts';
import { review, type ReviewIO } from './review.ts';

const repo = 'Example/Approved';
const repos = new Set([repo]);
const endpoint = `repos/${repo}/pulls/42`;
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const changed = 'c'.repeat(40);
const url = `https://github.com/${repo}/pull/42#pullrequestreview-1`;
const patch = `diff --git a/demo.ts b/demo.ts
--- a/demo.ts
+++ b/demo.ts
@@ -1,2 +1,3 @@
 const unchanged = true;
+const added = true;
 const alsoUnchanged = true;
`;
const finding = {
  path: 'demo.ts',
  line: 2,
  severity: 'P2',
  body: '잘못된 값을 반환합니다. 이전 값을 반환하도록 수정하세요.',
};
const modelResult = { verdict: 'findings', summary: '새로운 값을 추가합니다.', findings: [finding] };
const options = { repo, number: '42', family: 'sol', publish: true } as const;

function fixture({
  canonical = repo,
  visibility = 'public',
  expectedPrHead = head,
  changedBaseAt = 0,
  verdict = modelResult.verdict,
  findings = modelResult.findings,
  reviews = [[], []],
  lateReviews = reviews,
}: {
  canonical?: string;
  visibility?: string;
  expectedPrHead?: string;
  changedBaseAt?: number;
  verdict?: string;
  findings?: unknown[];
  reviews?: unknown[][];
  lateReviews?: unknown[][];
} = {}) {
  let prReads = 0;
  let reviewReads = 0;
  let diffReads = 0;
  let modelCalls = 0;
  let inputFile: string | undefined;
  const posts: unknown[] = [];
  const io: ReviewIO = {
    repos,
    async gh(args) {
      if (args[0] === 'user') return JSON.stringify({ id: BOT_ID, login: 'test-bot' });
      if (args[0] === `repos/${repo}`) return JSON.stringify({ id: 10, full_name: canonical, visibility });
      if (args[0] === endpoint) {
        prReads++;
        return JSON.stringify({
          state: 'open',
          draft: false,
          user: { id: BOT_ID + 1 },
          head: { sha: expectedPrHead },
          base: { sha: prReads === changedBaseAt ? changed : base, repo: { id: 10 } },
        });
      }
      if (args[0] === '--paginate' && args[1] === '--slurp' && args[2] === `${endpoint}/reviews?per_page=100`) {
        return JSON.stringify(++reviewReads === 1 ? reviews : lateReviews);
      }
      if (args.includes('Accept: application/vnd.github.diff')) {
        diffReads++;
        return patch;
      }
      if (
        args[0] === '--method' &&
        args[1] === 'POST' &&
        args[2] === `${endpoint}/reviews` &&
        args[3] === '--input' &&
        args[4]
      ) {
        posts.push(JSON.parse(await readFile(args[4], 'utf8')));
        return `${url}\n`;
      }
      throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    },
    async omp(args) {
      modelCalls++;
      if (args[0] === 'models')
        return JSON.stringify({
          models: [
            { provider: 'openai-codex', id: 'gpt-6.9-sol' },
            { provider: 'openai-codex', id: 'gpt-6.10-sol' },
            { provider: 'openai-codex', id: 'gpt-7.0-sol-20260101' },
          ],
        });
      assert.ok(args.includes('--no-tools'));
      assert.ok(args.includes('--offline'));
      const input = args[args.indexOf('-p') + 1];
      assert.ok(input?.startsWith('@'));
      inputFile = input.slice(1);
      assert.ok((await readFile(inputFile, 'utf8')).endsWith(`DIFF\n${patch}`));
      return JSON.stringify({ ...modelResult, verdict, findings });
    },
  };
  return { io, posts, counts: () => ({ diffReads, modelCalls }), inputFile: () => inputFile };
}

test('allowlist, canonical name, public visibility and stale heads gate the diff and model', async () => {
  await assert.rejects(
    review(
      { ...options, repo: 'example/not-approved' },
      {
        repos,
        gh: async () => assert.fail('allowlist must run before GitHub'),
        omp: async () => assert.fail('allowlist must run before OMP'),
      },
    ),
    /Repository not allowed/,
  );
  for (const data of [{ canonical: repo.toLowerCase() }, { visibility: 'private' }]) {
    const f = fixture(data);
    await assert.rejects(review(options, f.io), /approved public repository/);
    assert.deepEqual(f.counts(), { diffReads: 0, modelCalls: 0 });
  }
  const f = fixture({ expectedPrHead: changed });
  assert.equal(await review({ ...options, expectedHead: head }, f.io), undefined);
  assert.deepEqual(f.counts(), { diffReads: 0, modelCalls: 0 });
});

test('rejects malformed, non-added and duplicate anchors, and cleans the model input', async () => {
  for (const findings of [
    [{ ...finding, line: '2' }],
    [{ ...finding, line: 1 }],
    [{ ...finding, path: 'b/demo.ts' }],
    [finding, finding],
  ]) {
    const f = fixture({ findings });
    await assert.rejects(review(options, f.io), /Invalid review finding|Invalid or duplicate inline anchor/);
    assert.deepEqual(f.posts, []);
    const input = f.inputFile();
    assert.ok(input);
    await assert.rejects(readFile(input), { code: 'ENOENT' });
  }
});

test('a clean review approves the verified head; an inconclusive one posts nothing', async () => {
  const clean = fixture({ verdict: 'clean', findings: [] });
  assert.equal((await review(options, clean.io))?.url, url);
  assert.deepEqual(clean.posts, [
    {
      commit_id: head,
      event: 'APPROVE',
      body: '<!-- pr-review-bot family=sol model=openai-codex/gpt-6.10-sol -->\n### 변경 요약\n새로운 값을 추가합니다.\n\n검토한 변경에서 수정이 필요한 문제를 발견하지 못했습니다.',
    },
  ]);
  const inconclusive = fixture({ verdict: 'inconclusive', findings: [] });
  assert.equal((await review(options, inconclusive.io))?.url, undefined);
  assert.deepEqual(inconclusive.posts, []);
});

test('findings are posted as a COMMENT review pinned to the verified head', async () => {
  const f = fixture();
  const result = await review(options, f.io);
  assert.equal(result?.url, url);
  assert.deepEqual(f.posts, [
    {
      commit_id: head,
      event: 'COMMENT',
      body: '<!-- pr-review-bot family=sol model=openai-codex/gpt-6.10-sol -->\n### 변경 요약\n새로운 값을 추가합니다.',
      comments: [{ path: 'demo.ts', line: 2, side: 'RIGHT', body: `**[P2]** ${finding.body}` }],
    },
  ]);
});

test('rejects base changes before inference and immediately before posting', async () => {
  for (const changedBaseAt of [2, 3]) {
    const f = fixture({ changedBaseAt });
    await assert.rejects(review(options, f.io), /PR changed during review/);
    assert.equal(f.counts().modelCalls, changedBaseAt === 2 ? 0 : 2);
    assert.deepEqual(f.posts, []);
  }
});

test('deduplicates paginated reviews for the same bot, head and family only, including just before posting', async () => {
  const existing = {
    user: { id: BOT_ID },
    commit_id: head,
    state: 'COMMENTED',
    body: '<!-- astra-review family=sol model=openai-codex/gpt-6.9-sol -->\n### 변경 요약',
  };
  const ignored = [
    { ...existing, commit_id: changed },
    { ...existing, state: 'PENDING' },
    { ...existing, body: existing.body.replace('family=sol', 'family=astra') },
  ];
  const f = fixture({ reviews: [ignored, [existing]] });
  assert.deepEqual(await review(options, f.io), {
    repository: repo,
    pr: 42,
    head,
    family: 'sol',
    model: 'openai-codex/gpt-6.9-sol',
    skipped: 'already_published',
  });
  assert.deepEqual(f.counts(), { diffReads: 0, modelCalls: 0 });
  const late = fixture({ reviews: [ignored], lateReviews: [ignored, [existing]] });
  const result = await review(options, late.io);
  assert.equal(result?.model, 'openai-codex/gpt-6.10-sol');
  assert.equal(result?.url, undefined);
  assert.deepEqual(late.posts, []);
});
