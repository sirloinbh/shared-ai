// The service-token caller API (#53): the same chat turn and the same tools as the AI shell, for an app's backend.
//   POST /api/service/chat          one conversation turn as a server-sent event stream (events as in chat.ts)
// Both chat and tools take `actingUser`, the user a call is for: a user ID, or `system` for a scheduled job.
//                                 with `job` it is one of the caller's fixed jobs instead (service-jobs.ts, #172)
//   POST /api/service/tools/:tool   one tool call: { input } -> { result }; :tool is the hub name, e.g. cert_manager__list_earned_certifications
//   POST /api/service/weekly-review the latest weekly review: -> { review } (null when none yet)
//   POST /api/service/review     { period: 'day' | 'week' | 'month' } the latest review of that period: -> { review } (null when none yet)
//   POST /api/service/insights   { since: ISO time } insights created after it, oldest first, at most 100: -> { insights }
// Auth: `Authorization: Bearer <token>` (service-auth.ts). Server to server on the Docker network only: no cookie, no
// CORS, and a request with an Origin header (a browser) or from the public proxy (X-Forwarded-For, X-Real-IP) is refused. Only read-only tools are reachable, except the write tools an entry of
// AI_SERVICE_TOKENS names for its caller: Claude is only ever offered read tools, and a direct call to any other tool
// that changes data is refused before any app is contacted. There is no confirmation flow.
// A call is made for the acting user (`system`: the owner) with client `service:<caller>`, so each app's audit row names
// the caller. While AI_OPEN_TO_USERS is off, only the owner and `system` are accepted.
import { randomUUID } from 'node:crypto';

import type Anthropic from '@anthropic-ai/sdk';
import express, { type ErrorRequestHandler, type Request, type Response, Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';

import { CHAT_MAX_TOKENS, chatBodySchema, conversationApp, goneSignal, SYSTEM_PROMPT, textOf, unfinished, userTurn } from './chat.js';
import type { ChatStore } from './chat-store.js';
import { BudgetExceededError, type ClaudeCaller, limitMessage } from './claude.js';
import type { SecurityEventSink } from './security-events.js';
import { type HubTool, ToolCallError, type ToolHub } from './hub.js';
import { logError } from './log.js';
import { openAppsView, runToolLoop, type ToolSource, type TurnProgress, withoutThinking } from './loop.js';
import { openToAll } from './apps.js';
import { resultSummary } from './summary.js';
import { authenticateService, type ServiceCaller } from './service-auth.js';
import { JOB_PROMPT, jobPage, SERVICE_JOBS, type ServiceJob } from './service-jobs.js';
import type { Insight } from './insights.js';
import type { PeriodReview, StoredPeriod } from './period-review.js';
import type { WeeklyReview } from './weekly-review.js';

export type ServiceDeps = {
  callers: readonly ServiceCaller[];
  hub: ToolHub;
  store: ChatStore;
  /** Undefined while no Claude key is set: /chat answers 503. */
  caller: ClaudeCaller | undefined;
  owner: string;
  /** AI_OPEN_TO_USERS: a call may be for any user, and `actingUser` is then required. */
  openToUsers?: boolean;
  model: string;
  /** AI_JOBS_OFF: ids of service jobs that answer 403 with the code `job_off`. */
  jobsOff?: readonly string[];
  /** The latest weekly review (weekly-review.ts); left out, /service/weekly-review answers 404. */
  latestReview?: () => Promise<WeeklyReview | undefined>;
  /** The latest daily or monthly review (period-review.ts); left out, /service/review answers 404 for those periods. */
  latestPeriodReview?: (period: StoredPeriod) => Promise<PeriodReview | undefined>;
  /** Insights created after a time (insights.ts), of `apps` only when given; left out, /service/insights answers 404. */
  insightsSince?: (since: Date, apps: readonly string[] | null) => Promise<Insight[]>;
  keepAliveMs?: number;
  /** Chat turns one caller may have running at once (default 4). */
  callerMaxConcurrent?: number;
  /** Requests per minute per client address, token or not (default 120). */
  requestsPerMinute?: number;
  newId?: () => string;
  now?: () => Date;
  /** One line per request: caller, route, tool, status. Never the token, the input, or the answer. */
  log?: (line: string) => void;
  /** Security events (#1606): refused tool calls, limit hits, rate limiting. Left out: none. */
  events?: SecurityEventSink;
};

/** The field of a call that names the user it is for. `system` is a scheduled job, which acts for the owner. */
const SYSTEM_USER = 'system';
const MAX_USER_ID = 128;

/** Characters in one chat message of a service caller: a backend sends whole job postings and forms (#118). */
const MAX_PROMPT_CHARS = 60_000;
/** JSON body of /service/chat: 60,000 characters of 3 bytes each (Korean), plus escapes and the other fields. */
const CHAT_BODY_KB = 256;
const BODY_KB = 32;
/** Seconds a caller should wait when an app does not answer: a restart takes less, and the hub reads the lists every 3 minutes. */
const APP_RETRY_SECONDS = '60';
const ServiceBodySchema = chatBodySchema(MAX_PROMPT_CHARS).extend({ job: z.string().min(1).max(64).optional() });

/** The 400 text for a chat body: the first wrong field, with the limit when it is too long. Never the value. */
function bodyError(error: z.ZodError): string {
  const issue = error.issues[0];
  const field = issue?.path.map((part, i) => (typeof part === 'number' ? `[${part}]` : `${i ? '.' : ''}${String(part)}`)).join('');
  if (!issue || !field) return 'Invalid request';
  if (field === 'messages[0].content' && issue.code === 'too_big') return `messages[0].content must be at most ${MAX_PROMPT_CHARS} characters`;
  return `Invalid request: ${field}`;
}

/** A tool a service caller may use: it only reads (annotation and scope agree) and its app is allowed. */
const readable = (tool: HubTool, caller: ServiceCaller) => tool.annotations.readOnlyHint && tool.scope.endsWith(':read') && (caller.apps === null || caller.apps.includes(tool.app));

/** A write tool this caller may call directly: its hub name is on the caller's write list and its app is allowed. */
const writable = (name: string, tool: HubTool, caller: ServiceCaller) => tool.scope.endsWith(':write') && caller.writes.includes(name) && (caller.apps === null || caller.apps.includes(tool.app));

/** The hub as one caller sees it: read tools of its apps only. */
function viewFor(hub: ToolSource, caller: ServiceCaller): ToolSource {
  return {
    list: () => hub.list().filter((tool) => readable(tool, caller)),
    get: (name) => {
      const tool = hub.get(name);
      return tool && readable(tool, caller) ? tool : undefined;
    },
    call: (name, input, context) => {
      const tool = hub.get(name);
      if (!tool || !readable(tool, caller)) throw new ToolCallError(403, `Tool ${name} is not available to this caller`);
      return hub.call(name, input, context);
    },
  };
}

/** What a job sees of the hub: nothing, so its turn is a single request without tools. */
const NO_TOOLS: ToolSource = {
  list: () => [],
  get: () => undefined,
  call: () => Promise.reject(new ToolCallError(403, 'A job has no tools')),
};

export function createServiceRouter(deps: ServiceDeps): Router {
  const router = Router();
  const busy = new Set<string>();
  const running = new Map<string, number>();
  const maxConcurrent = deps.callerMaxConcurrent ?? 4;
  const keepAliveMs = deps.keepAliveMs ?? 15_000;
  const newId = deps.newId ?? randomUUID;
  const log = deps.log ?? ((line: string) => console.log(line));
  const note = (caller: string, route: string, status: number, tool?: string) => log(JSON.stringify({ service: 'call', caller, route, ...(tool ? { tool } : {}), status }));

  // Before the token check, so guessing a token is throttled too.
  router.use(
    '/service',
    rateLimit({
      windowMs: 60_000,
      limit: deps.requestsPerMinute ?? 120,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      handler: (_req, res) => {
        deps.events?.hit('rate_limit.hit', 'ai_service');
        res.status(429).json({ error: 'Too many requests' });
      },
    }),
  );
  router.use('/service', (req, res, next) => {
    // A browser sends Origin; this API is for backends only, so a browser (and any CORS use) is refused.
    if (req.headers.origin) return void res.status(403).json({ error: 'This API is for backends only' });
    // The server proxy sets these; the apps call over the Docker network without them.
    if (req.headers['x-forwarded-for'] !== undefined || req.headers['x-real-ip'] !== undefined) return void res.status(403).json({ error: 'This API is for the private network only' });
    if (req.method !== 'POST') return void res.status(405).set('Allow', 'POST').json({ error: 'Use POST' });
    const caller = authenticateService(req.get('authorization'), deps.callers);
    if (!caller) {
      note('unknown', req.path, 401);
      return void res.status(401).json({ error: 'Invalid service token' });
    }
    res.locals.caller = caller;
    next();
  });
  // The second parser skips a body the first one read.
  router.use('/service/chat', express.json({ limit: `${CHAT_BODY_KB}kb` }));
  router.use('/service', express.json({ limit: `${BODY_KB}kb` }));
  const tooLarge: ErrorRequestHandler = (err: unknown, req, res, next) => {
    if ((err as { type?: unknown } | null)?.type !== 'entity.too.large') return next(err);
    const chat = /^\/chat\/?$/i.test(req.path);
    note((res.locals.caller as ServiceCaller).name, chat ? 'chat' : req.path.split('/')[1]!, 413);
    res.status(413).json({ error: `The request body must be at most ${chat ? `${CHAT_BODY_KB} kB, and messages[0].content at most ${MAX_PROMPT_CHARS} characters` : `${BODY_KB} kB`}` });
  };
  router.use('/service', tooLarge);

  /**
   * The user a chat or tool call is for: `owner` to sign with and `userId` for the usage row (none for a scheduled job).
   * While only the owner may use the service, a call without `actingUser` is still the owner's (callers are adding the
   * field) and is logged; with AI_OPEN_TO_USERS it is refused, because it could be another user's call.
   */
  const actingFor = (req: Request, caller: ServiceCaller, route: string): { owner: string; userId?: string } | { status: 400 | 403; error: string } => {
    const value = (req.body as { actingUser?: unknown } | undefined)?.actingUser;
    if (value === undefined) {
      if (deps.openToUsers) return { status: 400, error: 'actingUser is required: a user ID, or system for a scheduled job' };
      log(JSON.stringify({ service: 'call', caller: caller.name, route, actingUser: 'missing' }));
      return { owner: deps.owner };
    }
    if (typeof value !== 'string' || !value || value.length > MAX_USER_ID) return { status: 400, error: 'actingUser must be a user ID or system' };
    if (value === SYSTEM_USER) return { owner: deps.owner };
    if (value !== deps.owner && !deps.openToUsers) return { status: 403, error: 'Only the owner may use the AI service' };
    return { owner: value, userId: value };
  };

  router.post('/service/tools/:tool', async (req: Request, res: Response) => {
    const caller = res.locals.caller as ServiceCaller;
    const name = String(req.params.tool);
    const reply = (status: number, body: Record<string, unknown>) => {
      note(caller.name, 'tools', status, name);
      res.status(status).json(body);
    };
    // A refused call is counted by caller and tool name only (never the input).
    const refuse = (reason: string, body: Record<string, unknown>) => {
      deps.events?.hit('tool_call.refused', caller.name, `${name}:${reason}`);
      return reply(403, body);
    };
    const input = (req.body as { input?: unknown } | undefined)?.input;
    if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) return reply(400, { error: 'input must be an object' });
    const acting = actingFor(req, caller, 'tools');
    if ('error' in acting) {
      if (acting.status === 403) deps.events?.hit('tool_call.refused', caller.name, `${name}:not_allowed_user`);
      return reply(acting.status, { error: acting.error });
    }
    const tool = deps.hub.get(name);
    if (!tool) {
      const down = deps.hub.downApp(name);
      if (!down) return reply(404, { error: `Unknown tool ${name}` });
      // The same limits as for a live app, so the answer tells nobody about an app they may not use.
      if (acting.owner !== deps.owner && !openToAll(down)) return refuse('owner_only', { error: `Tool ${name} is not available to this user` });
      if (caller.apps !== null && !caller.apps.includes(down)) return refuse('not_available', { error: `Tool ${name} is not available to this caller` });
      res.set('Retry-After', APP_RETRY_SECONDS);
      return reply(503, { error: `${down} is not answering now. Try again in a few minutes.` });
    }
    // A write tool runs only when it is on this caller's write list; every other tool that changes data is refused.
    const write = !tool.annotations.readOnlyHint || !tool.scope.endsWith(':read');
    if (acting.owner !== deps.owner && !openToAll(tool.app)) return refuse('owner_only', { error: `Tool ${name} is not available to this user` });
    if (write && !writable(name, tool, caller)) return refuse('write_not_allowed', { error: 'This tool changes data; service callers may only read' });
    if (!write && !readable(tool, caller)) return refuse('not_available', { error: `Tool ${name} is not available to this caller` });
    try {
      // A write call asks for the write scope only; the app checks it and writes the audit row with client service:<caller>.
      const context = { client: `service:${caller.name}`, owner: acting.owner };
      const result = write ? await deps.hub.call(name, input ?? {}, { ...context, scopes: [tool.scope] }) : await viewFor(deps.hub, caller).call(name, input ?? {}, context);
      return reply(200, { result });
    } catch (err) {
      // Not for a change that may have been made: trying again could make it twice.
      if (err instanceof ToolCallError && err.status === 503 && !err.outcomeUnknown) res.set('Retry-After', APP_RETRY_SECONDS);
      if (err instanceof ToolCallError) return reply(err.status >= 400 && err.status < 600 ? err.status : 502, { error: err.message });
      logError('service_tool_failed', err, { caller: caller.name, tool: name });
      return reply(500, { error: 'The tool call failed' });
    }
  });

  // A review is written from every app's data, so a caller limited to some apps gets none.
  router.use(['/service/weekly-review', '/service/review'], (req, res, next) => {
    const caller = res.locals.caller as ServiceCaller;
    if (caller.apps === null) return next();
    note(caller.name, req.baseUrl.split('/').pop()!, 403);
    deps.events?.hit('tool_call.refused', caller.name, 'review:not_available');
    res.status(403).json({ error: 'Reviews are not available to this caller' });
  });

  // Reviews and insights are the owner's data. While others may use the service, the call has to say it is for the owner.
  router.use(['/service/weekly-review', '/service/review', '/service/insights'], (req, res, next) => {
    if (!deps.openToUsers) return next();
    const caller = res.locals.caller as ServiceCaller;
    const route = req.baseUrl.split('/').pop()!;
    const acting = actingFor(req, caller, route);
    const refused = 'error' in acting ? acting : acting.owner === deps.owner ? undefined : { status: 403, error: 'Only the owner may read this' };
    if (!refused) return next();
    note(caller.name, route, refused.status);
    if (refused.status === 403) deps.events?.hit('tool_call.refused', caller.name, `${route}:not_allowed_user`);
    res.status(refused.status).json({ error: refused.error });
  });

  router.post('/service/weekly-review', async (_req: Request, res: Response) => {
    const caller = res.locals.caller as ServiceCaller;
    if (!deps.latestReview) {
      note(caller.name, 'weekly-review', 404);
      return void res.status(404).json({ error: 'The weekly review is not available' });
    }
    try {
      const review = (await deps.latestReview()) ?? null;
      note(caller.name, 'weekly-review', 200);
      return void res.json({ review });
    } catch (err) {
      logError('service_read_failed', err, { route: 'weekly-review' });
      note(caller.name, 'weekly-review', 500);
      return void res.status(500).json({ error: 'The weekly review could not be read' });
    }
  });

  router.post('/service/review', async (req: Request, res: Response) => {
    const caller = res.locals.caller as ServiceCaller;
    const period = (req.body as { period?: unknown } | undefined)?.period;
    if (period !== 'day' && period !== 'week' && period !== 'month') return void (note(caller.name, 'review', 400), res.status(400).json({ error: 'period must be day, week or month' }));
    const read = period === 'week' ? deps.latestReview : deps.latestPeriodReview && (() => deps.latestPeriodReview!(period));
    if (!read) return void (note(caller.name, 'review', 404), res.status(404).json({ error: 'The review is not available' }));
    try {
      const review = (await read()) ?? null;
      note(caller.name, 'review', 200);
      return void res.json({ review });
    } catch (err) {
      logError('service_read_failed', err, { route: 'review' });
      note(caller.name, 'review', 500);
      return void res.status(500).json({ error: 'The review could not be read' });
    }
  });

  router.post('/service/insights', async (req: Request, res: Response) => {
    const caller = res.locals.caller as ServiceCaller;
    if (!deps.insightsSince) return void (note(caller.name, 'insights', 404), res.status(404).json({ error: 'Insights are not available' }));
    const raw = (req.body as { since?: unknown } | undefined)?.since;
    const since = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(raw) ? new Date(raw) : undefined;
    if (!since || Number.isNaN(since.getTime())) return void (note(caller.name, 'insights', 400), res.status(400).json({ error: 'since must be an ISO time in UTC' }));
    try {
      const insights = await deps.insightsSince(since, caller.apps);
      note(caller.name, 'insights', 200);
      return void res.json({ insights });
    } catch (err) {
      logError('service_read_failed', err, { route: 'insights' });
      note(caller.name, 'insights', 500);
      return void res.status(500).json({ error: 'The insights could not be read' });
    }
  });

  router.post('/service/chat', async (req: Request, res: Response) => {
    const caller = res.locals.caller as ServiceCaller;
    const body = ServiceBodySchema.safeParse(req.body);
    if (!body.success) return void (note(caller.name, 'chat', 400), res.status(400).json({ error: bodyError(body.error) }));
    if (!deps.caller) return void (note(caller.name, 'chat', 503), res.status(503).json({ error: 'The AI service has no Claude key yet' }));
    const acting = actingFor(req, caller, 'chat');
    if ('error' in acting) {
      if (acting.status === 403) deps.events?.hit('tool_call.refused', caller.name, 'chat:not_allowed_user');
      return void (note(caller.name, 'chat', acting.status), res.status(acting.status).json({ error: acting.error }));
    }
    const job = SERVICE_JOBS.find((j) => j.id === body.data.job && j.caller === caller.name);
    if (body.data.job !== undefined) {
      // Another caller's job gets the same answer as one that does not exist.
      if (!job) return void (note(caller.name, 'chat', 400), res.status(400).json({ error: 'Unknown job' }));
      if (body.data.conversationId !== undefined) return void (note(caller.name, 'chat', 400), res.status(400).json({ error: 'A job has no conversation: leave conversationId out' }));
      if (deps.jobsOff?.includes(job.id)) return void (note(caller.name, 'chat', 403), res.status(403).json({ error: 'This job is turned off', code: 'job_off' }));
    }
    if ((running.get(caller.name) ?? 0) >= maxConcurrent) {
      deps.events?.hit('rate_limit.hit', 'ai_service_concurrent');
      note(caller.name, 'chat', 429);
      return void res.status(429).set('Retry-After', '10').json({ error: 'Too many answers are running for this caller. Wait for one to finish.' });
    }
    running.set(caller.name, (running.get(caller.name) ?? 0) + 1);
    try {
      await turn(res, caller, deps.caller, body.data, acting, job);
    } finally {
      running.set(caller.name, running.get(caller.name)! - 1);
    }
  });

  /** One chat turn, from loading the conversation to the end of the stream. */
  async function turn(res: Response, caller: ServiceCaller, claude: ClaudeCaller, data: z.infer<typeof ServiceBodySchema>, acting: { owner: string; userId?: string }, job: ServiceJob | undefined): Promise<void> {
    const { messages: input, context } = data;

    // A call without an ID is a one-off: nothing of it is stored, and its new ID only names its usage rows (#106).
    const stored = data.conversationId !== undefined;
    const conversationId = data.conversationId ?? newId();
    let history: Anthropic.MessageParam[] = [];
    let full = false;
    if (stored) {
      const loaded = await deps.store.load(conversationId, acting.owner);
      if (!loaded) return void (note(caller.name, 'chat', 404), res.status(404).json({ error: 'Unknown conversation' }));
      history = loaded;
      full = await claude.conversationFull(conversationId);
    }
    if (full || history.length >= 80) return void (note(caller.name, 'chat', 409), res.status(409).json({ error: 'This conversation is too long: start a new one' }));
    if (busy.has(conversationId)) return void (note(caller.name, 'chat', 409), res.status(409).json({ error: 'This conversation is still answering' }));
    busy.add(conversationId);

    note(caller.name, 'chat', 200);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    const gone = goneSignal(res);
    const send = (event: Record<string, unknown>) => {
      if (!gone.aborted) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    send({ type: 'start', conversationId });
    const keepAlive = setInterval(() => !gone.aborted && res.write(': keep-alive\n\n'), keepAliveMs);

    let progress: TurnProgress | undefined;
    try {
      const { messages, stopReason } = await runToolLoop({
        caller: claude,
        hub: job ? NO_TOOLS : viewFor(acting.owner === deps.owner ? deps.hub : openAppsView(deps.hub), caller),
        request: { ...(job ? { model: job.model, output_config: { effort: job.effort }, system: JOB_PROMPT } : { model: deps.model, system: SYSTEM_PROMPT }), max_tokens: CHAT_MAX_TOKENS, messages: [...withoutThinking(history), userTurn(context, (deps.now ?? (() => new Date()))(), input[0]!.content)] },
        firstApp: conversationApp(history, context.app),
        signal: gone,
        // userId signs the tool calls (loop.ts) and counts against that user's monthly limit; a scheduled job has none.
        context: { conversationId, ...(acting.userId ? { userId: acting.userId } : {}), app: context.app, ...(job ? { page: jobPage(job), capUsd: job.capUsd } : { page: context.page }), client: `service:${caller.name}` },
        // Only read tools are offered, so nothing asks; a tool that did would be refused.
        approve: () => Promise.resolve(false),
        hooks: {
          onMessage: (message) => {
            const delta = textOf(message);
            if (delta) send({ type: 'text', delta });
          },
          onToolCall: (use, tool) => send({ type: 'tool_call', id: use.id, app: tool.app, tool: tool.tool, input: use.input, readOnly: true, needsConfirmation: false }),
          onToolResult: (use, result, tool) => send({ type: 'tool_result', id: use.id, ok: result.is_error !== true, summary: resultSummary(use, result, tool) }),
          onProgress: (p) => (progress = p),
        },
      });
      if (stored) await deps.store.save(conversationId, acting.owner, messages);
      // No extra text here: a backend may use the text events as they are.
      const stopped = unfinished(stopReason);
      send({ type: 'done', conversationId, ...(stopped ? { stopped } : {}) });
    } catch (err) {
      // Only read tools run here, so there is no change to warn about.
      if (stored) await deps.store.saveFailedTurn(conversationId, acting.owner, progress);
      // The caller hung up: nobody reads an event, and it is no error for the log.
      if (gone.aborted && err === gone.reason) return;
      if (err instanceof BudgetExceededError) deps.events?.hit('ai.limit_reached', err.scope);
      if (err instanceof BudgetExceededError) send({ type: 'limit', scope: err.scope, resetsAt: err.resetsAt.toISOString(), message: limitMessage(err) });
      else {
        logError('service_chat_turn_failed', err, { caller: caller.name });
        send({ type: 'error', message: 'The assistant could not answer. Try again.' });
      }
    } finally {
      clearInterval(keepAlive);
      busy.delete(conversationId);
      res.end();
    }
  }

  return router;
}
