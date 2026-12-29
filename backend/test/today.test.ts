import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createApp } from '../src/app.js';
import type { ChatStore } from '../src/chat-store.js';
import type { HubTool, ToolHub } from '../src/hub.js';
import type { SessionCheck } from '../src/session.js';
import { collectCards, summaryTools } from '../src/today.js';

const OWNER = 'user-1';
const HEADERS = { 'content-type': 'application/json', 'x-requested-with': 'ai-shell', origin: 'https://home.daysofme.com', cookie: 'sirloinbh.session_token=abc' };

const tool = (app: string, name: string, readOnly = true, scope = `${app}:read`): HubTool => ({
  name: `${app.replace(/-/g, '_')}__${name}`,
  app,
  tool: name,
  description: name,
  inputSchema: { type: 'object' },
  scope,
  annotations: { readOnlyHint: readOnly, destructiveHint: false },
});
const good = (headline: string) => ({ date: '2026-12-07', headline, items: [{ label: 'Sets', value: '14' }], empty: false, path: '/today' });

function fakeHub(answers: Record<string, unknown | Error>, tools: HubTool[], down: HubTool[] = []) {
  const calls: { name: string; input: unknown; client: string }[] = [];
  const hub = {
    list: () => tools,
    downTools: () => down,
    call: async (name: string, input: unknown, context: { client: string }) => {
      calls.push({ name, input, client: context.client });
      const answer = answers[name];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as ToolHub;
  return { hub, calls };
}

async function serve(hub: ToolHub, session?: SessionCheck, withToday = true) {
  const server = createApp({
    ping: async () => {},
    apps: () => [],
    chat: {
      session: async () => ({ status: 'ok', user: { id: OWNER, email: null } }),
      store: {} as unknown as ChatStore,
      caller: undefined,
      hub,
      owner: OWNER,
      model: 'claude-opus-5-5',
      rootDomain: 'daysofme.com',
    },
    ...(withToday ? { today: { session: session ?? (async () => ({ status: 'ok', user: { id: OWNER, email: null } })), hub, owner: OWNER } } : {}),
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    post: (headers: Record<string, string> = HEADERS) => fetch(`${base}/api/chat/today`, { method: 'POST', headers, body: '{}' }),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test('only read-only today_summary tools with a read scope are called', () => {
  const { hub } = fakeHub({}, [tool('workout-memo', 'today_summary'), tool('study-log', 'list_study_logs'), tool('health-log', 'today_summary', false), tool('home-x', 'today_summary', true, 'home-x:write')]);
  assert.deepEqual(summaryTools(hub.list()).map((t) => t.name), ['workout_memo__today_summary']);
});

test('one card per app, sorted, and a bad or missing answer becomes an error card without hiding the others', async () => {
  const tools = [tool('study-log', 'today_summary'), tool('workout-memo', 'today_summary'), tool('health-log', 'today_summary'), tool('money-ledger', 'today_summary')];
  const { hub, calls } = fakeHub(
    {
      study_log__today_summary: good('90 minutes'),
      workout_memo__today_summary: { ...good('x'), path: '//evil.example' },
      health_log__today_summary: new Error('boom: secret detail'),
      money_ledger__today_summary: good('9,000 KRW'),
    },
    tools,
  );
  const cards = await collectCards(hub);
  assert.deepEqual(cards.map((c) => c.app), ['health-log', 'money-ledger', 'study-log', 'workout-memo']);
  assert.deepEqual(cards[0], { app: 'health-log', error: 'The app did not answer' });
  assert.deepEqual(cards[3], { app: 'workout-memo', error: 'The app answered in an unexpected shape' });
  assert.deepEqual(cards[2], { app: 'study-log', summary: good('90 minutes') });
  assert.ok(calls.every((c) => c.client === 'home' && JSON.stringify(c.input) === '{}'));
  assert.ok(!JSON.stringify(cards).includes('secret detail'), 'an error never leaks the app message');
});

test('an app that served a summary and is down now has an error card; one without a summary has none (#119)', async () => {
  const { hub, calls } = fakeHub({ study_log__today_summary: good('90 minutes') }, [tool('study-log', 'today_summary')], [tool('health-log', 'today_summary'), tool('health-log', 'list_meals'), tool('job-hunt', 'list_jobs')]);
  assert.deepEqual(await collectCards(hub), [{ app: 'health-log', error: 'The app did not answer' }, { app: 'study-log', summary: good('90 minutes') }]);
  assert.equal(calls.length, 1);
});

test('the contract limits are enforced: long headline, more than 4 items, relative path', async () => {
  const bad = [
    { ...good('x'), headline: 'h'.repeat(81) },
    { ...good('x'), items: Array.from({ length: 5 }, (_, i) => ({ label: `l${i}`, value: 'v' })) },
    { ...good('x'), path: 'today' },
    { ...good('x'), empty: 'yes' },
  ];
  for (const answer of bad) {
    const { hub } = fakeHub({ study_log__today_summary: answer }, [tool('study-log', 'today_summary')]);
    assert.equal(((await collectCards(hub))[0] as { error?: string }).error, 'The app answered in an unexpected shape');
  }
});

test('POST /api/chat/today needs the guard header and the owner, and answers the cards', async () => {
  const { hub } = fakeHub({ study_log__today_summary: good('90 minutes') }, [tool('study-log', 'today_summary')]);
  const s = await serve(hub);
  try {
    const ok = await s.post();
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { cards: [{ app: 'study-log', summary: good('90 minutes') }] });
    assert.equal((await s.post({ 'content-type': 'application/json', cookie: 'a=b' })).status, 403);
    assert.equal((await s.post({ ...HEADERS, origin: 'https://evil.example' })).status, 403);
  } finally {
    s.close();
  }
});

test('sign-in problems answer 401, 403 and 503, and without the option the route is 404', async () => {
  const { hub } = fakeHub({}, []);
  for (const [session, status] of [
    [async () => ({ status: 'none' }), 401],
    [async () => ({ status: 'ok', user: { id: 'someone-else', email: null } }), 403],
    [async () => ({ status: 'unavailable' }), 503],
  ] as [SessionCheck, number][]) {
    const s = await serve(hub, session);
    try {
      assert.equal((await s.post()).status, status);
    } finally {
      s.close();
    }
  }
  const off = await serve(hub, undefined, false);
  try {
    assert.equal((await off.post()).status, 404);
  } finally {
    off.close();
  }
});
