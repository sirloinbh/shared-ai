import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

async function serve(app: ReturnType<typeof createApp>, run: (base: string) => Promise<void>) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}

test('health answers 200 with the apps that answer, or 503 when the database is down', async () => {
  await serve(createApp({ ping: async () => {}, apps: () => ['workout-memo'] }), async (base) => {
    const r = await fetch(`${base}/api/health`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { status: 'ok', apps: ['workout-memo'] });
    assert.equal((await fetch(`${base}/internal/tools`)).status, 404);
  });
  await serve(createApp({ ping: () => Promise.reject(new Error('down')), apps: () => [] }), async (base) => {
    assert.equal((await fetch(`${base}/api/health`)).status, 503);
  });
});

test('AI_PLAN_TOKEN_LIMITS is a list of plan:tokens and a typo stops the start (#34)', () => {
  const env = { AI_TOOLS_SIGNING_KEY: 'k', DATABASE_URL: 'postgres://x', AI_MONTHLY_TOKEN_LIMIT: '5000000' };
  assert.deepEqual(loadConfig(env).planTokenLimits, {});
  assert.deepEqual(loadConfig({ ...env, AI_PLAN_TOKEN_LIMITS: 'free:200000, plus:1000000' }).planTokenLimits, { free: 200000, plus: 1000000 });
  for (const bad of ['free', 'free:0', 'free:abc', 'Free:5', 'free:5;plus:6']) assert.throws(() => loadConfig({ ...env, AI_PLAN_TOKEN_LIMITS: bad }), /AI_PLAN_TOKEN_LIMITS/);
});

test('the config needs the signing key, the database, and a positive monthly token limit', () => {
  const env = { AI_TOOLS_SIGNING_KEY: 'k', DATABASE_URL: 'postgres://x', AI_MONTHLY_TOKEN_LIMIT: '5000000' };
  const config = loadConfig(env);
  assert.equal(config.monthlyTokenLimit, 5_000_000);
  assert.equal(config.port, 3111);
  assert.equal(config.refreshMs, 180_000);
  assert.equal(config.owner, 'owner');
  assert.equal(config.anthropicApiKey, undefined);
  assert.throws(() => loadConfig({ ...env, AI_MONTHLY_TOKEN_LIMIT: '' }), /AI_MONTHLY_TOKEN_LIMIT is not set/);
  assert.throws(() => loadConfig({ ...env, AI_MONTHLY_TOKEN_LIMIT: '-1' }), /positive whole number/);
  assert.throws(() => loadConfig({ ...env, AI_TOOLS_SIGNING_KEY: '' }), /AI_TOOLS_SIGNING_KEY/);
});

test('AI_OPEN_TO_USERS is off unless it says true (#107)', () => {
  const env = { DATABASE_URL: 'postgres://x', AI_TOOLS_SIGNING_KEY: 'k', AI_MONTHLY_TOKEN_LIMIT: '1', AI_TOOL_APPS: 'a=http://a' };
  assert.equal(loadConfig(env).openToUsers, false);
  assert.equal(loadConfig({ ...env, AI_OPEN_TO_USERS: 'false' }).openToUsers, false);
  assert.equal(loadConfig({ ...env, AI_OPEN_TO_USERS: ' TRUE ' }).openToUsers, true);
  assert.equal(loadConfig({ ...env, AI_OPEN_TO_USERS: '1' }).openToUsers, false);
});
