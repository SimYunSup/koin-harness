import assert from 'node:assert/strict';
import test from 'node:test';
import { expectedBlocks, matchesBlocks, publicFailures } from './web-scenario.ts';

test('a healthy home redirect cannot stand in for the requested screen', () => {
  const visit = {
    state: {
      ready: true,
      hydrated: true,
      url: 'http://localhost:3000/',
      title: '',
      notFound: false,
      errorBoundaries: [],
    },
    record: { documentStatus: 200, exceptions: [], consoleErrors: [], failedRequests: [] },
  };
  assert.deepEqual(publicFailures({ path: '/profile' }, 'http://localhost:3000', visit), [
    'requested screen redirected to home; target screen was not verified',
  ]);
  assert.deepEqual(publicFailures({ path: '/' }, 'http://localhost:3000', visit), []);
});

test('switching meal requires the new menu, not the previous menu in the same cafeteria', () => {
  const date = '2026-12-03';
  const response = {
    status: 200,
    body: [
      { date, type: 'BREAKFAST', place: 'A코너', menu: ['죽'] },
      { date, type: 'LUNCH', place: 'A코너', menu: ['비빔밥'] },
      { date, type: 'DINNER', place: 'A코너', menu: ['미운영'] },
    ],
  };
  const breakfast = expectedBlocks(response, 'BREAKFAST', date);
  const area = { blocks: breakfast, boxChildren: 1 };
  assert.equal(matchesBlocks(area, breakfast), true);
  assert.equal(matchesBlocks(area, expectedBlocks(response, 'LUNCH', date)), false);
  const empty = expectedBlocks(response, 'DINNER', date);
  assert.equal(matchesBlocks({ blocks: [], boxChildren: 0 }, empty), true);
  assert.equal(matchesBlocks(null, empty), false);
  assert.equal(matchesBlocks({ blocks: [], boxChildren: 1 }, empty), false);
  assert.throws(() => expectedBlocks(response, 'LUNCH', '2026-12-04'), /different date/);
  assert.throws(() => expectedBlocks({ status: 500, body: [] }, 'LUNCH', date), /successful/);
  assert.throws(() => expectedBlocks({ status: 200, body: {} }, 'LUNCH', date), /array/);
});
