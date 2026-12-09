import assert from 'node:assert/strict';
import test from 'node:test';
import { screenChildEnv } from './web-screen-auth.mjs';

test('browser and dev server receive runtime settings, not ambient tokens or injected runtime options', () => {
  const env = screenChildEnv({
    Path: 'tools',
    TEMP: 'temp',
    LANG: 'ko_KR.UTF-8',
    AUTOFIX_OFFLINE_SMOKE: '1',
    GH_TOKEN: 'private',
    MAESTRO_USER_PASSWORD: 'private',
    FUTURE_PROVIDER_SECRET: 'private',
    NODE_OPTIONS: 'injected',
  });
  assert.deepEqual(env, { Path: 'tools', TEMP: 'temp', LANG: 'ko_KR.UTF-8', AUTOFIX_OFFLINE_SMOKE: '1' });
});
