import assert from 'node:assert/strict';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import test from 'node:test';

import { createPool } from '../src/db.js';

test('a lost idle connection is one error line without the message, and does not throw (#123)', async () => {
  const lines: string[] = [];
  const pool = createPool('postgres://x:y@127.0.0.1:1/x', { log: (line) => lines.push(line) });
  // node-postgres emits this for an idle client; without a listener emit() throws.
  pool.emit('error', Object.assign(new Error('terminating connection for user x'), { code: '57P01' }), undefined as never);
  assert.equal(lines.length, 1);
  const { time, ...line } = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.equal(typeof time, 'string');
  assert.deepEqual(line, { level: 'error', event: 'db_connection_lost', error: 'Error', code: '57P01' });
  await pool.end();
});

test('a database that accepts a connection but never answers fails after the timeout (#123)', async () => {
  const sockets: Socket[] = [];
  const silent = createServer((socket) => void sockets.push(socket.on('error', () => {}))).listen(0, '127.0.0.1');
  await new Promise((r) => silent.once('listening', r));
  const pool = createPool(`postgres://x:y@127.0.0.1:${(silent.address() as AddressInfo).port}/x`, { connectTimeoutMs: 100, log: () => {} });
  try {
    const started = Date.now();
    await assert.rejects(pool.query('select 1'), /timeout/i);
    assert.ok(Date.now() - started < 3_000);
  } finally {
    await pool.end();
    for (const socket of sockets) socket.destroy();
    silent.close();
  }
});
