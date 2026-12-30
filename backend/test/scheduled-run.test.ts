import assert from 'node:assert/strict';
import test from 'node:test';

import Anthropic from '@anthropic-ai/sdk';

import { ClaudeCaller } from '../src/claude.js';
import type { Db } from '../src/db.js';
import type { HubTool } from '../src/hub.js';
import { Attempts, runAndStore } from '../src/scheduled-run.js';

const NOW = new Date('2026-11-22T11:30:00Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

test('failures that cost nothing do not use up the period, but wait longer each time (#112)', () => {
  const attempts = new Attempts();
  let minute = 0;
  for (const wait of [5, 10, 20, 40, 80, 160, 320, 360, 360]) {
    assert.equal(attempts.due('w', later(minute)), true);
    attempts.record('w', 'unreachable', later(minute));
    assert.equal(attempts.due('w', later(minute + wait - 1)), false);
    minute += wait;
  }
  assert.equal(attempts.due('w', later(minute)), true);
  // The period still has its three paid attempts.
  for (let i = 0; i < 3; i++) {
    assert.equal(attempts.due('w', later(minute)), true);
    attempts.record('w', 'failed', later(minute));
  }
  assert.equal(attempts.due('w', later(minute + 10_000)), false);
  assert.equal(attempts.due('another', NOW), true);
});

test('a period without new records is read again after three hours and keeps its attempts (#165)', () => {
  const attempts = new Attempts();
  for (let i = 0; i < 5; i++) {
    assert.equal(attempts.due('d', later(i * 180)), true);
    attempts.record('d', 'nothing-new', later(i * 180));
    assert.equal(attempts.due('d', later(i * 180 + 179)), false);
  }
});

test('a stored text ends the period, two unusable answers do, and a pause or a spent budget does not (#112)', () => {
  const left = (...results: Parameters<Attempts['record']>[1][]) => {
    const attempts = new Attempts();
    for (const result of results) attempts.record('w', result, NOW);
    return attempts.due('w', NOW);
  };
  assert.equal(left('created'), false);
  assert.equal(left('exists'), false);
  assert.equal(left('unfinished'), true);
  assert.equal(left('unfinished', 'empty'), false);
  assert.equal(left('budget', 'budget', 'budget', 'budget'), true);
  assert.equal(left('paused', 'paused', 'paused', 'paused'), true);
});

test('only a failure without any answer, timeout or permanent refusal counts as free (#112)', async () => {
  const api = (status: number) => Anthropic.APIError.generate(status, { error: { message: 'x' } }, 'x', new Headers());
  const tool: HubTool = { name: 'x__list_things', app: 'x', tool: 'list_things', description: '', inputSchema: {}, scope: 'x:read', annotations: { readOnlyHint: true, destructiveHint: false } };
  const paid = { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't', name: tool.name, input: {} }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } } as unknown as Anthropic.Message;
  const db: Db = { query: async <R>() => ({ rows: [] as R[] }) };
  const run = (steps: (Error | Anthropic.Message)[], exists = async () => false) => {
    const create = async () => {
      const next = steps.shift()!;
      if (next instanceof Error) throw next;
      return next;
    };
    const caller = new ClaudeCaller({ client: { messages: { create } }, db, monthlyTokenLimit: 1000, log: () => {} });
    const hub = { list: () => [tool], get: () => tool, call: async () => [] };
    return runAndStore({ db, caller, model: 'm', log: () => {} }, { label: 'x', period: 'week', hub, exists, request: () => ({ system: '', prompt: '' }), context: { app: null, page: 'x', client: 'x' }, store: async () => {} }, NOW);
  };
  const lost = () => new Anthropic.APIConnectionError({ message: 'x' });
  for (const err of [lost(), api(429), api(500), api(529)]) assert.equal(await run([err]), 'unreachable', err.message);
  for (const err of [new Anthropic.APIConnectionTimeoutError(), api(400), api(401)]) assert.equal(await run([err]), 'failed', err.message);
  assert.equal(await run([paid, lost()]), 'failed', 'the first request was paid');
  assert.equal(await run([], () => Promise.reject(new Error('db down'))), 'unreachable');
});
