import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { REQUEST_CHECKS, REQUEST_SCOPE, requestRegressionPath, requestSourcePath } from './common.mjs';
import { requestToolScope } from './executor-model.mjs';

// The Slack request Worker (BCSD_united apps/error-automation) and this executor must agree on scope,
// checks and path policy. The Worker side is loaded from KOIN_CHECKOUT when it is set.
const koin = process.env.KOIN_CHECKOUT;
let worker;
if (koin) {
  const platform =
    'data:text/javascript,' +
    encodeURIComponent('export class DurableObject { constructor(ctx,env) { this.ctx=ctx; this.env=env; } }');
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'cloudflare:workers') return { url: platform, shortCircuit: true };
      if (
        specifier.startsWith('./') &&
        context.parentURL?.includes('/apps/error-automation/src/') &&
        !specifier.endsWith('.ts')
      )
        return nextResolve(`${specifier}.ts`, context);
      return nextResolve(specifier, context);
    },
  });
  worker = await import(pathToFileURL(join(koin, 'apps/error-automation/src/request.ts')).href);
}
const needsKoin = { skip: !koin && 'set KOIN_CHECKOUT to a BCSD_united checkout' };

test('Worker and executor share the request scope and check list', needsKoin, () => {
  assert.deepEqual(worker.REQUEST_SCOPE, REQUEST_SCOPE);
  assert.deepEqual(worker.REQUEST_CHECKS, REQUEST_CHECKS);
});

test('request model tools cannot touch credentials or automation', () => {
  const scope = requestToolScope(REQUEST_SCOPE);
  assert.equal(scope.readable('request-input/request.json'), true);
  for (const name of [
    'apps/b-bot/.dev.vars',
    'apps/b-bot/package.json',
    'apps/b-bot/wrangler.jsonc',
    'apps/error-automation/src/index.ts',
    'scripts/autofix/executor.mjs',
  ])
    assert.equal(scope.writable(name), false, name);
  assert.equal(scope.readable('apps/b-bot/.dev.vars'), false);
});

test('request regressions use existing discovered test locations and retain source/test/docs policy', () => {
  const scope = requestToolScope(REQUEST_SCOPE);
  const regression = [
    'apps/web/test/photo.test.ts',
    'apps/api/tests/photo.test.ts',
    'apps/api/src/photo.test.ts',
    'apps/b-bot/test/slack/photo.test.ts',
    'packages/b-bot-ai/test/photo.test.ts',
  ];
  const notRegression = [
    'apps/web/src/photo.test.ts',
    'apps/web/test/nested/photo.test.ts',
    'apps/b-bot/src/photo.test.ts',
    'packages/b-bot-database/test/photo.test.ts',
  ];
  const source = [
    'apps/b-bot/src/photo.ts',
    'packages/telemetry/src/photo.ts',
    'apps/b-bot/test/photo.ts',
    'apps/b-bot/README.md',
  ];
  for (const path of regression) {
    assert.equal(scope.writable(path), true, path);
    assert.equal(requestRegressionPath(path), true, path);
  }
  for (const path of notRegression) assert.equal(requestRegressionPath(path), false, path);
  for (const path of source) assert.equal(scope.writable(path), true, path);
});

test('Worker and executor classify request paths identically', needsKoin, () => {
  for (const path of [
    'apps/web/test/photo.test.ts',
    'apps/api/tests/photo.test.ts',
    'apps/api/src/photo.test.ts',
    'apps/b-bot/test/slack/photo.test.ts',
    'packages/b-bot-ai/test/photo.test.ts',
    'apps/web/src/photo.test.ts',
    'apps/web/test/nested/photo.test.ts',
    'apps/b-bot/src/photo.test.ts',
    'packages/b-bot-database/test/photo.test.ts',
  ])
    assert.equal(worker.requestRegressionPath(path), requestRegressionPath(path), path);
  for (const path of [
    'apps/b-bot/src/photo.ts',
    'packages/telemetry/src/photo.ts',
    'apps/b-bot/test/photo.ts',
    'apps/b-bot/README.md',
  ])
    assert.equal(worker.requestSourcePath(path), requestSourcePath(path), path);
});
