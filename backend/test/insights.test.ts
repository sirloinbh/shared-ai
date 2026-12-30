import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import type Anthropic from '@anthropic-ai/sdk';

import { ClaudeCaller, type MessagesClient } from '../src/claude.js';
import { type Db, MIGRATIONS } from '../src/db.js';
import { ToolHub } from '../src/hub.js';
import { appView, INSIGHT_JOBS, insightPrompt, insightRange, insightsSince, type InsightJob, runInsight, startInsightScheduler } from '../src/insights.js';
import { createSigner } from '../src/signing.js';
import { startFakeApp } from './fake-app.js';

const OWNER = 'user-1';
// Sunday 2026-12-27 20:30 in Seoul: the day, the week and (any day but the 1st before 09:00) the month are due.
const SUNDAY_EVENING = new Date('2026-12-27T11:30:00Z');
const WORKOUT_WEEKLY = INSIGHT_JOBS.find((j) => j.id === 'workout-memo-weekly')!;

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

type Row = { job: string; start: string; end: string; app: string; period: string; title: string; body: string; model: string; created: Date };

function fakeDb(now: () => Date = () => new Date('2026-12-27T11:31:00Z')) {
  const rows: Row[] = [];
  const digests = new Map<string, string>();
  const db: Db = {
    query: async <R>(sql: string, values: unknown[] = []) => {
      if (/sum\(input_tokens/.test(sql)) return { rows: [{ total: '0' }] as R[] };
      if (/insert into ai_usage/.test(sql)) return { rows: [] as R[] };
      if (/select 1 from insight_inputs/.test(sql)) return { rows: (digests.get(String(values[0])) === values[1] ? [{}] : []) as R[] };
      if (/insert into insight_inputs/.test(sql)) return digests.set(String(values[0]), String(values[1])), { rows: [] as R[] };
      if (/select 1 from insights/.test(sql)) return { rows: (rows.some((r) => r.job === values[0] && r.start === values[1]) ? [{}] : []) as R[] };
      if (/insert into insights/.test(sql)) {
        const [job, start, end, app, period, title, body, model] = values as string[];
        if (!rows.some((r) => r.job === job && r.start === start)) rows.push({ job: job!, start: start!, end: end!, app: app!, period: period!, title: title!, body: body!, model: model!, created: now() });
        return { rows: [] as R[] };
      }
      if (/from insights where date_trunc\('milliseconds', created_at\) >/.test(sql)) {
        const since = values[0] as Date;
        return {
          rows: rows
            .filter((r) => r.created > since && (values[1] === null || (values[1] as string[]).includes(r.app!)))
            .map((r) => ({ job: r.job, app: r.app, period: r.period, period_start: r.start, period_end: r.end, title: r.title, body: r.body, model: r.model, created_at: r.created })) as R[],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return { db, rows };
}

async function setup(answers: Anthropic.Message[] = []) {
  const pair = generateKeyPairSync('ed25519');
  const signer = createSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const app = await startFakeApp('workout-memo', createPublicKey(signer.publicKeyPem()));
  const hub = new ToolHub({ apps: [{ name: 'workout-memo', url: app.url }], signer, owner: OWNER, log: () => {} });
  await hub.refresh();
  const store = fakeDb();
  const queue = [...answers];
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const client: MessagesClient = {
    messages: {
      create: async (params) => {
        requests.push(structuredClone(params));
        const next = queue.shift();
        if (!next) throw new Error('no scripted answer left');
        return next;
      },
    },
  };
  const caller = new ClaudeCaller({ client, db: store.db, monthlyTokenLimit: 1000, log: () => {} });
  return { app, hub, store, requests, deps: { db: store.db, caller, hub, model: 'claude-opus-5-5', log: () => {} }, close: () => app.close() };
}

test('every job names a registry app, a period and a unique id', () => {
  const ids = new Set(INSIGHT_JOBS.map((j) => j.id));
  assert.equal(ids.size, INSIGHT_JOBS.length);
  for (const job of INSIGHT_JOBS) assert.match(job.id, new RegExp(`^${job.app}-([a-z-]+-)?(daily|weekly|monthly)$`));
});

test('the ranges follow the reviews: yesterday, the week ending Sunday evening, the past month', () => {
  assert.deepEqual(insightRange('day', SUNDAY_EVENING), { start: '2026-12-26', end: '2026-12-26' });
  assert.deepEqual(insightRange('week', SUNDAY_EVENING), { start: '2026-12-21', end: '2026-12-27' });
  assert.deepEqual(insightRange('month', SUNDAY_EVENING), { start: '2026-11-01', end: '2026-11-30' });
  assert.deepEqual(insightRange('week', new Date('2026-12-28T11:30:00Z')), { start: '2026-12-21', end: '2026-12-27' }); // Monday: catch-up (#112)
  assert.equal(insightRange('week', new Date('2026-12-31T03:00:00Z')), undefined); // Thursday
  assert.match(insightPrompt(WORKOUT_WEEKLY, { start: '2026-12-21', end: '2026-12-27' }, 150), /workout-memo, for the week \(Monday to Sunday\) 2026-12-21 to 2026-12-27[\s\S]*at most 150 words/);
});

test('a job sees only its own app read tools, stores one insight, and does not run twice', async () => {
  const s = await setup([message([toolUse('t1', 'workout_memo__list_workouts', { from: '2026-12-21', to: '2026-12-27' })], 'tool_use'), message([text('Three sessions; add a leg day.')])]);
  try {
    assert.deepEqual(appView(s.hub, 'workout-memo').list().map((t) => t.tool), ['list_workouts']);
    assert.deepEqual(appView(s.hub, 'study-log').list(), []);
    assert.equal(await runInsight(s.deps, WORKOUT_WEEKLY, SUNDAY_EVENING), 'created');
    assert.deepEqual((s.requests[0]!.tools as Anthropic.Tool[]).map((t) => t.name), ['workout_memo__list_workouts']);
    assert.match(JSON.stringify(s.requests[0]!.system), /at most 150 words/); // half of the weekly review on pace
    assert.equal(s.app.state.calls.find((c) => c.tool === 'list_workouts')?.caller.client, 'insights');
    assert.equal(await runInsight(s.deps, WORKOUT_WEEKLY, SUNDAY_EVENING), 'exists');
    assert.equal(s.requests.length, 2);
    const [insight] = await insightsSince(s.store.db, new Date('2026-12-27T00:00:00Z'), null);
    assert.deepEqual(insight, {
      job: 'workout-memo-weekly',
      app: 'workout-memo',
      period: 'week',
      start: '2026-12-21',
      end: '2026-12-27',
      title: 'Training review',
      body: 'Three sessions; add a leg day.',
      model: 'claude-opus-5-5',
      createdAt: '2026-12-27T11:31:00.000Z',
    });
    assert.deepEqual(await insightsSince(s.store.db, new Date('2026-12-27T11:31:00Z'), null), []);
  } finally {
    await s.close();
  }
});

test('a job of an app without read tools is skipped; before its time, without a key, or with an empty answer nothing is stored', async () => {
  const s = await setup([message([text(' ')])]);
  const studyDaily = INSIGHT_JOBS.find((j) => j.id === 'study-log-daily')!;
  try {
    assert.equal(await runInsight(s.deps, studyDaily, SUNDAY_EVENING), 'no-tools');
    assert.equal(await runInsight(s.deps, WORKOUT_WEEKLY, new Date('2026-12-26T11:30:00Z')), 'too-early');
    assert.equal(await runInsight({ ...s.deps, caller: undefined }, WORKOUT_WEEKLY, SUNDAY_EVENING), 'no-claude');
    assert.equal(await runInsight(s.deps, WORKOUT_WEEKLY, SUNDAY_EVENING), 'empty');
    assert.equal(await runInsight(s.deps, WORKOUT_WEEKLY, SUNDAY_EVENING), 'unreachable');
    assert.equal(s.requests.length, 1 + 1);
    assert.equal(s.store.rows.length, 0);
  } finally {
    await s.close();
  }
});

const NEXT_DAY = new Date(SUNDAY_EVENING.getTime() + 86_400_000);
const DAILY: InsightJob = { ...WORKOUT_WEEKLY, id: 'workout-memo-daily', period: 'day' };

test('a job that needs records does not ask Claude on a day without any (#165)', async () => {
  const s = await setup([message([text('Quiz.')])]);
  const job: InsightJob = { ...DAILY, news: { tool: 'list_workouts', rule: 'records', input: (range) => ({ from: range.start, to: range.end }) } };
  try {
    s.app.state.result = [];
    assert.equal(await runInsight(s.deps, job, SUNDAY_EVENING), 'nothing-new');
    assert.equal(s.requests.length, 0);
    assert.equal(s.store.rows.length, 0);
    assert.deepEqual(s.app.state.calls.at(-1)?.input, { from: '2026-12-26', to: '2026-12-26' });
    // Yesterday's record was added later in the day.
    s.app.state.result = [{ id: 1 }];
    assert.equal(await runInsight(s.deps, job, SUNDAY_EVENING), 'created');
  } finally {
    await s.close();
  }
});

test('a job that needs a change runs again only when the app answers something else (#165)', async () => {
  const s = await setup([message([text('First.')]), message([text('Half')], 'max_tokens'), message([text('Second.')])]);
  const job: InsightJob = { ...DAILY, news: { tool: 'list_workouts', rule: 'changed', input: () => ({}) } };
  try {
    s.app.state.result = [{ symbol: 'A' }];
    assert.equal(await runInsight(s.deps, job, SUNDAY_EVENING), 'created');
    assert.equal(await runInsight(s.deps, job, NEXT_DAY), 'nothing-new');
    s.app.state.result = [{ symbol: 'B' }];
    // An answer that was not stored does not count as written.
    assert.equal(await runInsight(s.deps, job, NEXT_DAY), 'unfinished');
    assert.equal(await runInsight(s.deps, job, NEXT_DAY), 'created');
    assert.equal(s.requests.length, 3);
  } finally {
    await s.close();
  }
});

test('the daily quiz and the trading insight check for new records; without that tool a job runs as before (#165)', async () => {
  const checks = INSIGHT_JOBS.filter((j) => j.news).map((j) => [j.id, j.news!.tool, j.news!.rule]);
  assert.deepEqual(checks, [['mock-trading-daily', 'list_holdings', 'changed'], ['study-log-daily', 'list_study_logs', 'records'], ['study-log-coding-daily', 'problem_of_the_day', 'changed']]);
  const s = await setup([message([text('Done.')])]);
  try {
    assert.equal(await runInsight(s.deps, { ...DAILY, news: { tool: 'gone_tool', rule: 'records', input: () => ({}) } }, SUNDAY_EVENING), 'created');
  } finally {
    await s.close();
  }
});

test('the scheduler runs each due job once and skips the apps without tools', async () => {
  const jobs: InsightJob[] = [WORKOUT_WEEKLY, { ...WORKOUT_WEEKLY, id: 'workout-memo-daily', period: 'day' }, INSIGHT_JOBS.find((j) => j.id === 'study-log-daily')!];
  const s = await setup([message([text('Week.')]), message([text('Day.')])]);
  try {
    const stop = startInsightScheduler(s.deps, { now: () => SUNDAY_EVENING, jobs, intervalMs: 60_000 });
    for (let i = 0; i < 50 && s.store.rows.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    stop();
    assert.deepEqual(s.store.rows.map((r) => r.job).sort(), ['workout-memo-daily', 'workout-memo-weekly']);
    assert.equal(s.requests.length, 2);
  } finally {
    await s.close();
  }
});

test('the migration keys insights by job and start date and indexes the creation time', () => {
  const sql = MIGRATIONS.find((m) => m.id === '006_insights')?.sql ?? '';
  assert.match(sql, /primary key \(job, period_start\)/);
  assert.match(sql, /create index insights_created on insights \(created_at\)/);
});

test('the insight read filters by app in SQL, so the limit counts only the rows the caller may see', async () => {
  const queries: { sql: string; values: unknown[] | undefined }[] = [];
  const db: Parameters<typeof insightsSince>[0] = { query: async <R>(sql: string, values?: unknown[]) => (queries.push({ sql, values }), { rows: [] as R[] }) };
  const since = new Date('2026-12-27T00:00:00Z');
  await insightsSince(db, since, ['workout-memo']);
  assert.match(queries[0]!.sql, /app = any\(\$2\)\) order by created_at, job, period_start limit 100/);
  assert.deepEqual(queries[0]!.values, [since, ['workout-memo']]);
});

test('polling with the newest createdAt returns no insight again, also when it was stored with microseconds (#122)', async () => {
  // PostgreSQL keeps microseconds; the driver's Date and the API's createdAt hold milliseconds.
  const stored = [{ job: 'a', at: 1_798_329_600_123_456n }, { job: 'b', at: 1_798_329_600_124_000n }];
  const db: Parameters<typeof insightsSince>[0] = {
    query: async <R>(sql: string, values: unknown[] = []) => {
      const since = BigInt((values[0] as Date).getTime()) * 1000n;
      const seen = (at: bigint) => (/date_trunc\('milliseconds', created_at\) > \$1/.test(sql) ? (at / 1000n) * 1000n : at);
      return { rows: stored.filter((r) => seen(r.at) > since).map((r) => ({ job: r.job, created_at: new Date(Number(r.at / 1000n)) })) as R[] };
    },
  };
  const first = await insightsSince(db, new Date(1_798_329_600_000), null);
  assert.deepEqual(first.map((i) => i.job), ['a', 'b']);
  assert.deepEqual((await insightsSince(db, new Date(first[0]!.createdAt), null)).map((i) => i.job), ['b']);
  assert.deepEqual(await insightsSince(db, new Date(first[1]!.createdAt), null), []);
});

test('an insight is stored only when Claude finished it (#109)', async () => {
  const call = (id: string) => toolUse(id, 'workout_memo__list_workouts', { from: '2026-12-21', to: '2026-12-27' });
  for (const answer of [message([text('Half a sen')], 'max_tokens'), message([text('I will not')], 'refusal'), message([], 'refusal')]) {
    const s = await setup([answer]);
    try {
      assert.equal(await runInsight(s.deps, WORKOUT_WEEKLY, SUNDAY_EVENING), 'unfinished');
      assert.equal(s.store.rows.length, 0);
    } finally {
      await s.close();
    }
  }
  // 12 requests on pace: 11 with tools, then the answer. Text beside a tool call is never the answer.
  const steps = Array.from({ length: 11 }, (_, i) => message([text('Let me look.'), call(`t${i}`)], 'tool_use'));
  for (const [last, result, rows] of [[message([text('Written from the data.')]), 'created', 1], [message([text('One more.'), call('t11')], 'tool_use'), 'unfinished', 0]] as const) {
    const s = await setup([...steps, last]);
    try {
      assert.equal(await runInsight(s.deps, WORKOUT_WEEKLY, SUNDAY_EVENING), result);
      assert.equal(s.store.rows.length, rows);
      assert.equal(s.requests.length, 12);
      assert.deepEqual(s.requests.at(-1)!.tool_choice, { type: 'none' });
    } finally {
      await s.close();
    }
  }
});

test('a job whose answer cannot be used is run twice; one that did not reach Claude waits before the next try (#109, #112)', async () => {
  for (const [answers, runs] of [[Array.from({ length: 5 }, () => message([text('Half')], 'max_tokens')), 2], [[], 1]] as const) {
    const s = await setup([...answers]);
    try {
      const stop = startInsightScheduler(s.deps, { now: () => SUNDAY_EVENING, jobs: [WORKOUT_WEEKLY], intervalMs: 5 });
      for (let i = 0; i < 100 && s.requests.length < runs; i++) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 60));
      stop();
      assert.equal(s.requests.length, runs);
    } finally {
      await s.close();
    }
  }
});
