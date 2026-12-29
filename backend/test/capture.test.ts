import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import type Anthropic from '@anthropic-ai/sdk';

import { createApp } from '../src/app.js';
import { capturePrompt } from '../src/capture.js';
import type { ChatStore } from '../src/chat-store.js';
import { ClaudeCaller, type MessagesClient } from '../src/claude.js';
import type { Db } from '../src/db.js';
import { ToolHub } from '../src/hub.js';
import type { SessionCheck } from '../src/session.js';
import { createSigner } from '../src/signing.js';
import { startFakeApp } from './fake-app.js';

const OWNER = 'user-1';
const HEADERS = { 'content-type': 'application/json', 'x-requested-with': 'ai-shell', origin: 'https://home.daysofme.com', cookie: 'sirloinbh.session_token=abc' };
const CAPTURE_ID = '22222222-2222-4222-8222-222222222222';

function message(content: Anthropic.ContentBlock[], stop: Anthropic.Message['stop_reason'] = 'tool_use'): Anthropic.Message {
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

async function setup(options: { answers?: Anthropic.Message[]; session?: SessionCheck; noClaude?: boolean; used?: number; ttlMs?: number } = {}) {
  const pair = generateKeyPairSync('ed25519');
  const signer = createSigner(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const app = await startFakeApp('workout-memo', createPublicKey(signer.publicKeyPem()));
  const hub = new ToolHub({ apps: [{ name: 'workout-memo', url: app.url }], signer, owner: OWNER, log: () => {} });
  await hub.refresh();
  const db: Db = {
    query: async <R>(sql: string) => {
      if (/sum\(input_tokens/.test(sql)) return { rows: [{ total: String(options.used ?? 0) }] as R[] };
      return { rows: [] as R[] };
    },
  };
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
  const server = createApp({
    ping: async () => {},
    apps: () => hub.apps(),
    chat: {
      session: async () => ({ status: 'ok', user: { id: OWNER, email: null } }),
      store: { create: async () => {}, load: async () => null, save: async () => {} } as unknown as ChatStore,
      caller: undefined,
      hub,
      owner: OWNER,
      model: 'claude-opus-5-5',
      rootDomain: 'daysofme.com',
    },
    capture: {
      session: options.session ?? (async () => ({ status: 'ok', user: { id: OWNER, email: null } })),
      caller: options.noClaude ? undefined : new ClaudeCaller({ client, db, monthlyTokenLimit: 1000, log: () => {} }),
      hub,
      owner: OWNER,
      model: 'claude-opus-5-5',
      newId: () => CAPTURE_ID,
      ...(options.ttlMs ? { ttlMs: options.ttlMs } : {}),
      now: () => new Date('2026-11-20T16:30:00Z'),
    },
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    app,
    requests,
    post: (path: string, body: unknown, headers: Record<string, string> = HEADERS) => fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) }),
    close: async () => {
      server.closeAllConnections();
      server.close();
      await app.close();
    },
  };
}

test('a sentence becomes proposals and nothing runs before the owner confirms', async () => {
  const s = await setup({ answers: [message([text('Logged.'), toolUse('toolu_1', 'workout_memo__add_workout', { date: '2026-11-21', title: 'bench 60kg 5x5' })])] });
  try {
    const res = await s.post('/api/chat/capture', { text: 'bench 60kg 5x5', context: { app: 'home' } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { captureId: string; proposals: { id: string; app: string; tool: string; input: unknown }[]; note: string };
    assert.equal(body.captureId, CAPTURE_ID);
    assert.deepEqual(body.proposals, [{ id: 'toolu_1', app: 'workout-memo', tool: 'add_workout', input: { date: '2026-11-21', title: 'bench 60kg 5x5' } }]);
    assert.equal(body.note, 'Logged.');
    // Only tools that change data are offered, and today's date reaches Claude.
    assert.deepEqual((s.requests[0]!.tools as Anthropic.Tool[]).map((t) => t.name), ['workout_memo__add_workout']);
    assert.match(String(s.requests[0]!.system), /2026-11-21/);
    assert.equal(s.app.state.calls.filter((c) => c.tool === 'add_workout').length, 0);

    const done = await s.post('/api/chat/capture/confirm', { captureId: body.captureId, approve: ['toolu_1'] });
    assert.equal(done.status, 200);
    const { results } = (await done.json()) as { results: { id: string; ok: boolean }[] };
    assert.deepEqual(results.map((r) => [r.id, r.ok]), [['toolu_1', true]]);
    const calls = s.app.state.calls.filter((c) => c.tool === 'add_workout');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.input, { date: '2026-11-21', title: 'bench 60kg 5x5' });
    assert.equal(calls[0]!.caller.client, 'capture');

    // The answer is one-time: confirming again records nothing.
    const again = await s.post('/api/chat/capture/confirm', { captureId: body.captureId, approve: ['toolu_1'] });
    assert.equal(again.status, 404);
    assert.equal(s.app.state.calls.filter((c) => c.tool === 'add_workout').length, 1);
  } finally {
    await s.close();
  }
});

test('only the approved proposals run, and an id the browser makes up is refused', async () => {
  const s = await setup({
    answers: [message([toolUse('a', 'workout_memo__add_workout', { date: '2026-11-21', title: 'one' }), toolUse('b', 'workout_memo__add_workout', { date: '2026-11-21', title: 'two' })])],
  });
  try {
    const first = (await (await s.post('/api/chat/capture', { text: 'two workouts' })).json()) as { captureId: string };
    const res = await s.post('/api/chat/capture/confirm', { captureId: first.captureId, approve: ['b', 'zzz'] });
    const { results } = (await res.json()) as { results: { id: string; ok: boolean }[] };
    assert.deepEqual(results.map((r) => [r.id, r.ok]), [['b', true], ['zzz', false]]);
    assert.deepEqual(s.app.state.calls.filter((c) => c.tool === 'add_workout').map((c) => c.input), [{ date: '2026-11-21', title: 'two' }]);
  } finally {
    await s.close();
  }
});

test('a read tool or an unknown tool from Claude is not proposed, and a plain answer proposes nothing', async () => {
  const s = await setup({ answers: [message([toolUse('r', 'workout_memo__list_workouts', { from: 'a', to: 'b' }), toolUse('x', 'nope__tool', {}), text('Which exercise?')])] });
  try {
    const body = (await (await s.post('/api/chat/capture', { text: 'hmm' })).json()) as { proposals: unknown[]; note: string };
    assert.deepEqual(body.proposals, []);
    assert.equal(body.note, 'Which exercise?');
  } finally {
    await s.close();
  }
});

test('a cut-off answer drops its last call and says the list may be incomplete; a refused one proposes nothing (#114)', async () => {
  const one = toolUse('a', 'workout_memo__add_workout', { date: '2026-11-21', title: 'one' });
  const partial = toolUse('b', 'workout_memo__add_workout', { date: '2026-11-21' });
  const s = await setup({
    answers: [message([one, partial], 'max_tokens'), message([partial], 'max_tokens'), message([one, text('Also')], 'max_tokens'), message([text('No.'), one], 'refusal')],
  });
  const capture = async () => (await (await s.post('/api/chat/capture', { text: 'a long note' })).json()) as { captureId: string; proposals: { id: string }[]; note: string };
  try {
    const cut = await capture();
    assert.deepEqual(cut.proposals.map((p) => p.id), ['a']);
    assert.match(cut.note, /^\(The list may be incomplete/);
    // The dropped call is not kept for the confirm either.
    const { results } = (await (await s.post('/api/chat/capture/confirm', { captureId: cut.captureId, approve: ['b'] })).json()) as { results: { ok: boolean }[] };
    assert.deepEqual(results.map((r) => r.ok), [false]);
    assert.deepEqual((await capture()).proposals, []);
    // Cut off in the text after a call: that call is complete.
    const later = await capture();
    assert.deepEqual(later.proposals.map((p) => p.id), ['a']);
    assert.match(later.note, /^Also\n\n\(The list may be incomplete/);
    const refused = await capture();
    assert.deepEqual(refused.proposals, []);
    assert.match(refused.note, /declined/);
    assert.equal(s.app.state.calls.filter((c) => c.tool === 'add_workout').length, 0);
  } finally {
    await s.close();
  }
});

test('the request needs the owner, the header, a body, a key and budget', async () => {
  const s = await setup({ session: async () => ({ status: 'ok', user: { id: 'someone-else', email: null } }) });
  try {
    assert.equal((await s.post('/api/chat/capture', { text: 'x' })).status, 403);
    assert.equal((await s.post('/api/chat/capture', { text: 'x' }, { ...HEADERS, 'x-requested-with': '' })).status, 403);
    assert.equal((await s.post('/api/chat/capture/confirm', { captureId: CAPTURE_ID, approve: [] })).status, 403);
  } finally {
    await s.close();
  }
  const none = await setup({ session: async () => ({ status: 'none' }) });
  try {
    assert.equal((await none.post('/api/chat/capture', { text: 'x' })).status, 401);
  } finally {
    await none.close();
  }
  const ok = await setup({ noClaude: true });
  try {
    assert.equal((await ok.post('/api/chat/capture', { text: '' })).status, 400);
    assert.equal((await ok.post('/api/chat/capture', { text: 'x' })).status, 503);
    assert.equal((await ok.post('/api/chat/capture', { text: 'x' }, { ...HEADERS, origin: 'https://evil.example' })).status, 403);
  } finally {
    await ok.close();
  }
  const over = await setup({ used: 5000 });
  try {
    const limited = await over.post('/api/chat/capture', { text: 'x' });
    assert.equal(limited.status, 429);
    const body = (await limited.json()) as { error: string; resetsAt: string };
    assert.match(body.error, /It resets on \w+ 1, \d{4}\.$/);
    assert.match(body.resetsAt, /-01T00:00:00\.000Z$/);
  } finally {
    await over.close();
  }
});

test('the prompt tells Claude to confirm nothing itself and to use the owner\'s date', () => {
  const prompt = capturePrompt(new Date('2026-11-20T16:30:00Z'));
  assert.match(prompt, /2026-11-21/);
  assert.match(prompt, /confirms every call/);
});

const addWorkout = (id: string) => toolUse(id, 'workout_memo__add_workout', { date: '2026-11-21', title: id });

test('a second confirm of the same capture is refused and the app is called once', async () => {
  const s = await setup({ answers: [message([addWorkout('a')])] });
  try {
    const { captureId } = (await (await s.post('/api/chat/capture', { text: 'one workout' })).json()) as { captureId: string };
    assert.equal((await s.post('/api/chat/capture/confirm', { captureId, approve: ['a'] })).status, 200);
    assert.equal((await s.post('/api/chat/capture/confirm', { captureId, approve: ['a'] })).status, 404);
    assert.equal(s.app.state.calls.filter((c) => c.tool === 'add_workout').length, 1);
  } finally {
    await s.close();
  }
});

test('proposals that waited longer than the TTL are gone', async () => {
  const s = await setup({ answers: [message([addWorkout('a')])], ttlMs: 20 });
  try {
    const { captureId } = (await (await s.post('/api/chat/capture', { text: 'one workout' })).json()) as { captureId: string };
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await s.post('/api/chat/capture/confirm', { captureId, approve: ['a'] })).status, 404);
    assert.equal(s.app.state.calls.filter((c) => c.tool === 'add_workout').length, 0);
  } finally {
    await s.close();
  }
});

test('a repeated id in approve runs once', async () => {
  const s = await setup({ answers: [message([addWorkout('a')])] });
  try {
    const { captureId } = (await (await s.post('/api/chat/capture', { text: 'one workout' })).json()) as { captureId: string };
    const res = await s.post('/api/chat/capture/confirm', { captureId, approve: ['a', 'a'] });
    const { results } = (await res.json()) as { results: { id: string; ok: boolean }[] };
    assert.deepEqual(results.map((r) => [r.id, r.ok]), [['a', true]]);
    assert.equal(s.app.state.calls.filter((c) => c.tool === 'add_workout').length, 1);
  } finally {
    await s.close();
  }
});

test('an app that fails gives ok false for that proposal and the answer is still 200', async () => {
  const s = await setup({ answers: [message([addWorkout('a')])] });
  try {
    const { captureId } = (await (await s.post('/api/chat/capture', { text: 'one workout' })).json()) as { captureId: string };
    s.app.state.down = true;
    const res = await s.post('/api/chat/capture/confirm', { captureId, approve: ['a'] });
    assert.equal(res.status, 200);
    const { results } = (await res.json()) as { results: { id: string; ok: boolean; summary: string }[] };
    assert.equal(results.length, 1);
    assert.equal(results[0]!.ok, false);
    assert.match(results[0]!.summary, /workout-memo/);
  } finally {
    await s.close();
  }
});
