// The AI shell's HTTP API (#612, ADR-0017):
//   POST /api/chat          one conversation turn, answered as a server-sent event stream
//   POST /api/chat/confirm  the owner's answer to a tool call that changes data
// Browser access: the shared session cookie (checked with shared-auth), CORS only for <app>.<root domain> with
// credentials, and the header `X-Requested-With: ai-shell` on every POST (a custom header forces a CORS preflight,
// so a foreign page cannot send it). Only the owner (AI_OWNER_ID) may chat, unless `openToUsers` lets every signed-in user in (#77); tool calls then carry the session user's ID. Events, one JSON object per `data:` line:
//   start {conversationId}  text {delta}  tool_call {id, app, tool, input, readOnly, needsConfirmation}  tool_result {id, ok, summary}
//   limit {message, scope, resetsAt}  error {message}  done {conversationId, stopped?}   (stopped: `max_tokens` or `refusal`, an unfinished answer; scope: `user` for the user's own limit, `service` for the shared one)
// GET /api/chat/usage answers the signed-in user's tokens this month and their limit (#77).
// `start` comes first: the shell needs the id to answer a confirmation (POST /api/chat/confirm) while the stream is
// still open, because `done` is sent only after that answer (#907).
import { randomUUID } from 'node:crypto';

import type Anthropic from '@anthropic-ai/sdk';
import express, { type Request, type Response, Router } from 'express';
import { z } from 'zod';

import { BudgetExceededError, type ClaudeCaller, limitMessage } from './claude.js';
import type { ChatStore } from './chat-store.js';
import type { Db } from './db.js';
import type { ToolHub } from './hub.js';
import { logError } from './log.js';
import { openAppsView, runToolLoop, type TurnChange, type TurnProgress, withoutThinking } from './loop.js';
import type { SessionCheck, SessionUser } from './session.js';
import type { SecurityEventSink } from './security-events.js';
import { monthStart, userMonthTokens } from './usage.js';

export type ChatDeps = {
  session: SessionCheck;
  store: ChatStore;
  /** Undefined while no Claude key is set: the route answers 503. */
  caller: ClaudeCaller | undefined;
  hub: ToolHub;
  /** The owner's user ID (AI_OWNER_ID): always may chat and has no per-user token limit. */
  owner: string;
  /** Every signed-in user may chat, with tool calls for their own ID (AI_OPEN_TO_USERS). Default: only the owner. */
  openToUsers?: boolean;
  /** The per-user monthly token limit shown by GET /api/chat/usage (AI_USER_MONTHLY_TOKEN_LIMIT). The caller enforces it. */
  userMonthlyTokenLimit?: number | undefined;
  /** Tokens per month by plan (AI_PLAN_TOKEN_LIMITS); a plan not listed gets `userMonthlyTokenLimit` (#34). */
  planTokenLimits?: Record<string, number>;
  /** Turns one user (not the owner) may start per minute (default 20) and run at the same time (default 2). The monthly token limit alone does not stop a burst. */
  userTurnsPerMinute?: number;
  userMaxConcurrent?: number;
  /** Security events (#1606): limit reached, account refused. Left out: none. */
  events?: SecurityEventSink;
  /** For GET /api/chat/usage. Left out, that route answers 404. */
  db?: Db;
  model: string;
  /** Subdomains of this domain may call from a browser. Unset: none. */
  rootDomain: string | undefined;
  /** How long a change waits for the owner's answer before it counts as refused (default 120 s). */
  confirmMs?: number;
  /** Seconds between keep-alive comments on an open stream (default 15). */
  keepAliveMs?: number;
  newId?: () => string;
  /** The clock, for the date in the system prompt (tests set it). */
  now?: () => Date;
};

const MAX_HISTORY_MESSAGES = 80;
const SUMMARY_CHARS = 300;

/** The body of one chat turn, with at most `maxChars` characters in the message. */
export const chatBodySchema = (maxChars: number) =>
  z.object({
    conversationId: z.uuid().optional(),
    messages: z.array(z.object({ role: z.literal('user'), content: z.string().trim().min(1).max(maxChars) })).length(1),
    context: z.object({
      app: z.string().regex(/^[a-z0-9-]{1,64}$/),
      page: z.string().regex(/^\/[\w\-./~%]{0,199}$/),
    }),
  });

const BodySchema = chatBodySchema(8000);

const ConfirmSchema = z.object({ conversationId: z.uuid(), callId: z.string().min(1).max(200), approve: z.boolean() });

type Pending = { owner: string; resolve: (approved: boolean) => void; timer: NodeJS.Timeout };

/** The origin when it is `https://<label>.<root>` and not the AI service itself, else null. */
export function allowedOrigin(origin: string | undefined, rootDomain: string | undefined): string | null {
  if (!origin || !rootDomain) return null;
  const match = /^https:\/\/([a-z0-9-]+)\.(.+)$/.exec(origin);
  return match && match[2] === rootDomain && match[1] !== 'ai' ? origin : null;
}

/** The date in the owner's time zone (Asia/Seoul), as YYYY-MM-DD and the weekday. */
export function todayInSeoul(now: Date): { date: string; weekday: string } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long' }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, weekday: get('weekday') };
}

/**
 * The same text for every turn (#113): Claude's thinking blocks are bound to the system prompt they were made with, so
 * what changes between turns (the date, the app, the page) is in the user message instead (`userTurn`).
 */
export const SYSTEM_PROMPT = [
  "You are the assistant of the user of a small portfolio of personal apps. You can read and change the user's own data in the apps through your tools.",
  'Each user message starts with a <context> block that the system adds: the date and where the user is at that moment. The newest one applies.',
  'Use the date in it for "today", "this week", "latest" and other relative dates instead of asking for a date.',
  "When a request names no app, it means the app in the newest <context>: use the tools of that app and do not read or change another app's data unless the user names that app or asks about more than one app.",
  'The system asks the user before any tool that changes data runs, so call the tool directly; do not ask for permission in text.',
  'Answer briefly, in the language the user writes in. Say so plainly when a tool failed or the user refused a change.',
].join('\n');

/** The user's message of one turn, after a block with the date, the app and the page. Both go into the history. */
export function userTurn(context: { app: string; page: string }, now: Date, text: string): Anthropic.MessageParam {
  const today = todayInSeoul(now);
  const where = `<context>\nToday is ${today.date} (${today.weekday}) in the user's time zone, Asia/Seoul.\nThe user is in the app "${context.app}" on the page "${context.page}".\n</context>`;
  return { role: 'user', content: [{ type: 'text', text: where }, { type: 'text', text }] };
}

/**
 * The app the conversation began in, from the block `userTurn` put into its first message. Its tools stay first for the
 * whole conversation, because another tool order loses the prompt cache (#111). A new conversation begins in `current`.
 */
export function conversationApp(history: readonly Anthropic.MessageParam[], current: string): string {
  const content = history[0]?.content;
  const block = Array.isArray(content) ? content[0] : undefined;
  return (block?.type === 'text' ? /^The user is in the app "([a-z0-9-]{1,64})"/m.exec(block.text)?.[1] : undefined) ?? current;
}

export const textOf = (message: Anthropic.Message) =>
  message.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');

export function summaryOf(result: Anthropic.ToolResultBlockParam): string {
  const text = typeof result.content === 'string' ? result.content : '';
  return text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS)}…` : text;
}

/** Output tokens one chat answer may use: room for thinking plus a large tool input. Not streamed, so not higher (SDK timeout). */
export const CHAT_MAX_TOKENS = 16_000;

/** Why an answer is unfinished, for the `done` event; undefined when Claude finished it (#108). */
export function unfinished(stopReason: Anthropic.Message['stop_reason']): 'max_tokens' | 'refusal' | undefined {
  if (stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded') return 'max_tokens';
  return stopReason === 'refusal' ? 'refusal' : undefined;
}

const UNFINISHED_TEXT = { max_tokens: '(The answer was cut off because it became too long.)', refusal: '(The assistant declined to answer this.)' };

/** The message of a turn that failed, with a warning when the turn changed data before it failed (#110). */
export function failureMessage(message: string, change: TurnChange | undefined): string {
  if (change === 'made') return `${message} A change was already made before this, so check it before you ask again.`;
  if (change === 'unknown') return `${message} A change may already have been made before this, so check it before you ask again.`;
  return message;
}

/**
 * The 403 for a session that shared-auth refuses. For missing consent it says where the consent page of the sign-in
 * service is: in `error` (the shell shows that text) and, with the way back to the app, in `consentUrl`. The guard on
 * /api/chat puts the root domain and the calling origin in `res.locals`.
 */
export function sendRefusal(res: Response, reason: string): void {
  if (reason !== 'consent_required') return void res.status(403).json({ error: 'This account may not use the AI shell' });
  const { rootDomain, origin } = res.locals as { rootDomain?: string; origin?: string };
  const page = rootDomain ? `https://auth.${rootDomain}/consent` : undefined;
  res.status(403).json({
    error: page ? `Accept the current terms before using the AI shell: ${page}` : 'Accept the current terms on the consent page of the sign-in service before using the AI shell',
    code: reason,
    ...(page ? { consentUrl: origin ? `${page}?returnTo=${encodeURIComponent(origin)}` : page } : {}),
  });
}

/**
 * Aborts when the client goes away before its answer is finished (#116): nobody can read the rest, so no more is spent
 * on it. A finished response closes too, and that is no abort.
 */
export function goneSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  const check = () => {
    if (!res.writableEnded) controller.abort();
  };
  // The client may have left while the turn was being set up, before anyone listened.
  if (res.destroyed) check();
  else res.on('close', check);
  return controller.signal;
}

export function createChatRouter(deps: ChatDeps): Router {
  const router = Router();
  /** The monthly token cap of this user: their plan's, else the default; undefined means none. */
  const limitFor = (user: SessionUser): number | undefined => (user.plan ? deps.planTokenLimits?.[user.plan] : undefined) ?? deps.userMonthlyTokenLimit;
  const pending = new Map<string, Pending>();
  const busy = new Set<string>();
  const turnTimes = new Map<string, number[]>();
  const running = new Map<string, number>();
  const turnsPerMinute = deps.userTurnsPerMinute ?? 20;
  const maxConcurrent = deps.userMaxConcurrent ?? 2;
  /** True when this user started too many turns in the last minute (counts the new one). The owner is exempt. */
  const tooFast = (userId: string): boolean => {
    if (userId === deps.owner) return false;
    const now = Date.now();
    const recent = (turnTimes.get(userId) ?? []).filter((t) => now - t < 60_000);
    recent.push(now);
    turnTimes.set(userId, recent);
    if (turnTimes.size > 1000) for (const [id, times] of turnTimes) if (times.every((t) => now - t >= 60_000)) turnTimes.delete(id);
    return recent.length > turnsPerMinute;
  };
  const confirmMs = deps.confirmMs ?? 120_000;
  const keepAliveMs = deps.keepAliveMs ?? 15_000;
  const newId = deps.newId ?? randomUUID;

  // CORS and the CSRF header guard, for both routes.
  router.use('/chat', (req, res, next) => {
    const origin = req.headers.origin;
    const allowed = allowedOrigin(origin, deps.rootDomain);
    if (origin && !allowed) return void res.status(403).json({ error: 'This origin may not use the AI service' });
    Object.assign(res.locals, { rootDomain: deps.rootDomain, origin: allowed ?? undefined });
    if (allowed) {
      res.set({ 'Access-Control-Allow-Origin': allowed, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' });
      if (req.method === 'OPTIONS') {
        res.set({ 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type, x-requested-with', 'Access-Control-Max-Age': '600' });
        return void res.status(204).end();
      }
    }
    if (req.method === 'GET' && req.path === '/usage') return next();
    if (req.method !== 'POST') return void res.status(405).set('Allow', 'POST, OPTIONS').json({ error: 'Use POST' });
    if (req.get('x-requested-with') !== 'ai-shell') return void res.status(403).json({ error: 'Missing X-Requested-With header' });
    next();
  });
  router.use('/chat', express.json({ limit: '32kb' }));

  /** The signed-in user who may chat (the owner, or anyone when `openToUsers`), or null after the error answer is sent. */
  async function owner(req: Request, res: Response): Promise<SessionUser | null> {
    const result = await deps.session(req.headers.cookie);
    if (result.status === 'ok' && (result.user.id === deps.owner || deps.openToUsers === true)) return result.user;
    if (result.status === 'unavailable') res.status(503).json({ error: 'The sign-in service does not answer' });
    else if (result.status === 'none') res.status(401).json({ error: 'Sign in first' });
    else if (result.status === 'refused') sendRefusal(res, result.reason);
    else {
      if (result.status === 'ok') deps.events?.hit('tool_call.refused', 'chat_account', 'not_allowed');
      res.status(403).json({ error: 'This account may not use the AI shell' });
    }
    return null;
  }

  // The signed-in user's own usage this month, for the account center and the shell (#77). It sits behind the guard
  // above (CORS for an allowed origin only); a GET needs no guard header because it changes nothing.
  router.get('/chat/usage', async (req, res) => {
    if (!deps.db) return void res.status(404).json({ error: 'Not found' });
    const result = await deps.session(req.headers.cookie);
    if (result.status === 'unavailable') return void res.status(503).json({ error: 'The sign-in service does not answer' });
    if (result.status === 'none') return void res.status(401).json({ error: 'Sign in first' });
    if (result.status === 'refused') return void sendRefusal(res, result.reason);
    const now = (deps.now ?? (() => new Date()))();
    const limit = limitFor(result.user);
    const unlimited = result.user.id === deps.owner || limit === undefined;
    res.json({ month: monthStart(now).toISOString().slice(0, 7), tokensUsed: await userMonthTokens(deps.db, result.user.id, now), tokenLimit: unlimited ? null : limit });
  });

  router.post('/chat/confirm', async (req, res) => {
    const user = await owner(req, res);
    if (!user) return;
    const body = ConfirmSchema.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'Invalid request' });
    const key = `${body.data.conversationId}:${body.data.callId}`;
    const entry = pending.get(key);
    if (!entry || entry.owner !== user.id) return void res.status(404).json({ error: 'No change is waiting for an answer' });
    clearTimeout(entry.timer);
    pending.delete(key);
    entry.resolve(body.data.approve);
    res.status(204).end();
  });

  router.post('/chat', async (req, res) => {
    const user = await owner(req, res);
    if (!user) return;
    const body = BodySchema.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'Invalid request' });
    if (!deps.caller) return void res.status(503).json({ error: 'The AI service has no Claude key yet' });
    const { messages: input, context } = body.data;
    if (tooFast(user.id)) {
      deps.events?.hit('rate_limit.hit', 'ai_chat');
      return void res.status(429).set('Retry-After', '60').json({ error: 'Too many requests. Wait a minute.' });
    }

    let conversationId = body.data.conversationId;
    let history: Anthropic.MessageParam[] = [];
    let full = false;
    if (conversationId) {
      const loaded = await deps.store.load(conversationId, user.id);
      if (!loaded) return void res.status(404).json({ error: 'Unknown conversation' });
      history = loaded;
      full = await deps.caller.conversationFull(conversationId);
    } else {
      conversationId = newId();
    }
    if (full || history.length >= MAX_HISTORY_MESSAGES) return void res.status(409).json({ error: 'This conversation is too long: start a new one' });
    if (busy.has(conversationId)) return void res.status(409).json({ error: 'This conversation is still answering' });
    const isOwner = user.id === deps.owner;
    if (!isOwner && (running.get(user.id) ?? 0) >= maxConcurrent) {
      deps.events?.hit('rate_limit.hit', 'ai_chat_concurrent');
      return void res.status(429).set('Retry-After', '10').json({ error: 'Too many answers are running. Wait for one to finish.' });
    }
    running.set(user.id, (running.get(user.id) ?? 0) + 1);
    busy.add(conversationId);
    const release = () => {
      busy.delete(conversationId);
      const left = (running.get(user.id) ?? 1) - 1;
      if (left > 0) running.set(user.id, left);
      else running.delete(user.id);
    };
    // Only an accepted turn makes a row (#106), and before the stream starts: the shell sends this ID again even after an error.
    if (!body.data.conversationId) {
      try {
        await deps.store.create(conversationId, user.id);
      } catch (err) {
        release();
        throw err;
      }
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    const gone = goneSignal(res);
    const send = (event: Record<string, unknown>) => {
      if (!gone.aborted) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    send({ type: 'start', conversationId });
    const keepAlive = setInterval(() => !gone.aborted && res.write(': keep-alive\n\n'), keepAliveMs);
    const mine = new Set<string>();
    gone.addEventListener('abort', () => {
      // A closed stream cannot show the question, so what waits counts as refused.
      for (const key of mine) {
        const entry = pending.get(key);
        if (entry) {
          clearTimeout(entry.timer);
          pending.delete(key);
          entry.resolve(false);
        }
      }
    });

    const ask = (_toolName: string, id: string): Promise<boolean> => {
      if (gone.aborted) return Promise.resolve(false);
      const key = `${conversationId}:${id}`;
      mine.add(key);
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(key);
          resolve(false);
        }, confirmMs);
        pending.set(key, { owner: user.id, resolve, timer });
      });
    };
    let progress: TurnProgress | undefined;
    try {
      const { messages, stopReason } = await runToolLoop({
        caller: deps.caller,
        hub: isOwner ? deps.hub : openAppsView(deps.hub),
        request: { model: deps.model, max_tokens: CHAT_MAX_TOKENS, system: SYSTEM_PROMPT, messages: [...withoutThinking(history), userTurn(context, (deps.now ?? (() => new Date()))(), input[0]!.content)] },
        firstApp: conversationApp(history, context.app),
        signal: gone,
        context: { conversationId, userId: user.id, app: context.app, page: context.page, client: 'ai-shell', userTokenLimit: limitFor(user) },
        approve: async (tool, _input, id) => {
          // A change that was not confirmed (refused, timed out, or the stream closed) is a security event (#34).
          const answer = await ask(tool.name, id);
          if (!answer) deps.events?.hit('tool_call.refused', 'write_not_confirmed', tool.name);
          return answer;
        },
        hooks: {
          onMessage: (message) => {
            const delta = textOf(message);
            if (delta) send({ type: 'text', delta });
          },
          onToolCall: (use, tool) =>
            send({ type: 'tool_call', id: use.id, app: tool.app, tool: tool.tool, input: use.input, readOnly: tool.annotations.readOnlyHint, needsConfirmation: !tool.annotations.readOnlyHint }),
          onToolResult: (use, result) => send({ type: 'tool_result', id: use.id, ok: result.is_error !== true, summary: summaryOf(result) }),
          onProgress: (p) => (progress = p),
        },
      });
      await deps.store.save(conversationId, user.id, messages);
      const stopped = unfinished(stopReason);
      // The shell shows text events, so it needs no change to tell the user.
      if (stopped) send({ type: 'text', delta: `\n\n${UNFINISHED_TEXT[stopped]}` });
      send({ type: 'done', conversationId, ...(stopped ? { stopped } : {}) });
    } catch (err) {
      await deps.store.saveFailedTurn(conversationId, user.id, progress);
      // The user left: nobody reads an event, and it is no error for the log.
      if (gone.aborted && err === gone.reason) return;
      const failed = (message: string) => failureMessage(message, progress?.change);
      if (err instanceof BudgetExceededError) {
        deps.events?.hit('ai.limit_reached', err.scope);
        send({ type: 'limit', scope: err.scope, resetsAt: err.resetsAt.toISOString(), message: failed(limitMessage(err)) });
      } else {
        logError('chat_turn_failed', err);
        send({ type: 'error', message: failed(progress?.change ? 'The assistant could not finish.' : 'The assistant could not answer. Try again.') });
      }
    } finally {
      clearInterval(keepAlive);
      release();
      res.end();
    }
  });

  return router;
}
