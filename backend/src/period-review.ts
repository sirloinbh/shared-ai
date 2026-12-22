// Reviews for a day and a month (#91), next to the weekly review (weekly-review.ts, stored in weekly_reviews). Claude
// reads the apps through their read-only tools and writes a short review of the period, stored with its dates in
// period_reviews. The daily review runs from 07:00 (Asia/Seoul) for yesterday, the monthly one from 09:00 on the 1st for
// the past month. A stored row stops a second run. The pace of the credit (pace.ts, project-standards ADR-0036) chooses
// the model, the length and the number of requests; with the usable credit spent, the reviews pause.
import type Anthropic from '@anthropic-ai/sdk';

import { textOf } from './chat.js';
import { BudgetExceededError, type ClaudeCaller } from './claude.js';
import type { Db } from './db.js';
import type { ToolHub } from './hub.js';
import { runToolLoop } from './loop.js';
import { type CreditCycle, currentPlan } from './pace.js';
import { readOnlyView } from './weekly-review.js';

export type StoredPeriod = 'day' | 'month';
export type Range = { start: string; end: string };
export type PeriodReview = { period: StoredPeriod; start: string; end: string; body: string; model: string; createdAt: string };

const DAY_MS = 86_400_000;
const SEOUL_OFFSET_MS = 9 * 3_600_000;
const START_HOUR: Record<StoredPeriod, number> = { day: 7, month: 9 };
const MAX_ATTEMPTS = 3;

/** Seoul calendar date and hour of an instant. Asia/Seoul has no daylight saving time. */
function seoul(now: Date): { year: number; month: number; day: number; hour: number; date: string } {
  const s = new Date(now.getTime() + SEOUL_OFFSET_MS);
  return { year: s.getUTCFullYear(), month: s.getUTCMonth(), day: s.getUTCDate(), hour: s.getUTCHours(), date: s.toISOString().slice(0, 10) };
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The period a review is due for at `now`, or undefined before its hour. */
export function reviewRange(period: StoredPeriod, now: Date): Range | undefined {
  const t = seoul(now);
  if (period === 'day') {
    if (t.hour < START_HOUR.day) return undefined;
    const yesterday = iso(Date.parse(`${t.date}T00:00:00Z`) - DAY_MS);
    return { start: yesterday, end: yesterday };
  }
  if (t.day === 1 && t.hour < START_HOUR.month) return undefined;
  return { start: iso(Date.UTC(t.year, t.month - 1, 1)), end: iso(Date.UTC(t.year, t.month, 0)) };
}

const LABEL: Record<StoredPeriod, string> = { day: 'daily', month: 'monthly' };

export function periodPrompt(period: StoredPeriod, range: Range, words: number): string {
  const span = period === 'day' ? `The day is ${range.start}` : `The month is ${range.start} to ${range.end}`;
  const next = period === 'day' ? 'today' : 'next month';
  return [
    `You write the owner's ${LABEL[period]} review across their personal apps (workouts, meals and sleep, spending, study, routines, goals and more).`,
    `${span} (the owner's time zone Asia/Seoul). Read each app that fits with its read tools for exactly these dates; call several tools, and skip an app that has nothing.`,
    `Then write the review in English, at most ${words} words: one or two lines per area that had data, then two or three concrete suggestions for ${next} that follow from the data. Use only what the tools returned; say so when an area had no records. Plain text, no tables.`,
  ].join('\n');
}

export type PeriodReviewDeps = {
  db: Db;
  caller: ClaudeCaller | undefined;
  hub: ToolHub;
  /** CLAUDE_MODEL: the model at the `normal` level. */
  model: string;
  /** The credit cycle; unset: always the `normal` plan. */
  credit?: CreditCycle | undefined;
  log?: (line: string) => void;
};

export type PeriodResult = 'created' | 'exists' | 'too-early' | 'no-claude' | 'no-tools' | 'empty' | 'paused' | 'budget' | 'failed';

/** Writes the review of the period that is due, once. Never throws. */
export async function runPeriodReview(deps: PeriodReviewDeps, period: StoredPeriod, now = new Date()): Promise<PeriodResult> {
  const log = deps.log ?? console.error;
  const range = reviewRange(period, now);
  if (!range) return 'too-early';
  if (!deps.caller) return 'no-claude';
  try {
    const { rows } = await deps.db.query('select 1 from period_reviews where period = $1 and period_start = $2', [period, range.start]);
    if (rows.length > 0) return 'exists';
    const hub = readOnlyView(deps.hub);
    if (hub.list().length === 0) return 'no-tools';
    const plan = await currentPlan(deps.db, deps.credit, deps.model, period, now);
    if (!plan) return 'paused';
    const { message } = await runToolLoop({
      caller: deps.caller,
      hub,
      request: {
        model: plan.model,
        max_tokens: Math.max(1024, plan.words * 4),
        system: periodPrompt(period, range, plan.words),
        messages: [{ role: 'user', content: `Write the ${LABEL[period]} review for ${range.start === range.end ? range.start : `${range.start} to ${range.end}`}.` }],
      },
      context: { app: null, page: `${period}-review`, client: `${period}-review` },
      approve: () => Promise.resolve(false),
      maxRequests: plan.maxRequests,
    });
    const body = textOf(message as Anthropic.Message).trim();
    if (!body) return 'empty';
    // Two containers that race both reach here; the primary key keeps one row.
    await deps.db.query(
      'insert into period_reviews (period, period_start, period_end, body, model) values ($1, $2, $3, $4, $5) on conflict (period, period_start) do nothing',
      [period, range.start, range.end, body, plan.model],
    );
    return 'created';
  } catch (err) {
    if (err instanceof BudgetExceededError) return 'budget';
    log(`${period} review failed (${err instanceof Error ? err.name : 'unknown'})`);
    return 'failed';
  }
}

export async function latestPeriodReview(db: Db, period: StoredPeriod): Promise<PeriodReview | undefined> {
  const { rows } = await db.query<{ period_start: string; period_end: string; body: string; model: string; created_at: Date | string }>(
    `select to_char(period_start, 'YYYY-MM-DD') as period_start, to_char(period_end, 'YYYY-MM-DD') as period_end, body, model, created_at
       from period_reviews where period = $1 order by period_start desc limit 1`,
    [period],
  );
  const row = rows[0];
  return row && { period, start: row.period_start, end: row.period_end, body: row.body, model: row.model, createdAt: new Date(row.created_at).toISOString() };
}

/**
 * Checks every `intervalMs` (default 10 minutes) and writes the daily and monthly reviews once they are due. A period
 * that failed is tried at most three times by this process, so a broken request cannot spend the credit in a loop.
 */
export function startPeriodReviewScheduler(deps: PeriodReviewDeps, options: { intervalMs?: number; now?: () => Date } = {}) {
  const attempts = new Map<string, number>();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const now = (options.now ?? (() => new Date()))();
      for (const period of ['day', 'month'] as const) {
        const range = reviewRange(period, now);
        const key = range && `${period}:${range.start}`;
        if (!key || (attempts.get(key) ?? 0) >= MAX_ATTEMPTS) continue;
        const result = await runPeriodReview(deps, period, now);
        if (result === 'failed' || result === 'empty') attempts.set(key, (attempts.get(key) ?? 0) + 1);
        else if (result === 'created' || result === 'exists') attempts.set(key, MAX_ATTEMPTS);
        // 'paused' and 'budget' are tried again on later ticks: the pace can change within the cycle.
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), options.intervalMs ?? 600_000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
