import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import { REGISTRY_APPS } from '../src/apps.generated.js';
import { toolApps } from '../src/apps.js';
import { openAppsView } from '../src/loop.js';
import { hubToolName, parseToolList, ToolCallError, ToolHub } from '../src/hub.js';
import { createSigner, pemFromEnv, TOKEN_SECONDS } from '../src/signing.js';
import { MAX_TOKEN_SECONDS, startFakeApp, verifyCallToken, WORKOUT_TOOLS } from './fake-app.js';

const pair = generateKeyPairSync('ed25519');
const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const signer = createSigner(privatePem);
const publicKey = createPublicKey(signer.publicKeyPem());
const quiet = () => {};

test('a signed call token passes the app check with the owner, client, and scopes', () => {
  const token = signer.sign({ app: 'workout-memo', owner: 'user-1', client: 'stdio', scopes: ['workout-memo:read', 'workout-memo:write'], tool: 'add_workout' });
  const verified = verifyCallToken(token, publicKey, 'workout-memo');
  assert.deepEqual([verified.owner, verified.client, verified.scopes, verified.tool], ['user-1', 'stdio', ['workout-memo:read', 'workout-memo:write'], 'add_workout']);
  assert.match(verified.jti ?? '', /^[0-9a-f-]{36}$/);
  const again = signer.sign({ app: 'workout-memo', owner: 'user-1', client: 'stdio', scopes: [], tool: 'add_workout' });
  assert.notEqual(verifyCallToken(again, publicKey, 'workout-memo').jti, verified.jti, 'every token has its own jti');
  const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { iat: number; exp: number; iss: string };
  assert.equal(claims.iss, 'shared-ai');
  assert.equal(claims.exp - claims.iat, TOKEN_SECONDS);
  assert.ok(TOKEN_SECONDS <= MAX_TOKEN_SECONDS, 'apps reject longer tokens');
});

test('a call token is only for its app, and expires', () => {
  const token = signer.sign({ app: 'workout-memo', owner: 'user-1', client: 'stdio', scopes: [], tool: 'list_workouts' });
  assert.throws(() => verifyCallToken(token, publicKey, 'study-log'), /not for this app/);
  const old = signer.sign({ app: 'workout-memo', owner: 'user-1', client: 'stdio', scopes: [], tool: 'list_workouts' }, Date.now() - 10 * 60_000);
  assert.throws(() => verifyCallToken(old, publicKey, 'workout-memo'), /expired/);
  const other = createPublicKey(generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }));
  assert.throws(() => verifyCallToken(token, other, 'workout-memo'), /Invalid call token/);
});

test('the signing key may come as one line with \\n escapes, and must be Ed25519', () => {
  const oneLine = privatePem.trim().replace(/\n/g, '\\n');
  assert.equal(pemFromEnv(oneLine), privatePem);
  assert.equal(createSigner(oneLine).publicKeyPem(), signer.publicKeyPem());
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.throws(() => createSigner(rsa), /Ed25519/);
});

test('hub tool names carry the app prefix in snake_case', () => {
  assert.equal(hubToolName('workout-memo', 'list_workouts'), 'workout_memo__list_workouts');
  assert.equal(hubToolName('dev-career-portfolio', 'list_projects'), 'dev_career_portfolio__list_projects');
});

test('the default app list is the registry apps at <app>-api:<api port>, and AI_TOOL_APPS overrides it', () => {
  // The registry list is generated centrally and grows with each new app, so compare with it, not a fixed count.
  const apps = toolApps({});
  assert.ok(apps.length > 0);
  assert.deepEqual(apps, REGISTRY_APPS.map(([name, port]) => ({ name, url: `http://${name}-api:${port}` })));
  assert.deepEqual(apps[0], { name: 'workout-memo', url: 'http://workout-memo-api:3101' });
  assert.deepEqual(toolApps({ AI_TOOL_APPS: 'workout-memo=http://127.0.0.1:9/' }), [{ name: 'workout-memo', url: 'http://127.0.0.1:9' }]);
  assert.throws(() => toolApps({ AI_TOOL_APPS: 'workout-memo' }), /bad entry/);
});

test('a tool list with a wrong app, name, schema, or scope is refused', () => {
  assert.equal(parseToolList('workout-memo', { app: 'workout-memo', tools: WORKOUT_TOOLS }).length, 2);
  assert.throws(() => parseToolList('workout-memo', { app: 'study-log', tools: [] }), /for app/);
  const tool = WORKOUT_TOOLS[0]!;
  assert.throws(() => parseToolList('workout-memo', { app: 'workout-memo', tools: [{ ...tool, name: 'List' }] }), /invalid name/);
  assert.throws(() => parseToolList('workout-memo', { app: 'workout-memo', tools: [{ ...tool, inputSchema: [] }] }), /inputSchema/);
  assert.throws(() => parseToolList('workout-memo', { app: 'workout-memo', tools: [{ ...tool, scope: 'study-log:read' }] }), /scope/);
});

test('the scope decides whether a tool is a write: an app cannot mark a write tool read-only (#34)', () => {
  const [read, write] = WORKOUT_TOOLS as [(typeof WORKOUT_TOOLS)[0], (typeof WORKOUT_TOOLS)[1]];
  const lying = { ...write, annotations: { readOnlyHint: true, destructiveHint: false } };
  const tools = parseToolList('workout-memo', { app: 'workout-memo', tools: [read, lying, { ...write, name: 'no_annotations', annotations: undefined }] });
  assert.deepEqual(tools[0]!.annotations, { readOnlyHint: true, destructiveHint: false });
  assert.deepEqual(tools[1]!.annotations, { readOnlyHint: false, destructiveHint: true });
  assert.deepEqual(tools[2]!.annotations, { readOnlyHint: false, destructiveHint: true });
  const readLabeledWrite = parseToolList('workout-memo', { app: 'workout-memo', tools: [{ ...read, annotations: { readOnlyHint: false, destructiveHint: true } }] });
  assert.deepEqual(readLabeledWrite[0]!.annotations, { readOnlyHint: true, destructiveHint: false }, 'a read-scope tool changes nothing');
});

test('the hub lists the tools of apps that answer and leaves out the others', async () => {
  const app = await startFakeApp('workout-memo', publicKey);
  try {
    const hub = new ToolHub({ apps: [{ name: 'workout-memo', url: app.url }, { name: 'study-log', url: 'http://127.0.0.1:9' }], signer, owner: 'user-1', log: quiet });
    await hub.refresh();
    assert.deepEqual(hub.apps(), ['workout-memo']);
    assert.deepEqual(hub.list().map((t) => t.name), ['workout_memo__add_workout', 'workout_memo__list_workouts']);
    const list = hub.get('workout_memo__list_workouts')!;
    assert.equal(list.app, 'workout-memo');
    assert.equal(list.tool, 'list_workouts');
    assert.deepEqual(list.annotations, { readOnlyHint: true, destructiveHint: false });
    // Listing needs a valid token but grants no scope.
    assert.deepEqual(app.state.lists[0], { owner: 'user-1', client: 'shared-ai', scopes: [] });
  } finally {
    await app.close();
  }
});

test('an app that stops answering drops out, comes back when it answers, and each change is announced', async () => {
  const app = await startFakeApp('workout-memo', publicKey);
  try {
    const lines: string[] = [];
    const hub = new ToolHub({ apps: [{ name: 'workout-memo', url: app.url }], signer, owner: 'user-1', log: (l) => lines.push(l) });
    let changes = 0;
    hub.onChange(() => changes++);
    await hub.refresh();
    await hub.refresh();
    assert.equal(changes, 1, 'an unchanged list is not announced');
    app.state.down = true;
    await hub.refresh();
    assert.deepEqual(hub.list(), []);
    assert.match(lines.join('\n'), /"level":"warn","event":"hub_app_dropped","app":"workout-memo","reason":"HTTP 503"/);
    app.state.down = false;
    app.state.tools = [WORKOUT_TOOLS[0]];
    await hub.refresh();
    assert.deepEqual(hub.list().map((t) => t.name), ['workout_memo__list_workouts']);
    assert.equal(changes, 3);
  } finally {
    await app.close();
  }
});

test('the hub tells an app that is down apart from an unknown tool, and remembers its tools (#119)', async () => {
  const app = await startFakeApp('workout-memo', publicKey);
  try {
    // study-log never answered since the start; no list is known, only its prefix.
    const hub = new ToolHub({ apps: [{ name: 'workout-memo', url: app.url }, { name: 'study-log', url: 'http://127.0.0.1:9' }], signer, owner: 'user-1', log: quiet });
    await hub.refresh();
    assert.deepEqual(hub.downTools(), []);
    assert.equal(hub.downApp('workout_memo__nothing_here'), undefined);
    assert.equal(hub.downApp('study_log__list_logs'), 'study-log');
    const status = (name: string) => hub.call(name, {}, { client: 'stdio' }).then(() => 200, (err: ToolCallError) => [err.status, err.message]);
    assert.deepEqual(await status('workout_memo__nothing_here'), [404, 'Unknown tool workout_memo__nothing_here']);
    app.state.down = true;
    await hub.refresh();
    assert.deepEqual(hub.list(), []);
    assert.deepEqual(hub.downTools().map((t) => t.tool).sort(), ['add_workout', 'list_workouts']);
    assert.deepEqual(await status('workout_memo__list_workouts'), [503, 'workout-memo is not answering now. Try again in a few minutes.']);
    app.state.down = false;
    await hub.refresh();
    assert.deepEqual(hub.downTools(), []);
    assert.equal(await status('workout_memo__list_workouts'), 200);
  } finally {
    await app.close();
  }
});

test('a call goes to the app with a token for that app, the client, and only the scope the tool needs', async () => {
  const app = await startFakeApp('workout-memo', publicKey);
  try {
    const hub = new ToolHub({ apps: [{ name: 'workout-memo', url: app.url }], signer, owner: 'user-1', log: quiet });
    await hub.refresh();
    const result = await hub.call('workout_memo__add_workout', { date: '2026-11-18' }, { client: 'stdio' });
    assert.deepEqual(result, { tool: 'add_workout', echo: { date: '2026-11-18' } });
    assert.deepEqual(app.state.calls[0], {
      tool: 'add_workout',
      caller: { owner: 'user-1', client: 'stdio', scopes: ['workout-memo:write'] },
      input: { date: '2026-11-18' },
    });
    await hub.call('workout_memo__list_workouts', { from: '2026-11-01', to: '2026-11-18' }, { client: 'stdio' });
    assert.deepEqual(app.state.calls[1]?.caller.scopes, ['workout-memo:read'], 'a read call carries no write scope');
  } finally {
    await app.close();
  }
});

test('the app decides the scope; its refusal and unknown tools come back as ToolCallError', async () => {
  const app = await startFakeApp('workout-memo', publicKey);
  try {
    const hub = new ToolHub({ apps: [{ name: 'workout-memo', url: app.url }], signer, owner: 'user-1', log: quiet });
    await hub.refresh();
    // A scope the caller does not hold is not granted; the app refuses the call.
    await assert.rejects(
      hub.call('workout_memo__add_workout', {}, { client: 'ai-shell', scopes: ['workout-memo:read', 'study-log:write'] }),
      (err: unknown) => err instanceof ToolCallError && err.status === 502 && /^workout-memo refused .*workout-memo:write/.test(err.message),
    );
    await assert.rejects(hub.call('workout_memo__nothing', {}, { client: 'stdio' }), (err: unknown) => err instanceof ToolCallError && err.status === 404);
    app.state.down = true;
    await assert.rejects(hub.call('workout_memo__list_workouts', {}, { client: 'stdio' }), (err: unknown) => err instanceof ToolCallError && err.status === 503);
  } finally {
    await app.close();
  }
});

test('two refreshes started together join one run: one list request per app', async () => {
  const one = await startFakeApp('workout-memo', publicKey);
  const two = await startFakeApp('study-log', publicKey, [{ ...WORKOUT_TOOLS[0]!, scope: 'study-log:read' }]);
  try {
    const hub = new ToolHub({ apps: [{ name: 'workout-memo', url: one.url }, { name: 'study-log', url: two.url }], signer, owner: 'user-1', log: quiet });
    const first = hub.refresh();
    const second = hub.refresh();
    assert.equal(first, second, 'the second call joins the running refresh');
    await Promise.all([first, second]);
    assert.equal(one.state.lists.length, 1);
    assert.equal(two.state.lists.length, 1);
    // Once the run is over, the next refresh starts a new one.
    await hub.refresh();
    assert.equal(one.state.lists.length, 2);
  } finally {
    await one.close();
    await two.close();
  }
});

test('a call for another user never reaches an owner-only or unlisted app (#107)', async () => {
  for (const name of ['workout-memo', 'study-log', 'not-listed-yet']) {
    const app = await startFakeApp(name, publicKey, WORKOUT_TOOLS.map((t) => ({ ...t, scope: t.scope.replace('workout-memo', name) })));
    const hub = new ToolHub({ apps: [{ name, url: app.url }], signer, owner: 'user-1', log: quiet });
    try {
      await hub.refresh();
      const tool = hubToolName(name, 'list_workouts');
      const open = name === 'study-log';
      const view = openAppsView(hub);
      assert.equal(view.list().length > 0, open, name);
      assert.equal(view.get(tool) !== undefined, open, name);
      for (const call of [() => hub.call(tool, {}, { client: 'ai-shell', owner: 'user-2' }), async () => view.call(tool, {}, { client: 'ai-shell', owner: 'user-2' })]) {
        if (open) await call();
        else await assert.rejects(call, (err: unknown) => err instanceof ToolCallError && err.status === 403);
      }
      assert.equal(app.state.calls.length, open ? 2 : 0, name);
      await hub.call(tool, {}, { client: 'ai-shell' });
      assert.equal(app.state.calls.at(-1)?.caller.owner, 'user-1');
    } finally {
      await app.close();
    }
  }
});

test('a write without an answer has an unknown outcome; a read, or a request that never left, has not (#110)', async () => {
  const app = await startFakeApp('workout-memo', publicKey);
  try {
    let failure: Error = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const hub = new ToolHub({
      apps: [{ name: 'workout-memo', url: app.url }],
      signer,
      owner: 'user-1',
      log: quiet,
      fetch: (async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') throw failure;
        return fetch(url, init);
      }) as typeof fetch,
    });
    await hub.refresh();
    const outcome = (tool: string) =>
      hub.call(tool, {}, { client: 'ai-shell' }).then(
        () => assert.fail('must throw'),
        (err: ToolCallError) => [err.status, err.outcomeUnknown, /unknown whether the change was made/.test(err.message)],
      );
    assert.deepEqual(await outcome('workout_memo__add_workout'), [503, true, true]);
    assert.deepEqual(await outcome('workout_memo__list_workouts'), [503, false, false]);
    failure = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    assert.deepEqual(await outcome('workout_memo__add_workout'), [503, true, true]);
    failure = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    assert.deepEqual(await outcome('workout_memo__add_workout'), [503, false, false]);
  } finally {
    await app.close();
  }
});

test('an abort stops a read but never a change that is running (#116)', async () => {
  const app = await startFakeApp('workout-memo', publicKey);
  try {
    const signals: AbortSignal[] = [];
    const hub = new ToolHub({
      apps: [{ name: 'workout-memo', url: app.url }],
      signer,
      owner: 'user-1',
      log: quiet,
      fetch: (async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') signals.push(init.signal!);
        return fetch(url, { ...init, signal: null });
      }) as typeof fetch,
    });
    await hub.refresh();
    const gone = new AbortController();
    await hub.call('workout_memo__list_workouts', {}, { client: 'ai-shell', signal: gone.signal });
    await hub.call('workout_memo__add_workout', {}, { client: 'ai-shell', signal: gone.signal });
    gone.abort();
    assert.deepEqual(signals.map((s) => s.aborted), [true, false]);
  } finally {
    await app.close();
  }
});
