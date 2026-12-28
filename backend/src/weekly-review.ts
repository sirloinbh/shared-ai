// The weekly cross-app review (#1316): every Sunday evening (Asia/Seoul) Claude reads the apps through their read-only
// tools and writes a short review of the past week, stored with the dates it covers. One review per week: a restart or a
// second container finds the stored row and does nothing. Every Claude request goes through ClaudeCaller, so the budget
// is checked and an ai_usage row is written. The home screen reads the latest review (POST /api/chat/weekly-review).
import type Anthropic from '@anthropic-ai/sdk';
import { type Request, Router } from 'express';

import { sendRefusal, textOf } from './chat.js';
import { BudgetExceededError, type ClaudeCaller } from './claude.js';
import type { Db } from './db.js';
import type { SessionCheck } from './session.js';
import type { HubTool, ToolHub } from './hub.js';
import { runToolLoop, type ToolSource } from './loop.js';
import { type CreditCycle, currentPlan } from './pace.js';

export type WeeklyReview = { weekStart: string; weekEnd: string; body: string; createdAt: string };

const DAY_MS = 86_400_000;
const REVIEW_HOUR = 20;
const MAX_ATTEMPTS_PER_WEEK = 3;

const seoulParts = (now: Date) => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, weekday: get('weekday'), hour: Number(get('hour')) };
};

const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** The Monday to Sunday week that a Sunday (or later that day) ends, in Seoul dates; undefined before Sunday 20:00. */
export function reviewWeek(now: Date): { weekStart: string; weekEnd: string } | undefined {
  const { date, weekday, hour } = seoulParts(now);
  if (weekday !== 'Sun' || hour < REVIEW_HOUR) return undefined;
  return { weekStart: shift(date, -6), weekEnd: date };
}

export function reviewPrompt(week: { weekStart: string; weekEnd: string }, words = 200): string {
  return [
    "You write the owner's weekly review across their personal apps (workouts, meals and sleep, spending, study, routines, goals and more).",
    `The week is ${week.weekStart} to ${week.weekEnd} (Monday to Sunday, the owner's time zone Asia/Seoul). Read each app that fits with its read tools for exactly these dates; call several tools, and skip an app that has nothing.`,
    `Then write the review in English, at most ${words} words: one or two lines per area that had data, then two or three concrete suggestions for next week that follow from the data. Use only what the tools returned; say so when an area had no records. Plain text, no tables.`,
  ].join('\n');
}

/** Only the tools that read: the review never changes data. */
export function readOnlyView(hub: ToolHub): ToolSource {
  return {
    list: () => hub.list().filter((t) => t.annotations.readOnlyHint && t.scope.endsWith(':read')),
    get: (name: string): HubTool | undefined => {
      const tool = hub.get(name);
      return tool && tool.annotations.readOnlyHint && tool.scope.endsWith(':read') ? tool : undefined;
    },
    call: hub.call.bind(hub),
  };
}

export async function latestReview(db: Db): Promise<WeeklyReview | undefined> {
  const { rows } = await db.query<{ week_start: string; week_end: string; body: string; created_at: Date | string }>(
    "select to_char(week_start, 'YYYY-MM-DD') as week_start, to_char(week_end, 'YYYY-MM-DD') as week_end, body, created_at from weekly_reviews order by week_start desc limit 1",
  );
  const row = rows[0];
  return row && { weekStart: row.week_start, weekEnd: row.week_end, body: row.body, createdAt: new Date(row.created_at).toISOString() };
}

export type ReviewDeps = {
  db: Db;
  caller: ClaudeCaller | undefined;
  hub: ToolHub;
  model: string;
  /** The credit cycle (project-standards ADR-0036): its pace chooses the model and the length. Unset: CLAUDE_MODEL, 300 words. */
  credit?: CreditCycle | undefined;
  log?: (line: string) => void;
};

export type ReviewResult = 'created' | 'exists' | 'too-early' | 'no-claude' | 'no-tools' | 'empty' | 'paused' | 'budget' | 'failed';

/** Creates this week's review when its time has come and none is stored. Never throws. */
export async function runWeeklyReview(deps: ReviewDeps, now = new Date()): Promise<ReviewResult> {
  const log = deps.log ?? console.error;
  const week = reviewWeek(now);
  if (!week) return 'too-early';
  if (!deps.caller) return 'no-claude';
  try {
    const { rows } = await deps.db.query('select 1 from weekly_reviews where week_start = $1', [week.weekStart]);
    if (rows.length > 0) return 'exists';
    const hub = readOnlyView(deps.hub);
    if (hub.list().length === 0) return 'no-tools';
    const plan = await currentPlan(deps.db, deps.credit, deps.model, 'week', now);
    if (!plan) return 'paused';
    const { message } = await runToolLoop({
      caller: deps.caller,
      hub,
      request: { model: plan.model, max_tokens: Math.max(2048, plan.words * 4), system: reviewPrompt(week, plan.words), messages: [{ role: 'user', content: `Write the review for ${week.weekStart} to ${week.weekEnd}.` }] },
      context: { app: null, page: 'weekly-review', client: 'weekly-review' },
      approve: () => Promise.resolve(false),
      maxRequests: plan.maxRequests,
    });
    const body = textOf(message as Anthropic.Message).trim();
    if (!body) return 'empty';
    // Two containers that race both reach here; the primary key keeps one row.
    await deps.db.query('insert into weekly_reviews (week_start, week_end, body) values ($1, $2, $3) on conflict (week_start) do nothing', [week.weekStart, week.weekEnd, body]);
    return 'created';
  } catch (err) {
    if (err instanceof BudgetExceededError) return 'budget';
    log(`weekly review failed (${err instanceof Error ? err.name : 'unknown'})`);
    return 'failed';
  }
}

/**
 * Checks every `intervalMs` (default 10 minutes) and runs the review once the week's time has come. A week that failed is
 * tried at most three times by this process, so a broken request cannot spend the budget in a loop.
 */
export function startWeeklyReviewScheduler(deps: ReviewDeps, options: { intervalMs?: number; now?: () => Date } = {}) {
  const attempts = new Map<string, number>();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const now = (options.now ?? (() => new Date()))();
      const week = reviewWeek(now);
      if (!week || (attempts.get(week.weekStart) ?? 0) >= MAX_ATTEMPTS_PER_WEEK) return;
      const result = await runWeeklyReview(deps, now);
      if (result === 'failed' || result === 'empty') attempts.set(week.weekStart, (attempts.get(week.weekStart) ?? 0) + 1);
      else if (result === 'created' || result === 'exists' || result === 'budget') attempts.set(week.weekStart, MAX_ATTEMPTS_PER_WEEK);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), options.intervalMs ?? 600_000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}

export type ReviewRouteDeps = { session: SessionCheck; db: Db; owner: string };

/** `POST /api/chat/weekly-review` → `{ review }` (null when none yet). Under /api/chat, so the chat guard covers it. */
export function createReviewRouter(deps: ReviewRouteDeps): Router {
  const router = Router();
  router.post('/chat/weekly-review', async (req: Request, res) => {
    const result = await deps.session(req.headers.cookie);
    if (result.status === 'unavailable') return void res.status(503).json({ error: 'The sign-in service does not answer' });
    if (result.status === 'none') return void res.status(401).json({ error: 'Sign in first' });
    if (result.status === 'refused') return void sendRefusal(res, result.reason);
    if (result.user.id !== deps.owner) return void res.status(403).json({ error: 'This account may not use the AI shell' });
    res.json({ review: (await latestReview(deps.db)) ?? null });
  });
  return router;
}
