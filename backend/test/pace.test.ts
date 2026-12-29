import assert from 'node:assert/strict';
import test from 'node:test';

import Anthropic from '@anthropic-ai/sdk';

import { BudgetExceededError, ClaudeCaller, type MessagesClient, limitMessage } from '../src/claude.js';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db.js';
import { costUsd, currentPace, cycleBounds, paceOf, priceOf, PRICES, spentSince } from '../src/pace.js';

type Usage = { model: string; input: number; output: number; cacheRead: number; cacheWrite: number; at: Date };

/** ai_usage in memory: the per-model sum of pace.ts and the insert of usage.ts. */
function fakeDb(rows: Usage[], now: () => Date = () => new Date()): Db {
  return {
    query: async <R>(text: string, values: unknown[] = []) => {
      if (/^\s*insert into ai_usage/i.test(text)) {
        rows.push({ model: String(values[3]), input: Number(values[4]), output: Number(values[5]), cacheRead: Number(values[6]), cacheWrite: Number(values[7]), at: now() });
        return { rows: [] as R[] };
      }
      if (/group by model/.test(text)) {
        const since = values[0] as Date;
        const byModel = new Map<string, Usage>();
        for (const r of rows.filter((x) => x.at >= since)) {
          const sum = byModel.get(r.model) ?? { ...r, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
          byModel.set(r.model, { ...sum, input: sum.input + r.input, output: sum.output + r.output, cacheRead: sum.cacheRead + r.cacheRead, cacheWrite: sum.cacheWrite + r.cacheWrite });
        }
        return {
          rows: [...byModel.values()].map((r) => ({ model: r.model, input: String(r.input), output: String(r.output), cache_read: String(r.cacheRead), cache_write: String(r.cacheWrite) })) as R[],
        };
      }
      throw new Error(`unexpected query: ${text}`);
    },
  };
}

const MILLION = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 };

test('each model costs its listed price, and a dated ID finds its row', () => {
  assert.equal(costUsd('claude-opus-5-5', MILLION), 4 + 20 + 0.2 + 5);
  assert.equal(costUsd('claude-sonnet-5-5', { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }), 2);
  assert.equal(costUsd('claude-haiku-5-5', { input: 0, output: 2_000_000, cacheRead: 0, cacheWrite: 0 }), 1);
  assert.equal(costUsd('claude-fable-5-2', { input: 0, output: 1_000, cacheRead: 0, cacheWrite: 0 }), 0.04);
  assert.deepEqual(priceOf('claude-opus-5-5-20261201'), PRICES['claude-opus-5-5']);
});

test('an unknown model costs as much as the most expensive one', () => {
  assert.deepEqual(priceOf('claude-next-1'), PRICES['claude-fable-5-2']);
  assert.deepEqual(priceOf('claude-opus-5-55'), PRICES['claude-fable-5-2']);
});

test('the cycle starts at midnight Seoul time on the cycle day', () => {
  // 2026-12-22 12:00 Seoul is after the 20th: the cycle is Dec 20 to Jan 20.
  const { start, end } = cycleBounds(new Date('2026-12-22T03:00:00Z'), 20);
  assert.equal(start.toISOString(), '2026-12-19T15:00:00.000Z');
  assert.equal(end.toISOString(), '2027-01-19T15:00:00.000Z');
});

test('a cycle crosses the year and the month end when the day has not come yet', () => {
  // 2027-01-05 Seoul is before the 20th: the cycle started on Dec 20.
  const { start, end } = cycleBounds(new Date('2027-01-05T00:00:00Z'), 20);
  assert.equal(start.toISOString(), '2026-12-19T15:00:00.000Z');
  assert.equal(end.toISOString(), '2027-01-19T15:00:00.000Z');
  // 00:30 Seoul on the 20th is in the new cycle, though it is still the 19th in UTC.
  assert.equal(cycleBounds(new Date('2027-01-19T15:30:00Z'), 20).start.toISOString(), '2027-01-19T15:00:00.000Z');
});

test('a cycle day past the end of a short month uses its last day', () => {
  const { start, end } = cycleBounds(new Date('2027-02-15T00:00:00Z'), 31);
  assert.equal(start.toISOString(), '2027-01-30T15:00:00.000Z');
  assert.equal(end.toISOString(), '2027-02-27T15:00:00.000Z');
});

test('the level follows the pace: behind is high, on it is normal, ahead is low, the usable 90% spent is stop', () => {
  const credit = { budgetUsd: 200, cycleDay: 1 };
  // 2027-03: 31 days; the 16th at 12:00 Seoul is half-way.
  const middle = new Date('2027-03-16T03:00:00Z');
  const half = paceOf(0, credit, middle);
  assert.ok(Math.abs(half.targetUsd - 90) < 0.5, `target ${half.targetUsd}`);
  assert.equal(half.level, 'high');
  assert.equal(paceOf(90, credit, middle).level, 'normal');
  assert.equal(paceOf(120, credit, middle).level, 'low');
  assert.equal(paceOf(180, credit, middle).level, 'stop');
  // At the start nothing is expected yet; at the end the whole usable 90% is.
  const first = new Date('2027-03-01T00:00:00Z');
  assert.equal(paceOf(0, credit, first).level, 'normal');
  const last = paceOf(150, credit, new Date('2027-03-31T14:00:00Z'));
  assert.equal(last.level, 'high');
  assert.ok(Math.abs(last.dailyTargetUsd - 30) < 0.01, `daily ${last.dailyTargetUsd}`);
});

test('the spend counts only the rows of this cycle', async () => {
  const rows: Usage[] = [
    { model: 'claude-opus-5-5', input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, at: new Date('2026-12-19T14:59:00Z') },
    { model: 'claude-opus-5-5', input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0, at: new Date('2026-12-20T00:00:00Z') },
    { model: 'claude-sonnet-5-5', input: 500_000, output: 0, cacheRead: 0, cacheWrite: 0, at: new Date('2026-12-21T00:00:00Z') },
  ];
  const db = fakeDb(rows);
  assert.equal(await spentSince(db, new Date('2026-12-19T15:00:00Z')), 4 + 2 + 1);
  const pace = await currentPace(db, { budgetUsd: 200, cycleDay: 20 }, new Date('2026-12-22T03:00:00Z'));
  assert.equal(pace.spentUsd, 7);
  assert.equal(pace.start.toISOString(), '2026-12-19T15:00:00.000Z');
});

const reply = { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1_000_000, output_tokens: 0 } } as unknown as Anthropic.Message;

test('with a credit, the caller stops at the dollar budget of the cycle and ignores the token limit', async () => {
  const now = new Date('2026-12-22T03:00:00Z');
  const rows: Usage[] = [];
  let calls = 0;
  const client: MessagesClient = { messages: { create: async () => (calls++, reply) } };
  const caller = new ClaudeCaller({ client, db: fakeDb(rows, () => now), monthlyTokenLimit: 1, credit: { budgetUsd: 8, cycleDay: 20 }, now: () => now, log: () => {} });
  const params = { model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user' as const, content: 'hi' }] };
  await caller.create(params); // $4, past the 1-token limit, still allowed
  await caller.create(params); // $8 after this one
  await assert.rejects(caller.create(params), (err: unknown) => err instanceof BudgetExceededError && err.used === 8 && err.limit === 8 && err.resetsAt.toISOString() === '2027-01-19T15:00:00.000Z' && limitMessage(err) === 'The monthly AI limit is reached. It resets on January 20, 2027.');
  assert.equal(calls, 2);
});

test('the credit settings are read, checked, and optional', () => {
  const base = { DATABASE_URL: 'postgres://x', AI_MONTHLY_TOKEN_LIMIT: '1000', AI_TOOLS_SIGNING_KEY: 'k' };
  assert.equal(loadConfig(base).credit, undefined);
  assert.deepEqual(loadConfig({ ...base, CLAUDE_CREDIT_BUDGET_USD: '200', CLAUDE_CREDIT_CYCLE_DAY: '20' }).credit, { budgetUsd: 200, cycleDay: 20 });
  assert.deepEqual(loadConfig({ ...base, CLAUDE_CREDIT_BUDGET_USD: '132.32' }).credit, { budgetUsd: 132.32, cycleDay: 1 });
  assert.throws(() => loadConfig({ ...base, CLAUDE_CREDIT_BUDGET_USD: '-5' }), /CLAUDE_CREDIT_BUDGET_USD/);
  assert.throws(() => loadConfig({ ...base, CLAUDE_CREDIT_BUDGET_USD: '200', CLAUDE_CREDIT_CYCLE_DAY: '32' }), /CLAUDE_CREDIT_CYCLE_DAY/);
});
