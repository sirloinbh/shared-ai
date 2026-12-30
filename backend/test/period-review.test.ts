import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import type Anthropic from '@anthropic-ai/sdk';

import { ClaudeCaller, type MessagesClient } from '../src/claude.js';
import { type Db, MIGRATIONS } from '../src/db.js';
import { ToolHub } from '../src/hub.js';
import { planFor } from '../src/pace.js';
import { latestPeriodReview, periodPrompt, reviewRange, runPeriodReview } from '../src/period-review.js';
import { createSigner } from '../src/signing.js';
import { runWeeklyReview } from '../src/weekly-review.js';
import { startFakeApp } from './fake-app.js';

const OWNER = 'user-1';
// 2026-12-22 08:00 in Seoul.
const MORNING = new Date('2026-12-21T23:00:00Z');

function message(content: Anthropic.ContentBlock[], stop: Anthropic.Message['stop_reason'] = 'end_turn'): Anthropic.Message {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as Anthropic.Message;
}
const text = (t: string) => ({ type: 'text', text: t, citations: null }) as Anthropic.ContentBlock;
const toolUse = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input, caller: { type: 'direct' } }) as Anthropic.ContentBlock;

/** period_reviews, weekly_reviews and ai_usage over memory; `spentUsd` is the cycle spend as Opus input tokens. */
function fakeDb(spentUsd = 0) {
  const reviews = new Map<string, { end: string; body: string; model: string }>();
  const weekly = new Map<string, string>();
  const db: Db = {
    query: async <R>(sql: string, values: unknown[] = []) => {
      if (/group by model/.test(sql)) return { rows: (spentUsd ? [{ model: 'claude-opus-5-5', long_prompt: false, web_searches: '0', input: String(spentUsd * 250_000), output: '0', cache_read: '0', cache_write: '0' }] : []) as R[] };
      if (/sum\(input_tokens/.test(sql)) return { rows: [{ total: '0' }] as R[] };
      if (/insert into ai_usage/.test(sql)) return { rows: [] as R[] };
      if (/select 1 from period_reviews/.test(sql)) return { rows: (reviews.has(`${values[0]}:${values[1]}`) ? [{}] : []) as R[] };
      if (/insert into period_reviews/.test(sql)) {
        const key = `${values[0]}:${values[1]}`;
        if (!reviews.has(key)) reviews.set(key, { end: values[2] as string, body: values[3] as string, model: values[4] as string });
        return { rows: [] as R[] };
      }
      if (/from period_reviews where period/.test(sql)) {
        const latest = [...reviews.entries()].filter(([k]) => k.startsWith(`${values[0]}:`)).sort(([a], [b]) => b.localeCompare(a))[0];
        return { rows: (latest ? [{ period_start: latest[0].split(':')[1], period_end: latest[1].end, body: latest[1].body, model: latest[1].model, created_at: '2026-12-21T23:01:00.000Z' }] : []) as R[] };
      }
      if (/select 1 from weekly_reviews/.test(sql)) return { rows: (weekly.has(values[0] as string) ? [{}] : []) as R[] };
      if (/insert into weekly_reviews/.test(sql)) return void weekly.set(values[0] as string, values[2] as string), { rows: [] as R[] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return { db, reviews, weekly };
}

async function setup(options: { answers?: Anthropic.Message[]; spentUsd?: number; credit?: boolean } = {}) {
  const pair = generateKeyPairSync('ed25519');
  const signer = createSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const app = await startFakeApp('workout-memo', createPublicKey(signer.publicKeyPem()));
  const hub = new ToolHub({ apps: [{ name: 'workout-memo', url: app.url }], signer, owner: OWNER, log: () => {} });
  await hub.refresh();
  const store = fakeDb(options.spentUsd);
  const answers = [...(options.answers ?? [])];
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const client: MessagesClient = {
    messages: {
      create: async (params) => {
        requests.push(structuredClone(params));
        const next = answers.shift();
        if (!next) throw new Error('no scripted answer left');
        return next;
      },
    },
  };
  const credit = options.credit ? { budgetUsd: 200, cycleDay: 20 } : undefined;
  const caller = new ClaudeCaller({ client, db: store.db, monthlyTokenLimit: 1000, credit, log: () => {} });
  return { app, store, requests, deps: { db: store.db, caller, hub, model: 'claude-opus-5-5', credit, log: () => {} }, close: () => app.close() };
}

test('the daily review is due from 07:00 Seoul for yesterday, the monthly one from 09:00 on the 1st for the past month', () => {
  assert.deepEqual(reviewRange('day', MORNING), { start: '2026-12-21', end: '2026-12-21' });
  assert.equal(reviewRange('day', new Date('2026-12-21T21:59:00Z')), undefined); // 06:59
  assert.deepEqual(reviewRange('month', new Date('2027-01-01T00:00:00Z')), { start: '2026-12-01', end: '2026-12-31' }); // 09:00 Jan 1
  assert.equal(reviewRange('month', new Date('2026-12-31T23:59:00Z')), undefined); // 08:59 Jan 1
  // Later in the month the past month is still due (a stored row stops a second run).
  assert.deepEqual(reviewRange('month', new Date('2027-03-10T00:00:00Z')), { start: '2027-02-01', end: '2027-02-28' });
  assert.match(periodPrompt('day', { start: '2026-12-21', end: '2026-12-21' }, 200), /The day is 2026-12-21.*\n.*at most 200 words/);
});

test('the plan follows the level: Sonnet when ahead, the configured model on pace, Fable when behind, nothing when spent', () => {
  assert.deepEqual(planFor('low', 'day', 'claude-opus-5-5'), { model: 'claude-sonnet-5-5', effort: 'medium', words: 120, maxRequests: 8 });
  assert.deepEqual(planFor('normal', 'week', 'claude-opus-5-5'), { model: 'claude-opus-5-5', effort: 'medium', words: 300, maxRequests: 12 });
  assert.deepEqual(planFor('high', 'month', 'claude-opus-5-5'), { model: 'claude-fable-5-2', effort: 'high', words: 800, maxRequests: 20 });
  assert.equal(planFor('stop', 'day', 'claude-opus-5-5'), undefined);
});

test('the daily review reads with read tools, stores one row with its model, and does not run twice', async () => {
  const s = await setup({ answers: [message([toolUse('t1', 'workout_memo__list_workouts', { from: '2026-12-21', to: '2026-12-21' })], 'tool_use'), message([text('One workout. Today: rest.')])] });
  try {
    assert.equal(await runPeriodReview(s.deps, 'day', MORNING), 'created');
    assert.deepEqual(s.store.reviews.get('day:2026-12-21'), { end: '2026-12-21', body: 'One workout. Today: rest.', model: 'claude-opus-5-5' });
    assert.deepEqual((s.requests[0]!.tools as Anthropic.Tool[]).map((t) => t.name), ['workout_memo__list_workouts']);
    assert.equal(s.app.state.calls.find((c) => c.tool === 'list_workouts')?.caller.client, 'day-review');
    assert.equal(await runPeriodReview(s.deps, 'day', MORNING), 'exists');
    assert.equal(s.requests.length, 2);
    assert.deepEqual(await latestPeriodReview(s.store.db, 'day'), { period: 'day', start: '2026-12-21', end: '2026-12-21', body: 'One workout. Today: rest.', model: 'claude-opus-5-5', createdAt: '2026-12-21T23:01:00.000Z' });
    assert.equal(await latestPeriodReview(s.store.db, 'month'), undefined);
  } finally {
    await s.close();
  }
});

test('behind the pace the review uses Fable and a longer limit; with the usable credit spent it pauses', async () => {
  // Jan 10 08:00 is two thirds into the cycle that started Dec 20: the target is about $124, nothing is spent.
  const behind = await setup({ credit: true, answers: [message([text('Done.')])] });
  try {
    assert.equal(await runPeriodReview(behind.deps, 'day', new Date('2027-01-09T23:00:00Z')), 'created');
    assert.equal(behind.requests[0]!.model, 'claude-fable-5-2');
    assert.match(JSON.stringify(behind.requests[0]!.system), /at most 350 words/);
    assert.deepEqual([behind.requests[0]!.max_tokens, behind.requests[0]!.output_config], [16_000, { effort: 'high' }]);
  } finally {
    await behind.close();
  }
  const spent = await setup({ credit: true, spentUsd: 185 });
  try {
    assert.equal(await runPeriodReview(spent.deps, 'day', MORNING), 'paused');
    assert.equal(await runWeeklyReview(spent.deps, new Date('2026-12-27T11:30:00Z')), 'paused');
    assert.equal(spent.requests.length, 0);
  } finally {
    await spent.close();
  }
});

test('nothing runs before the hour, without a key, or with an empty answer; a failure is reported, not thrown', async () => {
  const s = await setup({ answers: [message([text('  ')])] });
  try {
    assert.equal(await runPeriodReview(s.deps, 'day', new Date('2026-12-21T21:00:00Z')), 'too-early');
    assert.equal(await runPeriodReview({ ...s.deps, caller: undefined }, 'day', MORNING), 'no-claude');
    assert.equal(await runPeriodReview(s.deps, 'day', MORNING), 'empty');
    assert.equal(await runPeriodReview(s.deps, 'month', MORNING), 'unreachable');
    assert.equal(s.store.reviews.size, 0);
  } finally {
    await s.close();
  }
});

test('the migration keys period_reviews by period and start date', () => {
  const sql = MIGRATIONS.find((m) => m.id === '005_period_reviews')?.sql ?? '';
  assert.match(sql, /primary key \(period, period_start\)/);
  assert.match(sql, /check \(period in \('day', 'month'\)\)/);
});

test('a period review is stored only when Claude finished it (#109)', async () => {
  const call = (id: string) => toolUse(id, 'workout_memo__list_workouts', { from: '2026-12-21', to: '2026-12-27' });
  for (const answer of [message([text('Half a sen')], 'max_tokens'), message([text('I will not')], 'refusal'), message([], 'refusal')]) {
    const s = await setup({ answers: [answer] });
    try {
      assert.equal(await runPeriodReview(s.deps, 'day', MORNING), 'unfinished');
      assert.equal(s.store.reviews.size, 0);
    } finally {
      await s.close();
    }
  }
  // 12 requests on pace: 11 with tools, then the answer. Text beside a tool call is never the answer.
  const steps = Array.from({ length: 11 }, (_, i) => message([text('Let me look.'), call(`t${i}`)], 'tool_use'));
  for (const [last, result, rows] of [[message([text('Written from the data.')]), 'created', 1], [message([text('One more.'), call('t11')], 'tool_use'), 'unfinished', 0]] as const) {
    const s = await setup({ answers: [...steps, last] });
    try {
      assert.equal(await runPeriodReview(s.deps, 'day', MORNING), result);
      assert.equal(s.store.reviews.size, rows);
      assert.equal(s.requests.length, 12);
      assert.deepEqual(s.requests.at(-1)!.tool_choice, { type: 'none' });
    } finally {
      await s.close();
    }
  }
});

test('a job that fails or stores nothing writes an error line without the answer (#124)', async () => {
  const s = await setup({ answers: [message([text('private half')], 'max_tokens')] });
  const lines: string[] = [];
  try {
    const deps = { ...s.deps, log: (line: string) => lines.push(line) };
    assert.equal(await runPeriodReview(deps, 'day', MORNING), 'unfinished');
    assert.equal(await runPeriodReview(deps, 'day', MORNING), 'unreachable');
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>).map(({ time: _time, ...rest }) => rest);
    assert.deepEqual(parsed, [
      { level: 'error', event: 'job_not_stored', job: 'day review', stopReason: 'max_tokens', stepLimit: false, text: true },
      { level: 'error', event: 'job_failed', job: 'day review', error: 'Error' },
    ]);
  } finally {
    await s.close();
  }
});
