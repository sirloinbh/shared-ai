import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db.js';

const TOKEN = 'usage-token-for-the-admin-console-0123456789';

async function start(withToken = true) {
  const queries: { text: string; values: unknown[] }[] = [];
  const db: Db = {
    query: async <R>(text: string, values: unknown[] = []) => {
      queries.push({ text, values });
      return { rows: [{ user_id: 'u2', total: '900' }, { user_id: 'u1', total: '120' }] as R[] };
    },
  };
  const server = createApp({ ping: async () => {}, apps: () => [], ...(withToken ? { internalUsage: { db, token: TOKEN, now: () => new Date('2026-12-16T03:00:00Z') } } : {}) }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, queries, close: () => void (server.closeAllConnections(), server.close()) };
}

test('the month and each user\'s tokens are answered to the right token', async () => {
  const s = await start();
  try {
    const res = await fetch(`${s.base}/api/internal/usage`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { month: '2026-12', users: [{ userId: 'u2', tokens: 900 }, { userId: 'u1', tokens: 120 }] });
    assert.deepEqual(s.queries[0]!.values, [new Date('2026-12-01T00:00:00Z')]);
  } finally {
    s.close();
  }
});

test('no token, a wrong token, a browser and the public proxy path are refused before any query', async () => {
  const s = await start();
  try {
    assert.equal((await fetch(`${s.base}/api/internal/usage`)).status, 401);
    assert.equal((await fetch(`${s.base}/api/internal/usage`, { headers: { authorization: 'Bearer wrong-token-wrong-token-wrong-token-1' } })).status, 401);
    assert.equal((await fetch(`${s.base}/api/internal/usage`, { headers: { authorization: `Bearer ${TOKEN}`, origin: 'https://x.daysofme.com' } })).status, 403);
    assert.equal((await fetch(`${s.base}/api/internal/usage`, { headers: { authorization: `Bearer ${TOKEN}`, 'x-forwarded-for': '203.0.113.9' } })).status, 403);
    assert.equal(s.queries.length, 0);
  } finally {
    s.close();
  }
});

test('without a token the route does not exist, and a bad AI_USAGE_TOKEN stops the start', async () => {
  const s = await start(false);
  try {
    assert.equal((await fetch(`${s.base}/api/internal/usage`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404);
  } finally {
    s.close();
  }
  const env = { AI_TOOLS_SIGNING_KEY: 'k', DATABASE_URL: 'postgres://x', AI_MONTHLY_TOKEN_LIMIT: '10' };
  assert.equal(loadConfig(env).usageToken, undefined);
  assert.equal(loadConfig({ ...env, AI_USAGE_TOKEN: TOKEN }).usageToken, TOKEN);
  assert.throws(() => loadConfig({ ...env, AI_USAGE_TOKEN: 'short' }), /AI_USAGE_TOKEN/);
});
