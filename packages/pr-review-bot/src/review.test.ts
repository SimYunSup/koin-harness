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
const targetRef = `repos/${repo}/git/ref/heads/release/v1`;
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
  diff = patch,
  filePages,
  metadata = { changed_files: 1, additions: 1, deletions: 0 },
  answer,
}: {
  canonical?: string;
  visibility?: string;
  expectedPrHead?: string;
  changedBaseAt?: number;
  verdict?: string;
  findings?: unknown[];
  reviews?: unknown[][];
  lateReviews?: unknown[][];
  diff?: string;
  filePages?: unknown[][];
  metadata?: { changed_files?: number; additions?: number; deletions?: number };
  answer?: (part: string, index: number) => unknown;
} = {}) {
  let prReads = 0;
  let reviewReads = 0;
  let diffReads = 0;
  let modelCalls = 0;
  let inputFile: string | undefined;
  const posts: Record<string, unknown>[] = [];
  const reviewed: string[] = [];
  const io: ReviewIO = {
    repos,
    async gh(args) {
      if (args[0] === 'user') return JSON.stringify({ id: BOT_ID, login: 'test-bot' });
      if (args[0] === `repos/${repo}`) return JSON.stringify({ id: 10, full_name: canonical, visibility });
      if (args[0] === targetRef) return JSON.stringify({ object: { sha: base } });
      if (args[0] === endpoint) {
        prReads++;
        return JSON.stringify({
          state: 'open',
          draft: false,
          ...metadata,
          user: { id: BOT_ID + 1 },
          head: { sha: expectedPrHead },
          base: { ref: 'release/v1', sha: prReads === changedBaseAt ? changed : base, repo: { id: 10 } },
        });
      }
      if (args[0] === '--paginate' && args[1] === '--slurp' && args[2] === `${endpoint}/reviews?per_page=100`) {
        return JSON.stringify(++reviewReads === 1 ? reviews : lateReviews);
      }
      if (args.includes('Accept: application/vnd.github.diff')) {
        diffReads++;
        if (filePages)
          throw Object.assign(new Error('Diff too large'), { stderr: 'gh: diff exceeded maximum size (HTTP 406)' });
        return diff;
      }
      if (
        args[0] === '--paginate' &&
        args[1] === '--slurp' &&
        args[2] === `${endpoint}/files?per_page=100` &&
        filePages
      )
        return JSON.stringify(filePages);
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
      const text = await readFile(inputFile, 'utf8');
      const part = text.slice(text.indexOf('\nDIFF\n') + 6);
      reviewed.push(part);
      if (answer) return JSON.stringify(answer(part, reviewed.length - 1));
      assert.ok(text.endsWith(`DIFF\n${diff}`));
      return JSON.stringify({ ...modelResult, verdict, findings });
    },
  };
  return { io, posts, reviewed, counts: () => ({ diffReads, modelCalls }), inputFile: () => inputFile };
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

const largeFile = (path: string, line: number) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -${line} +${line} @@\n-before\n+${'가'.repeat(96_000)}\n`;
const large = largeFile('one.ts', 12) + largeFile('two.ts', 42);
const metadata = { changed_files: 2, additions: 2, deletions: 2 };
const cleanPart = { verdict: 'clean', summary: '입력 처리 방식을 변경합니다.', findings: [] };
const secondPart = { ...modelResult, findings: [{ ...finding, path: 'two.ts', line: 42 }] };

test('large PRs cover every file, validate local anchors and post only one review for the pinned head', async () => {
  const mixed = fixture({ diff: large, metadata, answer: (_, i) => (i === 0 ? cleanPart : secondPart) });
  await review(options, mixed.io);
  assert.deepEqual(mixed.reviewed, [largeFile('one.ts', 12), largeFile('two.ts', 42)]);
  assert.equal(mixed.posts.length, 1);
  const posted = mixed.posts[0];
  assert.ok(typeof posted.body === 'string');
  assert.equal(posted.event, 'COMMENT');
  assert.equal(posted.commit_id, head);
  assert.match(posted.body, /2개 구간/);
  assert.ok(posted.body.includes(cleanPart.summary) && posted.body.includes(secondPart.summary));
  assert.deepEqual(posted.comments, [{ path: 'two.ts', line: 42, side: 'RIGHT', body: `**[P2]** ${finding.body}` }]);
  const clean = fixture({ diff: large, metadata, answer: () => cleanPart });
  await review(options, clean.io);
  assert.deepEqual(clean.reviewed, mixed.reviewed);
  assert.deepEqual(
    clean.posts.map((p) => p.event),
    ['APPROVE'],
  );
  const crossPart = fixture({ diff: large, metadata, answer: () => secondPart });
  await assert.rejects(review(options, crossPart.io), /inline anchor/);
  assert.deepEqual(crossPart.posts, []);
});

test('a stale PR snapshot cannot bring already merged files into review or publish after a live base move', async () => {
  for (const moveBeforePost of [false, true]) {
    const f = fixture({ diff: large, metadata, answer: () => secondPart });
    const gh = f.io.gh;
    let reads = 0;
    f.io.gh = async (args) => {
      if (args[0] === targetRef) {
        const tip = ++reads === 3 && moveBeforePost ? 'd'.repeat(40) : changed;
        return JSON.stringify({ object: { sha: tip } });
      }
      if (args[0] === `repos/${repo}/compare/${changed}...${head}?per_page=1`)
        return JSON.stringify({
          merge_base_commit: { sha: changed },
          files: [
            { filename: 'two.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -42 +42 @@\n-old\n+new' },
          ],
        });
      return gh(args);
    };
    if (moveBeforePost) {
      await assert.rejects(review(options, f.io), /changed during review/);
      assert.deepEqual(f.posts, []);
    } else {
      await review(options, f.io);
      assert.deepEqual(f.posts[0].comments, [
        { path: 'two.ts', line: 42, side: 'RIGHT', body: `**[P2]** ${finding.body}` },
      ]);
    }
    assert.deepEqual(f.reviewed, [
      'diff --git a/two.ts b/two.ts\n--- a/two.ts\n+++ b/two.ts\n@@ -42 +42 @@\n-old\n+new\n',
    ]);
  }
});

test('a capped comparison can use the full PR diff only when both merge bases match', async () => {
  for (const sameMergeBase of [true, false]) {
    const f = fixture();
    const gh = f.io.gh;
    f.io.gh = async (args) => {
      if (args[0] === targetRef) return JSON.stringify({ object: { sha: changed } });
      if (args[0] === `repos/${repo}/compare/${changed}...${head}?per_page=1`)
        return JSON.stringify({ merge_base_commit: { sha: changed }, files: Array(300).fill({}) });
      if (args[0] === `repos/${repo}/compare/${base}...${head}?per_page=1`)
        return JSON.stringify({ merge_base_commit: { sha: sameMergeBase ? changed : base } });
      return gh(args);
    };
    if (sameMergeBase) {
      await review(options, f.io);
      assert.equal(f.posts[0].event, 'COMMENT');
    } else {
      await assert.rejects(review(options, f.io), /truncated/);
      assert.deepEqual(f.reviewed, []);
      assert.deepEqual(f.posts, []);
    }
  }
});

test('the review cap prioritizes critical findings from later parts and discloses the total', async () => {
  const first = `diff --git a/one.ts b/one.ts\n--- /dev/null\n+++ b/one.ts\n@@ -0,0 +1,12 @@\n${('+' + 'a'.repeat(8000) + '\n').repeat(12)}`;
  const f = fixture({
    diff: first + largeFile('two.ts', 42),
    metadata: { changed_files: 2, additions: 13, deletions: 1 },
    answer: (_, i) => ({
      ...modelResult,
      findings: i
        ? [{ ...finding, severity: 'P1', path: 'two.ts', line: 42 }]
        : Array.from({ length: 12 }, (_, j) => ({ ...finding, path: 'one.ts', line: j + 1, severity: 'P3' })),
    }),
  });
  await review(options, f.io);
  const { comments, body } = f.posts[0];
  assert.ok(Array.isArray(comments) && typeof body === 'string');
  assert.equal(comments.length, 12);
  assert.deepEqual(comments[0], { path: 'two.ts', line: 42, side: 'RIGHT', body: `**[P1]** ${finding.body}` });
  assert.match(body, /13건 중/);
});

test('one incomplete, failed or stale part prevents partial publication', async () => {
  const unsure = fixture({
    diff: large,
    metadata,
    answer: (_, i) => (i ? { ...cleanPart, verdict: 'inconclusive' } : cleanPart),
  });
  const verdict = await review(options, unsure.io);
  assert.ok(verdict && 'verdict' in verdict && verdict.verdict === 'inconclusive');
  assert.deepEqual(unsure.posts, []);
  const failed = fixture({
    diff: large,
    metadata,
    answer: (_, i) => {
      if (i) throw new Error('provider unavailable');
      return { ...modelResult, findings: [{ ...finding, path: 'one.ts', line: 12 }] };
    },
  });
  await assert.rejects(review(options, failed.io), /provider unavailable/);
  assert.deepEqual(failed.posts, []);
  const stale = fixture({ diff: large, metadata, changedBaseAt: 3, answer: () => cleanPart });
  await assert.rejects(review(options, stale.io), /changed during review/);
  assert.deepEqual(stale.posts, []);
  assert.equal(stale.reviewed.length, 1);
  for (const incomplete of [{ changed_files: 3 }, { additions: 3 }, { deletions: 3 }]) {
    const partial = fixture({ diff: large, metadata: { ...metadata, ...incomplete }, answer: () => cleanPart });
    await assert.rejects(review(options, partial.io), /Incomplete pull request diff/);
    assert.deepEqual(partial.posts, []);
    assert.deepEqual(partial.reviewed, []);
  }
});

test('a GitHub 406 uses all paginated file patches and cannot approve missing text', async () => {
  const removed = { filename: 'old.ts', status: 'removed', patch: '@@ -1 +0,0 @@\n-deleted' };
  const renamed = {
    filename: 'two.ts',
    previous_filename: 'two-old.ts',
    status: 'renamed',
    patch: '@@ -42 +42 @@\n-old\n+new',
  };
  const counts = { changed_files: 2, additions: 1, deletions: 2 };
  const f = fixture({ filePages: [[removed], [renamed]], metadata: counts, answer: () => secondPart });
  await review(options, f.io);
  assert.match(f.reviewed[0], /--- a\/old.ts\n\+\+\+ \/dev\/null/);
  assert.match(f.reviewed[0], /--- a\/two-old.ts\n\+\+\+ b\/two.ts/);
  assert.equal(f.posts.length, 1);
  const omitted = fixture({
    filePages: [[removed], [{ ...renamed, patch: undefined }]],
    metadata: counts,
    answer: () => cleanPart,
  });
  await assert.rejects(review(options, omitted.io), /Missing or unsupported/);
  assert.deepEqual(omitted.posts, []);
});

test('a missing text patch is reconstructed from merge base and head, without losing a pure rename', async () => {
  const mergeBase = 'd'.repeat(40);
  const filePages = [
    [{ filename: 'new.ts', previous_filename: 'old.ts', status: 'renamed', additions: 0, deletions: 0 }],
    [{ filename: 'data/large file.ts', status: 'modified', additions: 1, deletions: 1 }],
  ];
  const f = fixture({
    filePages,
    metadata: { changed_files: 2, additions: 1, deletions: 1 },
    answer: () => ({
      ...modelResult,
      findings: [{ ...finding, path: 'data/large file.ts', line: 2 }],
    }),
  });
  const gh = f.io.gh;
  f.io.gh = async (args) => {
    if (args[0] === `repos/${repo}/compare/${base}...${head}?per_page=1`)
      return JSON.stringify({ merge_base_commit: { sha: mergeBase } });
    if (args[2] === `repos/${repo}/contents/data/large%20file.ts?ref=${mergeBase}`) return 'one\nold\n';
    if (args[2] === `repos/${repo}/contents/data/large%20file.ts?ref=${head}`) return 'one\nnew\n';
    return gh(args);
  };
  await review(options, f.io);
  assert.match(f.reviewed[0], /rename from old.ts\nrename to new.ts/);
  assert.match(f.reviewed[0], / one\n-old\n\+new/);
  assert.deepEqual(f.posts[0].comments, [
    { path: 'data/large file.ts', line: 2, side: 'RIGHT', body: `**[P2]** ${finding.body}` },
  ]);
});

test('a very large single hunk preserves the original line in the final comment', async () => {
  const diff = `diff --git a/big.ts b/big.ts\n--- /dev/null\n+++ b/big.ts\n@@ -0,0 +1,2500 @@\n${'+'.concat('x'.repeat(90), '\n').repeat(2499)}+last\n`;
  const f = fixture({
    diff,
    metadata: { changed_files: 1, additions: 2500, deletions: 0 },
    answer: (part) =>
      part.includes('+last\n') ? { ...modelResult, findings: [{ ...finding, path: 'big.ts', line: 2500 }] } : cleanPart,
  });
  await review(options, f.io);
  assert.ok(f.reviewed.every((part) => part.length <= 180_000));
  assert.deepEqual(f.posts[0].comments, [
    { path: 'big.ts', line: 2500, side: 'RIGHT', body: `**[P2]** ${finding.body}` },
  ]);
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
