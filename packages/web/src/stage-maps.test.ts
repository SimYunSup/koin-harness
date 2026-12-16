import assert from 'node:assert/strict';
import { createCipheriv, generateKeyPairSync, publicEncrypt, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { resolveFrames } from './stage-maps.ts';
import { DEPLOYED_STAGE } from './web-explore-policy.ts';

const sha = 'a'.repeat(40);
const path = '/assets/index-a_bc.js';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
const key = randomBytes(32);
const iv = randomBytes(12);
const cipher = createCipheriv('aes-256-gcm', key, iv);
cipher.setAAD(Buffer.from(`${sha}\n${path}`));
const map = {
  version: 3,
  sources: ['../../src/routes/timetable.tsx', '../../node_modules/react/index.js'],
  names: [],
  mappings: ';CAEI,KCFF',
};
const ciphertext = Buffer.concat([cipher.update(gzipSync(JSON.stringify(map))), cipher.final()]);
const encrypted = Buffer.concat([
  publicEncrypt({ key: publicKey, oaepHash: 'sha256' }, key),
  iv,
  cipher.getAuthTag(),
  ciphertext,
]);

function input(asset = path, revision: string | null = sha) {
  const frames = [2, 6, 7].map((column) => ({ location: `${asset}:2:${column}` }));
  return { environment: 'stage', target: DEPLOYED_STAGE, appSha: revision, candidates: [{ errors: [{ frames }] }] };
}

test('resolves multiple one-based positions once and suppresses vendor sources', async () => {
  const report = input();
  let requests = 0;
  const count = await resolveFrames(report, privateKey, async (url, options) => {
    requests++;
    assert.equal(url, `${DEPLOYED_STAGE}${path}.kmap`);
    assert.equal(options?.redirect, 'error');
    return new Response(encrypted);
  });
  assert.equal(count, 2);
  assert.equal(requests, 1);
  assert.deepEqual(report.candidates[0].errors[0].frames, [
    { location: `${path}:2:2`, original: 'apps/web/src/routes/timetable.tsx:3:5' },
    { location: `${path}:2:6`, original: 'apps/web/src/routes/timetable.tsx:3:5' },
    { location: `${path}:2:7` },
  ]);
});

test('never substitutes maps from a different release, asset or unauthenticated ciphertext', async () => {
  for (const report of [input(path, 'b'.repeat(40)), input('/assets/other.js'), input()]) {
    const before = structuredClone(report);
    const bytes = Buffer.from(encrypted);
    if (report.appSha === sha && report.candidates[0].errors[0].frames[0].location.startsWith(path)) bytes[401] ^= 1;
    assert.equal(await resolveFrames(report, privateKey, async () => new Response(bytes)), 0);
    assert.deepEqual(report, before);
  }
  let calls = 0;
  for (const report of [input(path, null), input('https://example.org/evil.js'), input('/assets/../other.js')]) {
    await resolveFrames(report, privateKey, async () => {
      calls++;
      return new Response(encrypted);
    });
  }
  assert.equal(calls, 0);
});
