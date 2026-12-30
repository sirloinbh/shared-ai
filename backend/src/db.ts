// Schema of the shared-ai database. Each migration runs once, in order, inside a transaction; applied ones are
// recorded in schema_migrations. Never edit an applied migration; add a new one.
import pg from 'pg';

import { logError } from './log.js';

/** The part of a pg Pool or client this service uses, so tests can pass a fake. */
export type Db = { query: <R = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<{ rows: R[] }> };

/**
 * The connection pool of the API. node-postgres emits `error` on the pool when an idle connection drops, for example when
 * the database restarts; without a listener that ends the process and loses the turns in progress (#123). The line holds
 * the error's name and code only. A connection that does not open in `connectTimeoutMs` fails, so a request and the
 * health check answer instead of hanging.
 */
export function createPool(connectionString: string, options: { connectTimeoutMs?: number; log?: (line: string) => void } = {}): pg.Pool {
  const pool = new pg.Pool({ connectionString, max: 5, connectionTimeoutMillis: options.connectTimeoutMs ?? 5_000 });
  pool.on('error', (err) => logError('db_connection_lost', err, {}, options.log));
  return pool;
}

export const MIGRATIONS: readonly { id: string; sql: string }[] = [
  {
    // ADR-0019: one row per Claude request. No prompt or answer text here.
    id: '001_ai_usage',
    sql: `
      create table ai_usage (
        id bigint generated always as identity primary key,
        created_at timestamptz not null default now(),
        conversation_id text,
        app text,
        page text,
        model text not null,
        input_tokens integer not null default 0,
        output_tokens integer not null default 0,
        cache_read_tokens integer not null default 0,
        cache_write_tokens integer not null default 0,
        latency_ms integer not null,
        stop_reason text,
        tool_calls integer not null default 0,
        error_code text
      );
      create index ai_usage_created_at on ai_usage (created_at);
    `,
  },
  {
    // #612: the AI shell's chat history, the whole Messages API history of one conversation per row.
    id: '002_chat',
    sql: `
      create table chat_conversations (
        id uuid primary key,
        owner text not null,
        messages jsonb not null default '[]',
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      );
      create index chat_conversations_owner on chat_conversations (owner, updated_at desc);
    `,
  },
  {
    // #1316: one stored cross-app review per week (Monday to Sunday, Seoul dates).
    id: '003_weekly_reviews',
    sql: `
      create table weekly_reviews (
        week_start date primary key,
        week_end date not null,
        body text not null,
        created_at timestamptz not null default now()
      );
    `,
  },
  {
    // #77: which signed-in user a Claude request was for, so each user has a monthly token limit of their own.
    id: '004_ai_usage_user',
    sql: `
      alter table ai_usage add column user_id text;
      create index ai_usage_user_month on ai_usage (user_id, created_at);
    `,
  },
  {
    // #91: one stored review per day and per month (Seoul dates), next to weekly_reviews.
    id: '005_period_reviews',
    sql: `
      create table period_reviews (
        period text not null check (period in ('day', 'month')),
        period_start date not null,
        period_end date not null,
        body text not null,
        model text not null,
        created_at timestamptz not null default now(),
        primary key (period, period_start)
      );
    `,
  },
  {
    // #92: one stored insight per job and period (Seoul dates); home reads the new ones by creation time.
    id: '006_insights',
    sql: `
      create table insights (
        job text not null,
        period_start date not null,
        period_end date not null,
        app text not null,
        period text not null check (period in ('day', 'week', 'month')),
        title text not null,
        body text not null,
        model text not null,
        created_at timestamptz not null default now(),
        primary key (job, period_start)
      );
      create index insights_created on insights (created_at);
    `,
  },
  {
    // #134: which client spent the tokens (`ai-shell`, `service:<caller>`), for the per-caller monthly cap.
    id: '007_ai_usage_client',
    sql: `
      alter table ai_usage add column client text;
      create index ai_usage_client_month on ai_usage (client, created_at);
    `,
  },
  {
    // #165: web searches are billed per search, next to the tokens.
    id: '008_ai_usage_web_searches',
    sql: 'alter table ai_usage add column web_searches integer not null default 0;',
  },
  {
    // #165: a digest of the app data a job read last, so a day on which nothing changed makes no Claude call.
    id: '009_insight_inputs',
    sql: `
      create table insight_inputs (
        job text primary key,
        digest text not null,
        updated_at timestamptz not null default now()
      );
    `,
  },
];

type Client = Db & { release: () => void };

/** Applies the migrations that have not run yet and returns their IDs. */
export async function migrate(pool: { connect: () => Promise<Client> }): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  // One migrator at a time, even if two containers start together; the lock comes before the first DDL.
  await client.query('select pg_advisory_lock(611)');
  try {
    await client.query('create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await client.query<{ id: string }>('select id from schema_migrations')).rows.map((r) => r.id));
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      await client.query('begin');
      try {
        await client.query(m.sql);
        await client.query('insert into schema_migrations (id) values ($1)', [m.id]);
        await client.query('commit');
        applied.push(m.id);
      } catch (err) {
        await client.query('rollback');
        throw err;
      }
    }
  } finally {
    await client.query('select pg_advisory_unlock(611)').catch(() => undefined);
    client.release();
  }
  return applied;
}
