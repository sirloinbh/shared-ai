import assert from 'node:assert/strict';
import test from 'node:test';

import { createSecurityEvents, securityEventsFor } from '../src/security-events.js';

type Sent = { url: string; auth: string | null; body: { type: string; details: { key: string; count: number; window: string; top: string[] } } };

function sink(options: { status?: number; fail?: boolean } = {}) {
  const sent: Sent[] = [];
  const logs: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (options.fail) throw new Error('down');
    sent.push({ url, auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) });
    return new Response('{}', { status: options.status ?? 201 });
  }) as unknown as typeof fetch;
  const events = createSecurityEvents({ url: 'http://intake/events', token: 'tok', windowMs: 3_600_000, fetchImpl, log: (l) => logs.push(l) });
  return { events, sent, logs };
}

test('a burst of hits becomes one event per type and key, with a count and the top labels', async () => {
  const { events, sent } = sink();
  for (let i = 0; i < 1000; i += 1) events.hit('rate_limit.hit', 'ai_service');
  events.hit('tool_call.refused', 'caller-a', 'tool_x:not_available');
  events.hit('tool_call.refused', 'caller-a', 'tool_x:not_available');
  events.hit('tool_call.refused', 'caller-a', 'tool_y:not_available');
  await events.flush();
  await events.close();
  assert.equal(sent.length, 2);
  const burst = sent.find((s) => s.body.type === 'rate_limit.hit')!;
  assert.equal(burst.body.details.count, 1000);
  assert.equal(burst.body.details.window, '3600s');
  assert.equal(burst.auth, 'Bearer tok');
  const refused = sent.find((s) => s.body.type === 'tool_call.refused')!;
  assert.deepEqual(refused.body.details.top, ['tool_x:not_available', 'tool_y:not_available']);
});

test('nothing is sent when nothing was counted, and counts reset after a flush', async () => {
  const { events, sent } = sink();
  await events.flush();
  events.hit('ai.limit_reached', 'user');
  await events.flush();
  await events.flush();
  await events.close();
  assert.equal(sent.length, 1);
});

test('a failing or refusing intake never throws; it logs one line and drops the event', async () => {
  const down = sink({ fail: true });
  down.events.hit('ai.limit_reached', 'user');
  await down.events.close();
  assert.equal(down.logs.length, 1);
  assert.match(down.logs[0]!, /could not send ai\.limit_reached/);
  const refusing = sink({ status: 401 });
  refusing.events.hit('ai.limit_reached', 'user');
  await refusing.events.close();
  assert.match(refusing.logs[0]!, /answered 401/);
});

test('without a URL and a token the sink is a no-op', async () => {
  for (const [url, token] of [[undefined, undefined], ['http://x', undefined], [undefined, 'tok']] as const) {
    const events = securityEventsFor(url, token);
    events.hit('ai.limit_reached', 'user');
    await events.close();
  }
});
