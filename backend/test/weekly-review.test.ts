import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import type Anthropic from '@anthropic-ai/sdk';

import { createApp } from '../src/app.js';
import type { ChatStore } from '../src/chat-store.js';
import { ClaudeCaller, type MessagesClient } from '../src/claude.js';
import { type Db, MIGRATIONS } from '../src/db.js';
import { ToolHub } from '../src/hub.js';
import { createSigner } from '../src/signing.js';
import { latestReview, readOnlyView, reviewPrompt, reviewWeek, runWeeklyReview, startWeeklyReviewScheduler } from '../src/weekly-review.js';
import { startFakeApp } from './fake-app.js';

const OWNER = 'user-1';
// Sunday 2026-11-22 20:30 in Seoul.
const SUNDAY_EVENING = new Date('2026-11-22T11:30:00Z');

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

/** weekly_reviews and ai_usage over memory. */
function fakeDb(used: () => number = () => 0) {
  const reviews = new Map<string, { weekEnd: string; body: string }>();
  const db: Db = {
    query: async <R>(sql: string, values: unknown[] = []) => {
      if (/sum\(input_tokens/.test(sql)) return { rows: [{ total: String(used()) }] as R[] };
      if (/insert into ai_usage/.test(sql)) return { rows: [] as R[] };
      if (/select 1 from weekly_reviews/.test(sql)) return { rows: (reviews.has(values[0] as string) ? [{}] : []) as R[] };
      if (/insert into weekly_reviews/.test(sql)) {
        if (!reviews.has(values[0] as string)) reviews.set(values[0] as string, { weekEnd: values[1] as string, body: values[2] as string });
        return { rows: [] as R[] };
      }
      if (/from weekly_reviews order by/.test(sql)) {
        const latest = [...reviews.entries()].sort(([a], [b]) => b.localeCompare(a))[0];
        return { rows: (latest ? [{ week_start: latest[0], week_end: latest[1].weekEnd, body: latest[1].body, created_at: '2026-11-22T11:31:00.000Z' }] : []) as R[] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return { db, reviews };
}

async function setup(options: { answers?: Anthropic.Message[]; used?: number | (() => number) } = {}) {
  const pair = generateKeyPairSync('ed25519');
  const signer = createSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const app = await startFakeApp('workout-memo', createPublicKey(signer.publicKeyPem()));
  const hub = new ToolHub({ apps: [{ name: 'workout-memo', url: app.url }], signer, owner: OWNER, log: () => {} });
  await hub.refresh();
  const store = fakeDb(typeof options.used === 'function' ? options.used : () => (options.used as number | undefined) ?? 0);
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
  const caller = new ClaudeCaller({ client, db: store.db, monthlyTokenLimit: 1000, log: () => {} });
  return { app, hub, store, requests, caller, deps: { db: store.db, caller, hub, model: 'claude-opus-5-5', log: () => {} }, close: () => app.close() };
}

test('the review week is the Monday to Sunday that ends on Sunday evening, and not before', () => {
  assert.deepEqual(reviewWeek(SUNDAY_EVENING), { weekStart: '2026-11-16', weekEnd: '2026-11-22' });
  assert.equal(reviewWeek(new Date('2026-11-22T10:30:00Z')), undefined); // 19:30 Sunday
  // A missed week is still due until Wednesday 20:00 (#112).
  for (const late of ['2026-11-22T15:00:00Z', '2026-11-23T11:30:00Z', '2026-11-25T10:59:00Z']) assert.deepEqual(reviewWeek(new Date(late)), { weekStart: '2026-11-16', weekEnd: '2026-11-22' }, late);
  for (const over of ['2026-11-25T11:00:00Z', '2026-11-28T11:30:00Z']) assert.equal(reviewWeek(new Date(over)), undefined, over);
  assert.match(reviewPrompt({ weekStart: '2026-11-16', weekEnd: '2026-11-22' }), /2026-11-16 to 2026-11-22/);
});

test('the review reads with read tools only, stores one row with its dates, and does not run twice', async () => {
  const s = await setup({ answers: [message([toolUse('t1', 'workout_memo__list_workouts', { from: '2026-11-16', to: '2026-11-22' })], 'tool_use'), message([text('Two workouts. Next week: add a third.')])] });
  try {
    assert.equal(await runWeeklyReview(s.deps, SUNDAY_EVENING), 'created');
    assert.deepEqual(s.store.reviews.get('2026-11-16'), { weekEnd: '2026-11-22', body: 'Two workouts. Next week: add a third.' });
    // Only the read tool is offered; the add tool is not.
    assert.deepEqual((s.requests[0]!.tools as Anthropic.Tool[]).map((t) => t.name), ['workout_memo__list_workouts']);
    const call = s.app.state.calls.find((c) => c.tool === 'list_workouts');
    assert.equal(call?.caller.client, 'weekly-review');
    assert.equal(s.requests.length, 2);
    assert.equal(await runWeeklyReview(s.deps, SUNDAY_EVENING), 'exists');
    assert.equal(s.requests.length, 2);
    assert.deepEqual(await latestReview(s.store.db), { weekStart: '2026-11-16', weekEnd: '2026-11-22', body: 'Two workouts. Next week: add a third.', createdAt: '2026-11-22T11:31:00.000Z' });
  } finally {
    await s.close();
  }
});

test('nothing runs before Sunday 20:00, without a key, over the budget, or with an empty answer', async () => {
  const s = await setup({ answers: [message([text('   ')])] });
  try {
    assert.equal(await runWeeklyReview(s.deps, new Date('2026-11-21T11:30:00Z')), 'too-early');
    assert.equal(await runWeeklyReview({ ...s.deps, caller: undefined }, SUNDAY_EVENING), 'no-claude');
    assert.equal(await runWeeklyReview(s.deps, SUNDAY_EVENING), 'empty');
    assert.equal(s.store.reviews.size, 0);
  } finally {
    await s.close();
  }
  const over = await setup({ used: 5000 });
  try {
    assert.equal(await runWeeklyReview(over.deps, SUNDAY_EVENING), 'budget');
    assert.equal(over.requests.length, 0);
  } finally {
    await over.close();
  }
});

test('a failing Claude request is reported as failed, not thrown', async () => {
  const s = await setup({ answers: [] });
  try {
    assert.equal(await runWeeklyReview(s.deps, SUNDAY_EVENING), 'unreachable');
  } finally {
    await s.close();
  }
});

test('a week over the budget on Sunday is written on Monday, once (#112)', async () => {
  let now = SUNDAY_EVENING;
  let used = 5000;
  const s = await setup({ used: () => used, answers: [message([text('Late, but here.')]), message([text('Twice?')])] });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const stop = startWeeklyReviewScheduler(s.deps, { now: () => now, intervalMs: 5 });
  try {
    await wait(60);
    assert.equal(s.requests.length, 0);
    now = new Date('2026-11-23T03:00:00Z');
    used = 0;
    for (let i = 0; i < 100 && s.store.reviews.size === 0; i++) await wait(10);
    await wait(30);
    assert.deepEqual([...s.store.reviews], [['2026-11-16', { weekEnd: '2026-11-22', body: 'Late, but here.' }]]);
    assert.equal(s.requests.length, 1);
  } finally {
    stop();
    await s.close();
  }
});

test('the view of the hub drops write tools', async () => {
  const s = await setup();
  try {
    assert.deepEqual(readOnlyView(s.hub).list().map((t) => t.tool), ['list_workouts']);
    assert.equal(readOnlyView(s.hub).get('workout_memo__add_workout'), undefined);
  } finally {
    await s.close();
  }
});

test('the migration creates one row per week', () => {
  const sql = MIGRATIONS.find((m) => m.id === '003_weekly_reviews')?.sql ?? '';
  assert.match(sql, /week_start date primary key/);
});

test('POST /api/chat/weekly-review answers the latest review to the owner only', async () => {
  const s = await setup();
  s.store.reviews.set('2026-11-16', { weekEnd: '2026-11-22', body: 'Done.' });
  let session: 'owner' | 'other' | 'none' = 'owner';
  const server = createApp({
    ping: async () => {},
    apps: () => s.hub.apps(),
    chat: {
      session: async () => (session === 'none' ? { status: 'none' } : { status: 'ok', user: { id: session === 'owner' ? OWNER : 'x', email: null } }),
      store: {} as unknown as ChatStore,
      caller: undefined,
      hub: s.hub,
      owner: OWNER,
      model: 'm',
      rootDomain: 'daysofme.com',
    },
    review: { session: async () => (session === 'none' ? { status: 'none' } : { status: 'ok', user: { id: session === 'owner' ? OWNER : 'x', email: null } }), db: s.store.db, owner: OWNER },
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat/weekly-review`;
  const call = () => fetch(url, { method: 'POST', headers: { 'x-requested-with': 'ai-shell', origin: 'https://home.daysofme.com', cookie: 'c=1' } });
  try {
    const ok = await call();
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { review: { body: string } }).review.body, 'Done.');
    session = 'other';
    assert.equal((await call()).status, 403);
    session = 'none';
    assert.equal((await call()).status, 401);
  } finally {
    server.closeAllConnections();
    server.close();
    await s.close();
  }
});

test('a weekly review is stored only when Claude finished it (#109)', async () => {
  const call = (id: string) => toolUse(id, 'workout_memo__list_workouts', { from: '2026-12-21', to: '2026-12-27' });
  for (const answer of [message([text('Half a sen')], 'max_tokens'), message([text('I will not')], 'refusal'), message([], 'refusal')]) {
    const s = await setup({ answers: [answer] });
    try {
      assert.equal(await runWeeklyReview(s.deps, SUNDAY_EVENING), 'unfinished');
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
      assert.equal(await runWeeklyReview(s.deps, SUNDAY_EVENING), result);
      assert.equal(s.store.reviews.size, rows);
      assert.equal(s.requests.length, 12);
      assert.deepEqual(s.requests.at(-1)!.tool_choice, { type: 'none' });
    } finally {
      await s.close();
    }
  }
});
