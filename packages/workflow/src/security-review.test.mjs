import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareReview } from './security-review.mjs';

test('a runner change requires both process and evidence review; unknown adapters cannot silently pass', () => {
  const runner = 'packages/workflow/src/runner.mjs';
  const unknown = 'packages/web/src/new-adapter.mjs';
  const publisher = 'packages/web/ops/publish-issues.py';
  const result = prepareReview([runner, unknown, publisher, 'packages/autofix/src/verify.mjs', 'README.md']);
  assert.deepEqual(
    result.review.map(({ surface, files }) => [surface, files]),
    [
      ['child-process', [runner, publisher]],
      ['evidence', [runner]],
      ['publication', [publisher]],
    ],
  );
  assert.deepEqual(result.uncovered, [unknown]);
});
