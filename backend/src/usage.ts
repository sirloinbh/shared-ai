// Claude usage records and the monthly budget (ADR-0019). Each Claude request leaves one ai_usage row with the token
// counts from the response's `usage`; the budget guard sums this month's rows before every request.
import type { Db } from './db.js';

export type UsageRow = {
  conversationId: string | null;
  /** The signed-in user the request was for (shared sign-in ID); null for service callers and the weekly review. */
  userId: string | null;
  /** Who sent the request: `ai-shell`, `service:<caller>`, or null for the scheduled reviews. */
  client: string | null;
  app: string | null;
  page: string | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  latencyMs: number;
  stopReason: string | null;
  toolCalls: number;
  /** Web searches Claude ran in this request; each one is billed. */
  webSearches: number;
  errorCode: string | null;
};

export async function recordUsage(db: Db, row: UsageRow): Promise<void> {
  await db.query(
    `insert into ai_usage (conversation_id, app, page, model, input_tokens, output_tokens, cache_read_tokens,
       cache_write_tokens, latency_ms, stop_reason, tool_calls, error_code, user_id, client, web_searches)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      row.conversationId,
      row.app,
      row.page,
      row.model,
      row.inputTokens,
      row.outputTokens,
      row.cacheReadTokens,
      row.cacheWriteTokens,
      row.latencyMs,
      row.stopReason,
      row.toolCalls,
      row.errorCode,
      row.userId,
      row.client,
      row.webSearches,
    ],
  );
}

/** The first moment of the calendar month (UTC, like the Console's billing) that holds `now`. */
export function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** The first moment of the next calendar month (UTC), when the monthly token limits start again. */
export function nextMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/**
 * All tokens of this month's requests: input, output, cache read, and cache write. A cache read counts in full here and
 * in the per-user and per-caller sums, although it costs far less (#111): the token limits then mean the same with and
 * without caching. The dollar budget (pace.ts) uses the real cache prices.
 */
export async function monthTokens(db: Db, now: Date): Promise<number> {
  const { rows } = await db.query<{ total: string | null }>(
    `select sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens)::text as total
       from ai_usage where created_at >= $1`,
    [monthStart(now)],
  );
  return Number(rows[0]?.total ?? 0);
}

/** One user's tokens this month (same sum as `monthTokens`, only the rows written for this user). */
export async function userMonthTokens(db: Db, userId: string, now: Date): Promise<number> {
  const { rows } = await db.query<{ total: string | null }>(
    `select sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens)::text as total
       from ai_usage where user_id = $1 and created_at >= $2`,
    [userId, monthStart(now)],
  );
  return Number(rows[0]?.total ?? 0);
}

/** The prompt size of a conversation's last answered request: all input tokens, cached or not. 0 before the first one. */
export async function lastPromptTokens(db: Db, conversationId: string): Promise<number> {
  const { rows } = await db.query<{ tokens: string }>(
    `select (input_tokens + cache_read_tokens + cache_write_tokens)::text as tokens
       from ai_usage where conversation_id = $1 and error_code is null order by id desc limit 1`,
    [conversationId],
  );
  return Number(rows[0]?.tokens ?? 0);
}

/** One service caller's tokens this month, without its jobs, which have a dollar cap of their own (#172). */
export async function clientMonthTokens(db: Db, client: string, now: Date): Promise<number> {
  const { rows } = await db.query<{ total: string | null }>(
    `select sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens)::text as total
       from ai_usage where client = $1 and created_at >= $2 and (page is null or page not like 'job:%')`,
    [client, monthStart(now)],
  );
  return Number(rows[0]?.total ?? 0);
}
