import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyReplay, relevantResponsePath, safeReplayPath } from './provider-replay.ts';
import type { ReplayEvidence, ReplayObservation } from './provider-replay.ts';

const evidence: ReplayEvidence = {
  path: '/store/164',
  method: 'GET',
  status: 404,
  message: '존재하지 않는 상점입니다. shopId: 164',
  frames: [],
  at: 1234,
};
const observed: ReplayObservation = {
  path: '/store/164',
  documentStatus: 200,
  apiStatuses: [404],
  messages: ['존재하지 않는 상점입니다. shopId: 164'],
  renderedError: true,
  notFound: false,
  blocked: false,
};

test('only exact anonymous public GET views can be replayed', () => {
  for (const path of [
    '/',
    '/store',
    '/store/164',
    '/store/2/reviews',
    '/room',
    '/room/123',
    '/articles/13532',
    '/timetable',
    '/auth',
    '/cafeteria',
  ]) {
    assert.equal(safeReplayPath(path, 'GET'), true, path);
    assert.equal(safeReplayPath(path, null), true, path);
    assert.equal(safeReplayPath(path, 'POST'), false, path);
    assert.equal(safeReplayPath(path, 'HEAD'), false, path);
  }
  for (const path of [
    null,
    '',
    '//evil.test',
    'https://stage.koreatech.in/store/164',
    '/store/164?token=secret',
    '/store/164#reviews',
    '/store/%31%36%34',
    '/store/0',
    '/store/00164',
    '/store/:id',
    '/store/secret',
    '/store/164/edit',
    '/room/123/participants',
    '/articles/search',
    '/order/result/:paymentId',
    '/api/shops/164',
    '/auth/signup',
    '/auth/findpw/token',
    '/store/164/',
    '/store/9999999999',
    '/store/164/../auth',
    '/store/164%2freviews',
    '/store/164%252fedit',
    '/store/164;jsessionid=secret',
    '/\\evil.test',
  ])
    assert.equal(safeReplayPath(path, 'GET'), false, String(path));
  assert.equal(safeReplayPath('/room/123', undefined), false);
});

test('public bus views can be revisited but a private QR or chat URL cannot', () => {
  assert.equal(safeReplayPath('/bus/route', null), true);
  assert.equal(safeReplayPath('/bus/shuttle', 'GET'), true);
  assert.equal(safeReplayPath('/bus/qr', 'GET'), false);
  assert.equal(safeReplayPath('/chat', 'GET'), false);
  assert.equal(safeReplayPath('/clubs/12', 'GET'), true);
});

test('only responses for the chosen public view can substantiate its status', () => {
  assert.equal(relevantResponsePath('/store/164', '/api/shops/164'), true);
  assert.equal(relevantResponsePath('/store/164', '/api/shops/165'), false);
  assert.equal(relevantResponsePath('/store/164', '/api/shops/164/reviews'), false);
  assert.equal(relevantResponsePath('/store/2/reviews', '/api/shops/2/reviews'), true);
  assert.equal(relevantResponsePath('/articles/13532', '/api/v2/articles/13532'), true);
  assert.equal(relevantResponsePath('/room/123', '/api/lands/123'), true);
  assert.equal(relevantResponsePath('/room', '/api/lands'), true);
  assert.equal(relevantResponsePath('/room/123', '/api/lands/123/owner'), false);
  assert.equal(relevantResponsePath('/store/164', '/api/shops/164?private=1'), false);
});

test('reproduction requires independently matched related HTTP status and original error', () => {
  const match = classifyReplay(evidence, observed);
  assert.equal(match.status, 'reproduced');
  assert.match(match.summary, /Stage \/store\/164.*문서 HTTP 200; 관련 API HTTP 404.*원문 오류 일치.*오류 화면 확인/);
  assert.equal(classifyReplay(evidence, { ...observed, messages: [] }).status, 'inconclusive');
  assert.equal(classifyReplay(evidence, { ...observed, apiStatuses: [500] }).status, 'inconclusive');
  assert.equal(classifyReplay(evidence, { ...observed, path: '/auth' }).status, 'inconclusive');
  assert.equal(classifyReplay(evidence, { ...observed, blocked: true }).status, 'inconclusive');
});

test('unrelated 404, generic error boundary or status alone cannot reproduce a provider exception', () => {
  assert.equal(
    classifyReplay(evidence, { ...observed, apiStatuses: [], messages: [], renderedError: false }).status,
    'not-reproduced',
  );
  assert.equal(
    classifyReplay(evidence, { ...observed, apiStatuses: [], messages: [], notFound: true }).status,
    'inconclusive',
  );
  assert.equal(
    classifyReplay(evidence, { ...observed, apiStatuses: [404], messages: ['다른 상점 오류'] }).status,
    'inconclusive',
  );
  const result = classifyReplay(evidence, { ...observed, messages: ['사용자 이메일: secret@example.org'] });
  assert.equal(result.summary.includes('secret@example.org'), false);
  assert.equal(result.summary.includes(evidence.message), false);
});

test('unknown original HTTP status only relies on exact observed exception, never status alone', () => {
  assert.equal(classifyReplay({ ...evidence, status: null }, observed).status, 'reproduced');
  assert.equal(classifyReplay({ ...evidence, status: null }, { ...observed, messages: [] }).status, 'inconclusive');
});
