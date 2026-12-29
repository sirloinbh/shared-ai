// An internal read of the month's AI usage per user, for the admin console (project-standards epic #1588, shared-security#13).
// GET /api/internal/usage answers {month, users: [{userId, tokens}], clients: [{client, tokens}], credit} (credit: the pace of ADR-0036, or null) (largest first, at most 1000, rows without a user left out)
// to a caller that sends AI_USAGE_TOKEN as a bearer token. It is for the Docker network only: a request that carries Origin
// (a browser) or X-Forwarded-For (it came through the server proxy) is refused, so the public address never serves it.
// Without AI_USAGE_TOKEN the route does not exist (404).
import { createHash, timingSafeEqual } from 'node:crypto';

import { type Request, type Response, Router } from 'express';
import { rateLimit } from 'express-rate-limit';

import type { Db } from './db.js';
import { logError } from './log.js';
import { type CreditCycle, currentPace } from './pace.js';
import { monthStart } from './usage.js';

export type InternalUsageDeps = {
  db: Db;
  /** AI_USAGE_TOKEN. */
  token: string;
  /** CLAUDE_CREDIT_BUDGET_USD and CLAUDE_CREDIT_CYCLE_DAY; unset: `credit` is null. */
  credit?: CreditCycle | undefined;
  now?: () => Date;
};

const MAX_USERS = 1000;
const digest = (value: string) => createHash('sha256').update(value).digest();

export function createInternalUsageRouter(deps: InternalUsageDeps): Router {
  const router = Router();
  const expected = digest(deps.token);
  const now = deps.now ?? (() => new Date());

  router.use(
    '/internal',
    rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false, handler: (_req, res) => void res.status(429).json({ error: 'Too many requests' }) }),
  );

  router.get('/internal/usage', async (req: Request, res: Response) => {
    if (req.headers.origin || req.headers['x-forwarded-for']) return void res.status(403).json({ error: 'This API is for the private network only' });
    const given = /^Bearer (\S{1,512})$/.exec(req.get('authorization') ?? '')?.[1];
    if (!given || !timingSafeEqual(digest(given), expected)) return void res.status(401).json({ error: 'Invalid token' });
    const at = now();
    const start = monthStart(at);
    try {
      const { rows } = await deps.db.query<{ user_id: string; total: string }>(
        `select user_id, sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens)::text as total
           from ai_usage where user_id is not null and created_at >= $1 group by user_id order by sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens) desc limit ${MAX_USERS}`,
        [start],
      );
      // What each service caller and the AI shell spent; a scheduled review has no client.
      const { rows: clients } = await deps.db.query<{ client: string; total: string }>(
        `select client, sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens)::text as total
           from ai_usage where client is not null and created_at >= $1 group by client order by sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens) desc limit ${MAX_USERS}`,
        [start],
      );
      const pace = deps.credit ? await currentPace(deps.db, deps.credit, at) : undefined;
      const cents = (usd: number) => Math.round(usd * 100) / 100;
      const credit = pace
        ? { cycleStart: pace.start.toISOString(), cycleEnd: pace.end.toISOString(), budgetUsd: pace.budgetUsd, spentUsd: cents(pace.spentUsd), targetUsd: cents(pace.targetUsd), dailyTargetUsd: cents(pace.dailyTargetUsd), level: pace.level }
        : null;
      res.json({ month: start.toISOString().slice(0, 7), users: rows.map((r) => ({ userId: r.user_id, tokens: Number(r.total) })), clients: clients.map((r) => ({ client: r.client, tokens: Number(r.total) })), credit });
    } catch (err) {
      logError('internal_usage_failed', err);
      res.status(503).json({ error: 'The usage could not be read' });
    }
  });

  return router;
}
