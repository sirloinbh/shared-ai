import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import Anthropic from '@anthropic-ai/sdk';

import { createApp } from '../src/app.js';
import { ChatStore } from '../src/chat-store.js';
import { allowedOrigin, type ChatDeps, conversationApp, todayInSeoul, userTurn } from '../src/chat.js';
import { ClaudeCaller, type MessagesClient } from '../src/claude.js';
import { type Db, MIGRATIONS } from '../src/db.js';
import { ToolHub } from '../src/hub.js';
import { createSessionCheck, type SessionCheck } from '../src/session.js';
import { createSigner } from '../src/signing.js';
import { startFakeApp, WORKOUT_TOOLS } from './fake-app.js';

const OWNER = 'user-1';
const ORIGIN = 'https://workout-memo.daysofme.com';
const HEADERS = { 'content-type': 'application/json', 'x-requested-with': 'ai-shell', origin: ORIGIN, cookie: 'sirloinbh.session_token=abc' };
const BODY = { messages: [{ role: 'user', content: 'hi' }], context: { app: 'workout-memo', page: '/workouts' } };

/** The chat_conversations and ai_usage queries over memory. */
function fakeDb(usedTokens = 0, userTokens: Record<string, number> = {}) {
  const conversations = new Map<string, { owner: string; messages: unknown }>();
  const usage: unknown[][] = [];
  const db: Db = {
    query: async <R>(text: string, values: unknown[] = []) => {
      if (/insert into chat_conversations/.test(text)) {
        conversations.set(values[0] as string, { owner: values[1] as string, messages: JSON.parse(values[2] as string) });
        return { rows: [] as R[] };
      }
      if (/update chat_conversations set updated_at = now\(\) .* returning messages/.test(text)) {
        const row = conversations.get(values[0] as string);
        return { rows: (row && row.owner === values[1] ? [{ messages: row.messages }] : []) as R[] };
      }
      if (/update chat_conversations/.test(text)) {
        const row = conversations.get(values[0] as string);
        if (row && row.owner === values[1]) row.messages = JSON.parse(values[2] as string);
        return { rows: [] as R[] };
      }
      if (/insert into ai_usage/.test(text)) {
        usage.push(values);
        return { rows: [] as R[] };
      }
      if (/where user_id = \$1/.test(text)) return { rows: [{ total: String(userTokens[values[0] as string] ?? 0) }] as R[] };
      // values: conversation at 0, input tokens at 4, cache read and write at 6 and 7, error code at 11.
      if (/from ai_usage where conversation_id = \$1/.test(text)) {
        const last = usage.filter((r) => r[0] === values[0] && r[11] === null).at(-1);
        return { rows: (last ? [{ tokens: String(Number(last[4]) + Number(last[6]) + Number(last[7])) }] : []) as R[] };
      }
      if (/sum\(input_tokens/.test(text)) return { rows: [{ total: String(usedTokens) }] as R[] };
      throw new Error(`unexpected query: ${text}`);
    },
  };
  return { db, conversations, usage };
}

function claudeMessage(content: Anthropic.ContentBlock[], stop: Anthropic.Message['stop_reason'] = 'end_turn'): Anthropic.Message {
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

type Setup = { base: string; app: Awaited<ReturnType<typeof startFakeApp>>; requests: Anthropic.MessageCreateParamsNonStreaming[]; db: ReturnType<typeof fakeDb>; close: () => Promise<void> };

async function setup(options: { appName?: string; /** `hang`: no answer until the request is aborted. */ answers?: (Anthropic.Message | 'hang')[]; session?: SessionCheck; usedTokens?: number; userTokens?: Record<string, number>; openToUsers?: boolean; userLimit?: number; noClaude?: boolean; confirmMs?: number; turnsPerMinute?: number; maxConcurrent?: number; now?: () => Date; events?: ChatDeps['events']; planTokenLimits?: Record<string, number> } = {}): Promise<Setup> {
  const pair = generateKeyPairSync('ed25519');
  const signer = createSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const appName = options.appName ?? 'workout-memo';
  const app = await startFakeApp(appName, createPublicKey(signer.publicKeyPem()), WORKOUT_TOOLS.map((t) => ({ ...t, scope: t.scope.replace('workout-memo', appName) })));
  const hub = new ToolHub({ apps: [{ name: appName, url: app.url }], signer, owner: OWNER, log: () => {} });
  await hub.refresh();
  const db = fakeDb(options.usedTokens, options.userTokens);
  const answers = [...(options.answers ?? [])];
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const client: MessagesClient = {
    messages: {
      create: (params, request) => {
        requests.push(structuredClone(params));
        const next = answers.shift();
        if (next === 'hang') return new Promise((_, reject) => request!.signal!.addEventListener('abort', () => reject(new Anthropic.APIUserAbortError())));
        return next ? Promise.resolve(next) : Promise.reject(new Error('no scripted answer left'));
      },
    },
  };
  const deps: ChatDeps = {
    session: options.session ?? (async () => ({ status: 'ok', user: { id: OWNER, email: null } })),
    store: new ChatStore(db.db),
    caller: options.noClaude ? undefined : new ClaudeCaller({ client, db: db.db, monthlyTokenLimit: 1000, userMonthlyTokenLimit: options.userLimit, unlimitedUserIds: [OWNER], log: () => {} }),
    hub,
    owner: OWNER,
    openToUsers: options.openToUsers,
    userTurnsPerMinute: options.turnsPerMinute,
    userMaxConcurrent: options.maxConcurrent,
    userMonthlyTokenLimit: options.userLimit,
    planTokenLimits: options.planTokenLimits,
    events: options.events,
    db: db.db,
    model: 'claude-opus-5-5',
    rootDomain: 'daysofme.com',
    confirmMs: options.confirmMs,
    keepAliveMs: 60_000,
    // The same ID each time, unless turns run side by side.
    newId: options.maxConcurrent ? randomUUID : () => '11111111-1111-4111-8111-111111111111',
    // 01:30 on 2026-11-21 in Seoul, still 2026-11-20 in UTC.
    now: options.now ?? (() => new Date('2026-11-20T16:30:00Z')),
  };
  const server = createApp({ ping: async () => {}, apps: () => hub.apps(), chat: deps }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    app,
    requests,
    db,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await app.close();
    },
  };
}

const post = (s: Setup, path: string, body: unknown, headers: Record<string, string> = HEADERS) =>
  fetch(`${s.base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

const parse = (raw: string) =>
  raw
    .split('\n\n')
    .filter((block) => block.startsWith('data: '))
    .map((block) => JSON.parse(block.slice(6)) as { type: string; [key: string]: unknown });

/** Reads the stream until `until` says so (or it ends); returns the events seen. */
async function readUntil(res: Response, until: (event: { type: string }) => boolean) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let raw = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
    if (parse(raw).some(until)) break;
  }
  return { events: parse(raw), reader, raw, decoder };
}

test('the chat tables are created by migration 002 and hold no usage columns', () => {
  const sql = MIGRATIONS.find((m) => m.id === '002_chat')?.sql ?? '';
  assert.match(sql, /create table chat_conversations/);
  assert.match(sql, /owner text not null/);
});

test('only https subdomains of the root domain, other than ai, are allowed origins', () => {
  assert.equal(allowedOrigin(ORIGIN, 'daysofme.com'), ORIGIN);
  assert.equal(allowedOrigin('https://ai.daysofme.com', 'daysofme.com'), null);
  assert.equal(allowedOrigin('http://workout-memo.daysofme.com', 'daysofme.com'), null);
  assert.equal(allowedOrigin('https://workout-memo.daysofme.com.evil.test', 'daysofme.com'), null);
  assert.equal(allowedOrigin('https://evil.test', 'daysofme.com'), null);
  assert.equal(allowedOrigin(ORIGIN, undefined), null);
});

test('a preflight from an app subdomain is allowed with credentials; a foreign origin is refused', async () => {
  const s = await setup();
  try {
    const ok = await fetch(`${s.base}/api/chat`, { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST' } });
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(ok.headers.get('access-control-allow-credentials'), 'true');
    assert.match(ok.headers.get('access-control-allow-headers') ?? '', /x-requested-with/);
    const bad = await post(s, '/api/chat', BODY, { ...HEADERS, origin: 'https://evil.test' });
    assert.equal(bad.status, 403);
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
  } finally {
    await s.close();
  }
});

test('a POST needs the guard header, a session, and the owner account', async () => {
  const noHeader = await setup();
  try {
    const { 'x-requested-with': _drop, ...without } = HEADERS;
    assert.equal((await post(noHeader, '/api/chat', BODY, without)).status, 403);
    assert.equal((await fetch(`${noHeader.base}/api/chat`)).status, 405);
  } finally {
    await noHeader.close();
  }
  for (const [session, status] of [
    [async () => ({ status: 'none' as const }), 401],
    [async () => ({ status: 'unavailable' as const }), 503],
    [async () => ({ status: 'ok' as const, user: { id: 'someone-else', email: null } }), 403],
  ] as const) {
    const s = await setup({ session });
    try {
      assert.equal((await post(s, '/api/chat', BODY)).status, status);
      assert.equal((await post(s, '/api/chat/confirm', { conversationId: '11111111-1111-4111-8111-111111111111', callId: 't', approve: true })).status, status);
      assert.equal(s.requests.length, 0);
    } finally {
      await s.close();
    }
  }
});

test('a bad body, no Claude key, and an unknown conversation are refused before any stream', async () => {
  const s = await setup();
  try {
    assert.equal((await post(s, '/api/chat', { ...BODY, messages: [] })).status, 400);
    assert.equal((await post(s, '/api/chat', { ...BODY, context: { app: 'a b', page: '/' } })).status, 400);
    assert.equal((await post(s, '/api/chat', { ...BODY, messages: [{ role: 'assistant', content: 'x' }] })).status, 400);
    assert.equal((await post(s, '/api/chat', { ...BODY, conversationId: '22222222-2222-4222-8222-222222222222' })).status, 404);
    assert.equal(s.requests.length, 0);
  } finally {
    await s.close();
  }
  const none = await setup({ noClaude: true });
  try {
    assert.equal((await post(none, '/api/chat', BODY)).status, 503);
  } finally {
    await none.close();
  }
});

test('a read tool streams tool_call, tool_result, text and done, and the history is saved', async () => {
  const s = await setup({
    answers: [claudeMessage([text('Let me look.'), toolUse('t1', 'workout_memo__list_workouts', { from: '2026-11-01', to: '2026-11-18' })], 'tool_use'), claudeMessage([text('You did 1 workout.')])],
  });
  try {
    const res = await post(s, '/api/chat', BODY);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    const events = parse(await res.text());
    assert.deepEqual(
      events.map((e) => e.type),
      ['start', 'text', 'tool_call', 'tool_result', 'text', 'done'],
    );
    assert.deepEqual(events[0], { type: 'start', conversationId: '11111111-1111-4111-8111-111111111111' }, 'the id comes first, so Allow can be answered before done');
    assert.deepEqual(events[2], { type: 'tool_call', id: 't1', app: 'workout-memo', tool: 'list_workouts', input: { from: '2026-11-01', to: '2026-11-18' }, readOnly: true, needsConfirmation: false });
    assert.equal(events[3]!.ok, true);
    assert.equal(events[5]!.conversationId, '11111111-1111-4111-8111-111111111111');
    assert.equal(s.app.state.calls[0]?.caller.client, 'ai-shell');
    const [where, said] = s.requests[0]!.messages[0]!.content as Anthropic.TextBlockParam[];
    assert.match(where!.text, /"workout-memo" on the page "\/workouts"/);
    assert.match(where!.text, /Today is 2026-11-21 \(Saturday\) in the user's time zone, Asia\/Seoul/, 'the turn carries today in Seoul, not the UTC date (#35)');
    assert.equal(said!.text, 'hi');
    assert.match(JSON.stringify(s.requests[0]!.system), /use the tools of that app and do not read or change another app's data/, 'the prompt keeps the request in the current app (#916)');
    const saved = s.db.conversations.get('11111111-1111-4111-8111-111111111111')!.messages as unknown[];
    assert.equal(saved.length, 4, 'user, assistant, tool result, assistant');
    assert.equal(s.db.usage.length, 2, 'one ai_usage row per Claude request');
    assert.equal(s.db.usage[0]![1], 'workout-memo');
  } finally {
    await s.close();
  }
});

test('a tool that changes data waits for Allow; the stream continues after the confirm call', async () => {
  const s = await setup({ answers: [claudeMessage([toolUse('t1', 'workout_memo__add_workout', { date: '2026-11-18' })], 'tool_use'), claudeMessage([text('Added.')])] });
  try {
    const res = await post(s, '/api/chat', BODY);
    const first = await readUntil(res, (e) => e.type === 'tool_call');
    assert.equal(first.events[0]?.type, 'start', 'the id arrives while the stream still waits for Allow');
    const call = first.events.find((e) => e.type === 'tool_call')!;
    assert.equal(call.needsConfirmation, true);
    assert.equal(call.readOnly, false);
    assert.equal(s.app.state.calls.length, 0, 'nothing ran before the answer');
    const confirm = await post(s, '/api/chat/confirm', { conversationId: '11111111-1111-4111-8111-111111111111', callId: 't1', approve: true });
    assert.equal(confirm.status, 204);
    let raw = first.raw;
    for (;;) {
      const { done, value } = await first.reader.read();
      if (done) break;
      raw += first.decoder.decode(value, { stream: true });
    }
    const events = parse(raw);
    assert.deepEqual(
      events.map((e) => e.type),
      ['start', 'tool_call', 'tool_result', 'text', 'done'],
    );
    assert.equal(events[2]!.ok, true);
    assert.equal(s.app.state.calls.length, 1);
    assert.equal((await post(s, '/api/chat/confirm', { conversationId: '11111111-1111-4111-8111-111111111111', callId: 't1', approve: true })).status, 404, 'an answer counts once');
  } finally {
    await s.close();
  }
});

test('Refuse and a missing answer both leave the data alone', async () => {
  const refused = await setup({ answers: [claudeMessage([toolUse('t1', 'workout_memo__add_workout', { date: '2026-11-18' })], 'tool_use'), claudeMessage([text('Okay, not added.')])] });
  try {
    const res = await post(refused, '/api/chat', BODY);
    const first = await readUntil(res, (e) => e.type === 'tool_call');
    await post(refused, '/api/chat/confirm', { conversationId: '11111111-1111-4111-8111-111111111111', callId: 't1', approve: false });
    let raw = first.raw;
    for (;;) {
      const { done, value } = await first.reader.read();
      if (done) break;
      raw += first.decoder.decode(value, { stream: true });
    }
    const result = parse(raw).find((e) => e.type === 'tool_result')!;
    assert.equal(result.ok, false);
    assert.equal(refused.app.state.calls.length, 0);
  } finally {
    await refused.close();
  }
  const silent = await setup({ confirmMs: 50, answers: [claudeMessage([toolUse('t1', 'workout_memo__add_workout', { date: '2026-11-18' })], 'tool_use'), claudeMessage([text('Not added.')])] });
  try {
    const events = parse(await (await post(silent, '/api/chat', BODY)).text());
    assert.equal(events.find((e) => e.type === 'tool_result')!.ok, false);
    assert.equal(silent.app.state.calls.length, 0);
  } finally {
    await silent.close();
  }
});

test('a reached monthly limit is sent as a limit event and no Claude request is made', async () => {
  const s = await setup({ usedTokens: 1000 });
  try {
    const events = parse(await (await post(s, '/api/chat', BODY)).text());
    assert.deepEqual(
      events.map((e) => e.type),
      ['start', 'limit'],
    );
    const limit = events.find((e) => e.type === 'limit')!;
    assert.match(String(limit.message), /^The monthly AI limit is reached\. It resets on \w+ 1, \d{4}\.$/);
    assert.match(String(limit.resetsAt), /-01T00:00:00\.000Z$/);
    assert.equal(s.requests.length, 0);
  } finally {
    await s.close();
  }
});

test('a conversation is stored for its owner and loads for no one else', async () => {
  const check: SessionCheck = createSessionCheck({
    authUrl: 'http://auth.test',
    fetch: (async () => new Response(JSON.stringify({ user: { id: OWNER, email: 'o@example.com' } }))) as typeof fetch,
  });
  const s = await setup({ session: check, answers: [claudeMessage([text('Hello.')])] });
  try {
    const events = parse(await (await post(s, '/api/chat', BODY)).text());
    assert.equal(events.at(-1)!.type, 'done');
    // The store only loads a conversation for its owner.
    assert.equal(await new ChatStore(s.db.db).load('11111111-1111-4111-8111-111111111111', 'someone-else'), null);
  } finally {
    await s.close();
  }
});

test('turns from other pages and days send the same system prompt, and no thinking of earlier turns (#113)', async () => {
  const thinking = { type: 'thinking', thinking: 'hm', signature: 'sig' } as Anthropic.ContentBlock;
  let now = new Date('2026-11-20T16:30:00Z');
  const s = await setup({ now: () => now, answers: [claudeMessage([thinking, toolUse('t1', 'workout_memo__list_workouts', {})], 'tool_use'), claudeMessage([thinking, text('One.')]), claudeMessage([text('Two.')])] });
  try {
    await (await post(s, '/api/chat', BODY)).text();
    now = new Date('2026-11-25T03:00:00Z');
    await (await post(s, '/api/chat', { conversationId: '11111111-1111-4111-8111-111111111111', messages: [{ role: 'user', content: 'and now?' }], context: { app: 'money-ledger', page: '/budget' } })).text();
    const [first, step, second] = s.requests;
    assert.deepEqual(second!.system, first!.system);
    assert.doesNotMatch(JSON.stringify(first!.system), /2026|workout-memo/);
    // The first turn is replayed as it was sent, with its own date and page.
    assert.deepEqual(second!.messages[0], first!.messages[0]);
    assert.match(JSON.stringify(second!.messages.at(-1)), /2026-11-25.*money-ledger.*and now\?/);
    assert.match(JSON.stringify(step!.messages), /"thinking"/, 'within a turn the thinking stays');
    assert.doesNotMatch(JSON.stringify(second!.messages), /"thinking"/);
    assert.deepEqual(second!.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user']);
  } finally {
    await s.close();
  }
});

test('a refused first turn leaves no row, and a row that cannot be created frees the slot (#106)', async (t) => {
  t.mock.method(console, 'error', () => {});
  const s = await setup({ openToUsers: true, session: asUser('user-2'), confirmMs: 60_000, answers: [claudeMessage([toolUse('t1', 'study_log__add_workout', { date: '2026-01-01' })], 'tool_use')], maxConcurrent: 1, appName: 'study-log' });
  try {
    const query = s.db.db.query;
    s.db.db.query = async <R>(sql: string, values?: unknown[]) => {
      if (/insert into chat_conversations/.test(sql)) throw new Error('db down');
      return query<R>(sql, values);
    };
    // The only slot is free again after each failure, so the second one is not a 429.
    for (let i = 0; i < 2; i += 1) assert.equal((await post(s, '/api/chat', BODY)).status, 500);
    s.db.db.query = query;
    s.db.conversations.clear();
    const first = await post(s, '/api/chat', BODY);
    assert.equal(first.status, 200);
    // The first turn waits for Allow and holds the slot.
    const held = await readUntil(first, (e) => e.type === 'tool_call');
    assert.equal(s.db.conversations.size, 1);
    assert.equal((await post(s, '/api/chat', BODY)).status, 429);
    assert.equal(s.db.conversations.size, 1);
    await held.reader.cancel();
  } finally {
    await s.close();
  }
});

test('the session check keeps only the shared cookies, caches a good answer, and fails closed', async () => {
  let calls = 0;
  let sentCookie = '';
  let now = 0;
  const check = createSessionCheck({
    authUrl: 'http://auth.test/',
    now: () => now,
    fetch: (async (_url: string, init: RequestInit) => {
      calls++;
      sentCookie = (init.headers as Record<string, string>).cookie ?? '';
      return new Response(JSON.stringify({ user: { id: OWNER, email: 'o@example.com' } }));
    }) as unknown as typeof fetch,
  });
  assert.deepEqual(await check('other=1'), { status: 'none' });
  assert.equal(calls, 0);
  const cookie = 'tracker=x; __Secure-sirloinbh.session_token=abc; sirloinbh.session_data=def';
  assert.deepEqual(await check(cookie), { status: 'ok', user: { id: OWNER, email: 'o@example.com', plan: null } });
  assert.equal(sentCookie, '__Secure-sirloinbh.session_token=abc; sirloinbh.session_data=def');
  await check(cookie);
  assert.equal(calls, 1, 'cached');
  now = 31_000;
  await check(cookie);
  assert.equal(calls, 2, 'the cache expired');

  const down = createSessionCheck({ authUrl: 'http://auth.test', fetch: (async () => new Response('x', { status: 500 })) as typeof fetch });
  assert.deepEqual(await down(cookie), { status: 'unavailable' });
  const signedOut = createSessionCheck({ authUrl: 'http://auth.test', fetch: (async () => new Response('null')) as typeof fetch });
  assert.deepEqual(await signedOut(cookie), { status: 'none' });
});

test('todayInSeoul uses the Seoul calendar day, not UTC', () => {
  assert.deepEqual(todayInSeoul(new Date('2026-11-20T14:59:59Z')), { date: '2026-11-20', weekday: 'Friday' });
  assert.deepEqual(todayInSeoul(new Date('2026-11-20T15:00:00Z')), { date: '2026-11-21', weekday: 'Saturday' });
  assert.deepEqual(todayInSeoul(new Date('2026-12-31T15:30:00Z')), { date: '2027-01-01', weekday: 'Friday' });
});

const asUser = (id: string): SessionCheck => async () => ({ status: 'ok', user: { id, email: null } });

test('with openToUsers another signed-in user chats, and the tool call carries their own ID', async () => {
  const s = await setup({
    openToUsers: true,
    session: asUser('user-2'),
    appName: 'study-log',
    answers: [claudeMessage([toolUse('t1', 'study_log__list_workouts', { from: '2026-11-01', to: '2026-11-18' })], 'tool_use'), claudeMessage([text('Done.')])],
  });
  try {
    const res = await post(s, '/api/chat', BODY);
    assert.equal(res.status, 200);
    assert.deepEqual(parse(await res.text()).map((e) => e.type), ['start', 'tool_call', 'tool_result', 'text', 'done']);
    assert.equal(s.app.state.calls[0]?.caller.owner, 'user-2', 'the token subject is the session user, not AI_OWNER_ID');
    assert.equal(s.db.usage[0]![12], 'user-2', 'the usage row names the user');
    assert.equal(s.db.conversations.get('11111111-1111-4111-8111-111111111111')?.owner, 'user-2');
  } finally {
    await s.close();
  }
  const owner = await setup({ openToUsers: true, answers: [claudeMessage([toolUse('t1', 'workout_memo__list_workouts', {})], 'tool_use'), claudeMessage([text('Done.')])] });
  try {
    await (await post(owner, '/api/chat', BODY)).text();
    assert.equal(owner.app.state.calls[0]?.caller.owner, OWNER);
  } finally {
    await owner.close();
  }
});

test('with openToUsers another user is offered and can call no tool of an owner-only or unlisted app (#107)', async () => {
  for (const appName of ['workout-memo', 'health-log', 'not-listed-yet']) {
    const name = `${appName.replace(/-/g, '_')}__list_workouts`;
    const answers = () => [claudeMessage([toolUse('t1', name, {})], 'tool_use'), claudeMessage([text('Done.')])];
    const s = await setup({ openToUsers: true, appName, session: asUser('user-2'), answers: answers() });
    try {
      const events = parse(await (await post(s, '/api/chat', BODY)).text());
      assert.equal(s.requests[0]!.tools, undefined, appName);
      assert.deepEqual(events.map((e) => e.type), ['start', 'tool_result', 'text', 'done'], appName);
      assert.equal(events[1]!.ok, false);
      assert.equal(s.app.state.calls.length, 0, appName);
    } finally {
      await s.close();
    }
    const owner = await setup({ openToUsers: true, appName, answers: answers() });
    try {
      await (await post(owner, '/api/chat', BODY)).text();
      assert.equal(owner.app.state.calls[0]?.caller.owner, OWNER, appName);
    } finally {
      await owner.close();
    }
  }
});

test('openToUsers off: a second user still gets 403', async () => {
  const s = await setup({ session: asUser('user-2') });
  try {
    assert.equal((await post(s, '/api/chat', BODY)).status, 403);
  } finally {
    await s.close();
  }
});

test('a user over their own monthly limit gets the limit event; the owner is not limited per user', async () => {
  const s = await setup({ openToUsers: true, userLimit: 100, userTokens: { 'user-2': 100, [OWNER]: 5000 }, session: asUser('user-2'), answers: [claudeMessage([text('never sent')])] });
  try {
    const events = parse(await (await post(s, '/api/chat', BODY)).text());
    assert.deepEqual(events.map((e) => e.type), ['start', 'limit']);
    assert.equal(events[1]!.scope, 'user');
    assert.match(String(events[1]!.message), /used your monthly AI limit/);
    assert.equal(s.requests.length, 0, 'Claude was not called');
  } finally {
    await s.close();
  }
  const owner = await setup({ openToUsers: true, userLimit: 100, userTokens: { [OWNER]: 5000 }, answers: [claudeMessage([text('Hi.')])] });
  try {
    const events = parse(await (await post(owner, '/api/chat', BODY)).text());
    assert.equal(events.at(-1)?.type, 'done');
  } finally {
    await owner.close();
  }
  const shared = await setup({ openToUsers: true, userLimit: 100, usedTokens: 1000, session: asUser('user-2') });
  try {
    const events = parse(await (await post(shared, '/api/chat', BODY)).text());
    assert.equal(events[1]!.scope, 'service', 'the shared budget is checked first');
  } finally {
    await shared.close();
  }
});

test('GET /api/chat/usage answers the signed-in user their tokens and limit, and the owner no limit', async () => {
  const s = await setup({ openToUsers: true, userLimit: 200000, userTokens: { 'user-2': 1234 }, session: asUser('user-2') });
  try {
    const res = await fetch(`${s.base}/api/chat/usage`, { headers: { origin: ORIGIN, cookie: 'sirloinbh.session_token=abc' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    assert.deepEqual(await res.json(), { month: '2026-11', tokensUsed: 1234, tokenLimit: 200000 });
    assert.equal((await fetch(`${s.base}/api/chat/usage`, { headers: { origin: 'https://evil.example' } })).status, 403);
  } finally {
    await s.close();
  }
  const owner = await setup({ userLimit: 200000 });
  try {
    const body = (await (await fetch(`${owner.base}/api/chat/usage`)).json()) as { tokenLimit: unknown };
    assert.equal(body.tokenLimit, null);
  } finally {
    await owner.close();
  }
  const none = await setup({ session: async () => ({ status: 'none' as const }) });
  try {
    assert.equal((await fetch(`${none.base}/api/chat/usage`)).status, 401);
  } finally {
    await none.close();
  }
});

test('a user who starts too many turns in a minute gets 429; the owner is exempt', async () => {
  const s = await setup({ openToUsers: true, turnsPerMinute: 2, usedTokens: 1000, session: asUser('user-2') });
  try {
    assert.equal((await post(s, '/api/chat', BODY)).status, 200);
    assert.equal((await post(s, '/api/chat', BODY)).status, 200);
    const third = await post(s, '/api/chat', BODY);
    assert.equal(third.status, 429);
    assert.equal(third.headers.get('retry-after'), '60');
  } finally {
    await s.close();
  }
  const owner = await setup({ openToUsers: true, turnsPerMinute: 1, usedTokens: 1000 });
  try {
    for (let i = 0; i < 3; i += 1) assert.equal((await post(owner, '/api/chat', BODY)).status, 200);
  } finally {
    await owner.close();
  }
});

test('a change that is refused or not answered is sent as a security event, and an allowed one is not (#34)', async () => {
  const hits: string[][] = [];
  const events = { hit: (...args: string[]) => void hits.push(args), flush: async () => undefined, close: async () => undefined };
  const refused = await setup({ events, answers: [claudeMessage([toolUse('t1', 'workout_memo__add_workout', { date: '2026-11-18' })], 'tool_use'), claudeMessage([text('Okay.')])] });
  try {
    const first = await readUntil(await post(refused, '/api/chat', BODY), (e) => e.type === 'tool_call');
    await post(refused, '/api/chat/confirm', { conversationId: '11111111-1111-4111-8111-111111111111', callId: 't1', approve: false });
    for (;;) if ((await first.reader.read()).done) break;
    assert.deepEqual(hits, [['tool_call.refused', 'write_not_confirmed', 'workout_memo__add_workout']]);
    assert.equal(refused.app.state.calls.length, 0);
  } finally {
    await refused.close();
  }
  hits.length = 0;
  const timedOut = await setup({ events, confirmMs: 20, answers: [claudeMessage([toolUse('t1', 'workout_memo__add_workout', { date: '2026-11-18' })], 'tool_use'), claudeMessage([text('Okay.')])] });
  try {
    await (await post(timedOut, '/api/chat', BODY)).text();
    assert.equal(hits.length, 1, 'no answer counts as refused');
    assert.equal(timedOut.app.state.calls.length, 0);
  } finally {
    await timedOut.close();
  }
});

test('the monthly token cap follows the plan in the session, and a plan not listed gets the default (#34)', async () => {
  const withPlan = (id: string, plan: string): SessionCheck => async () => ({ status: 'ok', user: { id, email: null, plan } });
  const planTokenLimits = { free: 100, plus: 10_000 };
  const free = await setup({ openToUsers: true, userLimit: 5000, planTokenLimits, userTokens: { 'user-2': 500 }, session: withPlan('user-2', 'free'), answers: [claudeMessage([text('never sent')])] });
  try {
    const events = parse(await (await post(free, '/api/chat', BODY)).text());
    assert.deepEqual(events.map((e) => e.type), ['start', 'limit']);
    assert.equal(events[1]!.scope, 'user');
    assert.equal(free.requests.length, 0);
    const usage = (await (await fetch(`${free.base}/api/chat/usage`, { headers: { origin: ORIGIN, cookie: 'sirloinbh.session_token=abc' } })).json()) as { tokenLimit: number };
    assert.equal(usage.tokenLimit, 100);
  } finally {
    await free.close();
  }
  const plus = await setup({ openToUsers: true, userLimit: 5000, planTokenLimits, userTokens: { 'user-2': 500 }, session: withPlan('user-2', 'plus'), answers: [claudeMessage([text('Hi.')])] });
  try {
    assert.equal(parse(await (await post(plus, '/api/chat', BODY)).text()).at(-1)?.type, 'done');
  } finally {
    await plus.close();
  }
  const other = await setup({ openToUsers: true, userLimit: 400, planTokenLimits, userTokens: { 'user-2': 500 }, session: withPlan('user-2', 'unlisted'), answers: [claudeMessage([text('never sent')])] });
  try {
    assert.equal(parse(await (await post(other, '/api/chat', BODY)).text())[1]!.type, 'limit', 'the default applies');
  } finally {
    await other.close();
  }
});

test('the session check names the app, and a consent refusal is told apart from an outage', async () => {
  let sent: Headers | undefined;
  const check = createSessionCheck({ authUrl: 'http://auth.test', fetch: (async (_url: string, init?: RequestInit) => ((sent = new Headers(init?.headers)), new Response(JSON.stringify({ error: 'consent_required' }), { status: 403 }))) as typeof fetch });
  assert.deepEqual(await check('sirloinbh.session_token=abc'), { status: 'refused', reason: 'consent_required' });
  assert.equal(sent?.get('x-sirloinbh-app'), 'ai');
  const s = await setup({ openToUsers: true, session: check });
  try {
    const res = await fetch(`${s.base}/api/chat`, { method: 'POST', headers: HEADERS, body: JSON.stringify(BODY) });
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), {
      error: 'Accept the current terms before using the AI shell: https://auth.daysofme.com/consent',
      code: 'consent_required',
      consentUrl: `https://auth.daysofme.com/consent?returnTo=${encodeURIComponent(ORIGIN)}`,
    });
    assert.equal((await fetch(`${s.base}/api/chat/usage`, { headers: { origin: ORIGIN, cookie: HEADERS.cookie } })).status, 403);
    assert.equal(s.requests.length, 0);
  } finally {
    await s.close();
  }
});

test('quick capture, today and the weekly review lead to the consent page too', async () => {
  const session: SessionCheck = async () => ({ status: 'refused', reason: 'consent_required' });
  const pair = generateKeyPairSync('ed25519');
  const hub = new ToolHub({ apps: [], signer: createSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), owner: OWNER, log: () => {} });
  const { db } = fakeDb();
  const chat: ChatDeps = { session, store: new ChatStore(db), caller: undefined, hub, owner: OWNER, model: 'claude-opus-5-5', rootDomain: 'daysofme.com' };
  const app = createApp({ ping: async () => {}, apps: () => [], chat, capture: { session, caller: undefined, hub, owner: OWNER, model: chat.model }, today: { session, hub, owner: OWNER }, review: { session, db, owner: OWNER } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const path of ['/api/chat/capture', '/api/chat/capture/confirm', '/api/chat/today', '/api/chat/weekly-review', '/api/chat/confirm']) {
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: HEADERS, body: '{}' });
      assert.equal(res.status, 403, path);
      assert.equal(((await res.json()) as { code?: string }).code, 'consent_required', path);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

/** Every tool_use has its tool_result in the next message, as the Messages API requires. */
function assertPaired(messages: Anthropic.MessageParam[]) {
  messages.forEach((m, i) => {
    const blocks = typeof m.content === 'string' ? [] : m.content;
    const uses = blocks.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []));
    if (uses.length === 0) return;
    const next = messages[i + 1]?.content;
    const results = Array.isArray(next) ? next.flatMap((b) => (b.type === 'tool_result' ? [b.tool_use_id] : [])) : [];
    assert.deepEqual(results, uses, `message ${i}`);
  });
}

const CONVERSATION = '11111111-1111-4111-8111-111111111111';

/** Sends a turn, allows the write `t1` it asks for, and returns every event. */
async function allowWrite(s: Setup) {
  const first = await readUntil(await post(s, '/api/chat', BODY), (e) => e.type === 'tool_call');
  assert.equal((await post(s, '/api/chat/confirm', { conversationId: CONVERSATION, callId: 't1', approve: true })).status, 204);
  let raw = first.raw;
  for (;;) {
    const { done, value } = await first.reader.read();
    if (done) break;
    raw += first.decoder.decode(value, { stream: true });
  }
  return parse(raw);
}

test('a turn that fails after an approved write keeps the write in the history and says a change was made (#110)', async () => {
  const s = await setup({ answers: [claudeMessage([toolUse('t1', 'workout_memo__add_workout', { date: '2026-11-18' })], 'tool_use')] });
  try {
    const events = await allowWrite(s);
    assert.deepEqual(events.map((e) => e.type), ['start', 'tool_call', 'tool_result', 'error']);
    assert.match(String(events.at(-1)!.message), /A change was already made/);
    assert.doesNotMatch(String(events.at(-1)!.message), /Try again/);
    const saved = s.db.conversations.get(CONVERSATION)!.messages as Anthropic.MessageParam[];
    assert.deepEqual(saved.map((m) => m.role), ['user', 'assistant', 'user']);
    assertPaired(saved);

    // The next turn sends the kept steps back, so Claude knows the record exists.
    await (await post(s, '/api/chat', { ...BODY, conversationId: CONVERSATION })).text();
    const next = s.requests.at(-1)!.messages;
    assert.deepEqual(next.slice(0, 3), saved);
    assert.equal((next[3]!.content as Anthropic.TextBlockParam[])[1]?.text, 'hi');
    assertPaired(next);
    assert.equal(s.app.state.calls.length, 1, 'the write ran once');
  } finally {
    await s.close();
  }
});

test('a budget stop after an approved write says so in the limit event (#110)', async () => {
  const s = await setup({ answers: [claudeMessage([toolUse('t1', 'workout_memo__add_workout', { date: '2026-11-18' })], 'tool_use')] });
  const query = s.db.db.query;
  // The budget is used up as soon as the first request is recorded.
  s.db.db.query = async <R>(sql: string, values?: unknown[]) =>
    /sum\(input_tokens/.test(sql) && s.db.usage.length > 0 ? { rows: [{ total: '1000' }] as R[] } : query<R>(sql, values);
  try {
    const events = await allowWrite(s);
    assert.equal(events.at(-1)!.type, 'limit');
    assert.match(String(events.at(-1)!.message), /monthly AI limit is reached.*A change was already made/);
    assertPaired(s.db.conversations.get(CONVERSATION)!.messages as Anthropic.MessageParam[]);
  } finally {
    await s.close();
  }
});

test('a turn that fails after only reads or a refused write does not claim a change (#110)', async () => {
  for (const answer of [toolUse('t1', 'workout_memo__list_workouts', {}), toolUse('t1', 'workout_memo__add_workout', {})]) {
    const s = await setup({ confirmMs: 20, answers: [claudeMessage([answer], 'tool_use')] });
    try {
      const events = parse(await (await post(s, '/api/chat', BODY)).text());
      assert.equal(events.at(-1)!.message, 'The assistant could not answer. Try again.');
      assert.equal((s.db.conversations.get(CONVERSATION)!.messages as unknown[]).length, 3);
    } finally {
      await s.close();
    }
  }
});

test('a history that cannot be saved after a failed turn still ends with the error event (#110)', async () => {
  const s = await setup({ answers: [claudeMessage([toolUse('t1', 'workout_memo__list_workouts', {})], 'tool_use')] });
  const query = s.db.db.query;
  s.db.db.query = async <R>(sql: string, values?: unknown[]) => {
    if (/update chat_conversations/.test(sql)) throw new Error('db down');
    return query<R>(sql, values);
  };
  try {
    assert.equal(parse(await (await post(s, '/api/chat', BODY)).text()).at(-1)!.type, 'error');
  } finally {
    await s.close();
  }
});

test('an answer that was cut off or refused is shown and marked on done, and the conversation can go on (#108)', async () => {
  for (const [stop, sentence] of [['max_tokens', /cut off/], ['refusal', /declined/]] as const) {
    const s = await setup({ answers: [claudeMessage([text('Part'), toolUse('t1', 'workout_memo__add_workout', {})], stop), claudeMessage([text('Hi.')])] });
    try {
      const events = parse(await (await post(s, '/api/chat', BODY)).text());
      assert.deepEqual(events.map((e) => e.type), ['start', 'text', 'text', 'done']);
      assert.match(String(events[2]!.delta), sentence);
      assert.equal(events[3]!.stopped, stop);
      const next = parse(await (await post(s, '/api/chat', { ...BODY, conversationId: CONVERSATION })).text());
      assert.deepEqual(next.at(-1), { type: 'done', conversationId: CONVERSATION }, 'a finished answer has no mark');
      assertPaired(s.requests[1]!.messages);
      assert.equal(s.app.state.calls.length, 0);
    } finally {
      await s.close();
    }
  }
});

test('a conversation whose last request was too large takes no new turn, like one with too many messages (#117)', async () => {
  const big = claudeMessage([text('Long.')]);
  // 5,000 + 140,000 + 5,001 input tokens; the budget of the fake is not reached because its sum is fixed.
  big.usage = { ...big.usage, input_tokens: 5_000, cache_read_input_tokens: 140_000, cache_creation_input_tokens: 5_001 };
  const s = await setup({ answers: [claudeMessage([text('Short.')]), big] });
  const next = { ...BODY, conversationId: '11111111-1111-4111-8111-111111111111' };
  try {
    await (await post(s, '/api/chat', BODY)).text();
    assert.match(await (await post(s, '/api/chat', next)).text(), /"type":"done"/);
    const refused = await post(s, '/api/chat', next);
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { error: 'This conversation is too long: start a new one' });
    assert.equal(s.requests.length, 2);
  } finally {
    await s.close();
  }
});

test('a failed turn writes one line the daily report counts, without the prompt or the error text (#124)', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const s = await setup({ answers: [] });
  try {
    const res = await post(s, '/api/chat', { ...BODY, messages: [{ role: 'user', content: 'my secret diary' }] });
    assert.equal(parse(await res.text()).at(-1)!.type, 'error');
    const lines = logged.mock.calls.map((c) => String(c.arguments[0]));
    // The filter of deploy/report.sh: grep -F '"level":"error"'.
    assert.equal(lines.filter((l) => l.includes('"level":"error"')).length, 1);
    const { time: _time, ...line } = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.deepEqual(line, { level: 'error', event: 'chat_turn_failed', error: 'Error' });
  } finally {
    await s.close();
  }
});

test('an error no route caught is a JSON 500 with one error line; a bad body keeps its status and is not logged (#124)', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const s = await setup({ session: async () => Promise.reject(new TypeError('cookie abc')) });
  try {
    const bad = await fetch(`${s.base}/api/chat`, { method: 'POST', headers: HEADERS, body: '{' });
    assert.deepEqual([bad.status, await bad.json()], [400, { error: 'Invalid request' }]);
    assert.equal(logged.mock.callCount(), 0);
    const res = await post(s, '/api/chat', BODY);
    assert.deepEqual([res.status, await res.json()], [500, { error: 'Internal error' }]);
    const { time: _time, ...line } = JSON.parse(String(logged.mock.calls[0]!.arguments[0])) as Record<string, unknown>;
    assert.deepEqual(line, { level: 'error', event: 'request_error', method: 'POST', path: '/api/chat', error: 'TypeError' });
  } finally {
    await s.close();
  }
});

test('a body that is too large is a 413 that names the limit; a failing store is a JSON 500 with one line and no content (#120)', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const s = await setup();
  try {
    const large = await post(s, '/api/chat', { ...BODY, messages: [{ role: 'user', content: 'a'.repeat(40_000) }] });
    assert.deepEqual([large.status, await large.json()], [413, { error: 'The request body must be at most 32 kB' }]);
    assert.equal(logged.mock.callCount(), 0);
    s.db.db.query = async () => Promise.reject(new Error('connection lost near "secret words"'));
    const res = await post(s, '/api/chat', { ...BODY, messages: [{ role: 'user', content: 'secret words' }], conversationId: randomUUID() });
    assert.deepEqual([res.status, await res.json()], [500, { error: 'Internal error' }]);
    assert.equal(logged.mock.callCount(), 1);
    assert.doesNotMatch(String(logged.mock.calls[0]!.arguments[0]), /secret words/);
    assert.equal(s.requests.length, 0);
  } finally {
    await s.close();
  }
});

test('the shell chat keeps its limit of 8,000 characters (#118)', async () => {
  const s = await setup({ answers: [claudeMessage([text('Hi.')])] });
  const chat = async (length: number) => {
    const res = await post(s, '/api/chat', { ...BODY, messages: [{ role: 'user', content: 'a'.repeat(length) }] });
    await res.text();
    return res.status;
  };
  try {
    assert.deepEqual([await chat(8000), await chat(8001)], [200, 400]);
  } finally {
    await s.close();
  }
});

/** Waits until `done` holds; fails after 5 seconds. */
async function until(done: () => boolean) {
  for (let i = 0; !done(); i += 1) {
    if (i > 500) assert.fail('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('a closed stream stops the running Claude request, keeps the finished steps and frees the conversation (#116)', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const s = await setup({ answers: [claudeMessage([toolUse('t1', 'workout_memo__add_workout', { date: '2026-11-18' })], 'tool_use'), 'hang', claudeMessage([text('Hello again')])] });
  try {
    const first = await readUntil(await post(s, '/api/chat', BODY), (e) => e.type === 'tool_call');
    assert.equal((await post(s, '/api/chat/confirm', { conversationId: CONVERSATION, callId: 't1', approve: true })).status, 204);
    await until(() => s.requests.length === 2);
    await first.reader.cancel();
    await until(() => s.db.usage.length === 2);
    assert.equal(s.db.usage[1]![11], 'aborted');

    // The conversation takes a new turn, which knows about the change that was made.
    let next = await post(s, '/api/chat', { ...BODY, conversationId: CONVERSATION });
    for (let i = 0; next.status === 409 && i < 50; i += 1) next = await post(s, '/api/chat', { ...BODY, conversationId: CONVERSATION });
    assert.equal(parse(await next.text()).at(-1)!.type, 'done');
    assert.equal(s.requests.length, 3, 'the abandoned turn sent nothing more');
    assert.deepEqual(s.requests[2]!.messages.map((m) => m.role), ['user', 'assistant', 'user', 'user']);
    assertPaired(s.requests[2]!.messages);
    assert.equal(s.app.state.calls.length, 1);
    assert.equal(errors.mock.callCount(), 0, 'a user who leaves is no error');
  } finally {
    await s.close();
  }
});

test('a change that waits for Allow when the stream closes is refused, and Claude is not asked again (#116)', async () => {
  const s = await setup({ answers: [claudeMessage([toolUse('t1', 'workout_memo__add_workout', {}), toolUse('t2', 'workout_memo__list_workouts', {})], 'tool_use')] });
  try {
    const first = await readUntil(await post(s, '/api/chat', BODY), (e) => e.type === 'tool_call');
    await first.reader.cancel();
    const saved = () => s.db.conversations.get(CONVERSATION)!.messages as Anthropic.MessageParam[];
    await until(() => saved().length === 3);
    assertPaired(saved());
    assert.equal(s.app.state.calls.length, 0, 'the read after it does not run either');
    assert.equal(s.requests.length, 1);
  } finally {
    await s.close();
  }
});

test('the tools of the app a conversation began in stay first when the user moves to another app (#111)', () => {
  const now = new Date('2026-11-20T16:30:00Z');
  const history = [userTurn({ app: 'study-log', page: '/' }, now, 'hi'), { role: 'assistant' as const, content: 'Hello' }, userTurn({ app: 'money-ledger', page: '/' }, now, 'and now?')];
  assert.equal(conversationApp(history, 'workout-memo'), 'study-log');
  assert.equal(conversationApp([], 'workout-memo'), 'workout-memo');
  assert.equal(conversationApp([{ role: 'user', content: 'a history without the block' }], 'workout-memo'), 'workout-memo');
});

test('a message counts for the retention period even when its turn fails (#106)', async (t) => {
  t.mock.method(console, 'error', () => {});
  const s = await setup({ answers: [claudeMessage([text('Hello')])] });
  const touched: unknown[] = [];
  const query = s.db.db.query;
  s.db.db.query = async <R>(sql: string, values?: unknown[]) => {
    if (/update chat_conversations set updated_at = now\(\)/.test(sql)) touched.push(values);
    return query<R>(sql, values);
  };
  try {
    await (await post(s, '/api/chat', BODY)).text();
    // No answer is left, so this turn fails and saves nothing.
    assert.equal(parse(await (await post(s, '/api/chat', { ...BODY, conversationId: CONVERSATION })).text()).at(-1)!.type, 'error');
    assert.deepEqual(touched, [[CONVERSATION, OWNER]]);
  } finally {
    await s.close();
  }
});
