// Scheduled insights for each app (#92, project-standards #1718). A job reads one app through that app's read-only tools
// and writes a short insight for a period: yesterday (from 07:00 Asia/Seoul), the past week (from Sunday 20:00), or the
// past month (from 09:00 on the 1st), the same times as the reviews. One row per job and period: a stored row stops a
// second run. A job whose app serves no read tool is skipped. The pace of the credit cycle (pace.ts, ADR-0036) picks the
// model and the length; with the usable credit spent, the jobs pause. home reads new insights through
// POST /api/service/insights, stores them and sends them (project-standards #1719).
import type Anthropic from '@anthropic-ai/sdk';

import { textOf } from './chat.js';
import { BudgetExceededError, type ClaudeCaller } from './claude.js';
import type { Db } from './db.js';
import type { HubTool, ToolHub } from './hub.js';
import { runToolLoop, type ToolSource } from './loop.js';
import { type CreditCycle, currentPlan, type Period } from './pace.js';
import { type Range, reviewRange } from './period-review.js';
import { readOnlyView, reviewWeek } from './weekly-review.js';

export type InsightJob = { id: string; app: string; period: Period; title: string; ask: string };

/** The first set (project-standards #1718). Each `ask` says what to look at; the shared prompt sets the form. */
export const INSIGHT_JOBS: readonly InsightJob[] = [
  { id: 'mock-trading-daily', app: 'mock-trading', period: 'day', title: 'Picks and news', ask: "Review yesterday's picks and trades against how the prices moved, and the news that mattered for the holdings." },
  { id: 'news-digest-daily', app: 'news-digest', period: 'day', title: 'Security and tech news', ask: "Pick yesterday's items that matter most: security advisories first (especially ones that affect the owner's projects), then developer and job topics." },
  { id: 'study-log-daily', app: 'study-log', period: 'day', title: 'Review quiz', ask: "From yesterday's study records and the reviews due, write five short quiz questions with their answers, and say what to review today." },
  { id: 'workout-memo-weekly', app: 'workout-memo', period: 'week', title: 'Training review', ask: 'Review the week of training: volume per muscle group, progressive overload against the goals, and what to change next week.' },
  { id: 'health-log-weekly', app: 'health-log', period: 'week', title: 'Meals and sleep', ask: 'Review the week of meals and sleep: patterns, the days that stood out, and one or two changes for next week.' },
  { id: 'plan-routine-weekly', app: 'plan-routine', period: 'week', title: 'Routines', ask: 'Review the week of plans and routines: what was kept, what slipped and why, and how to adjust the routines.' },
  { id: 'money-ledger-weekly', app: 'money-ledger', period: 'week', title: 'Spending', ask: 'Review the week of income and spending by category against the usual, and point out anything unusual.' },
  { id: 'cert-manager-weekly', app: 'cert-manager', period: 'week', title: 'Certifications and English', ask: 'Review the week of certification and English study against the exam dates, and set five practice questions for next week with answers.' },
  { id: 'job-hunt-weekly', app: 'job-hunt', period: 'week', title: 'Job search', ask: 'Review the week of the job search: applications and their stages, upcoming steps, and which companies to focus on next.' },
  { id: 'life-journal-monthly', app: 'life-journal', period: 'month', title: 'Month in review', ask: 'Look back on the month from the journal, reviews and experiences: themes, highlights, and what to try next month.' },
  { id: 'money-ledger-monthly', app: 'money-ledger', period: 'month', title: 'Assets', ask: 'Review the month of the asset portfolio and cash flow: changes, allocation, and points to consider for next month.' },
  { id: 'dev-career-portfolio-monthly', app: 'dev-career-portfolio', period: 'month', title: 'Portfolio draft', ask: "Draft a short portfolio update from the month's projects and technical growth: what was built, what was learned, and what to highlight." },
];

/** The range a job is due for at `now`, the same times as the reviews. */
export function insightRange(period: Period, now: Date): Range | undefined {
  if (period !== 'week') return reviewRange(period, now);
  const week = reviewWeek(now);
  return week && { start: week.weekStart, end: week.weekEnd };
}

/** One app's read tools only. */
export function appView(hub: ToolHub, app: string): ToolSource {
  const read = readOnlyView(hub);
  return {
    list: () => read.list().filter((t) => t.app === app),
    get: (name: string): HubTool | undefined => {
      const tool = read.get(name);
      return tool?.app === app ? tool : undefined;
    },
    call: read.call,
  };
}

const SPAN: Record<Period, string> = { day: 'day', week: 'week (Monday to Sunday)', month: 'month' };

export function insightPrompt(job: InsightJob, range: Range, words: number): string {
  const dates = range.start === range.end ? range.start : `${range.start} to ${range.end}`;
  return [
    `You write a short insight for the owner from their personal app ${job.app}, for the ${SPAN[job.period]} ${dates} (the owner's time zone Asia/Seoul).`,
    `${job.ask} Read the app with its read tools for exactly these dates; call several tools when they help.`,
    `Write in English, at most ${words} words, plain text, no tables. Use only what the tools returned; when there were no records, say so in one line.`,
  ].join('\n');
}

export type Insight = { job: string; app: string; period: Period; start: string; end: string; title: string; body: string; model: string; createdAt: string };

export type InsightDeps = { db: Db; caller: ClaudeCaller | undefined; hub: ToolHub; model: string; credit?: CreditCycle | undefined; log?: (line: string) => void };

export type InsightResult = 'created' | 'exists' | 'too-early' | 'no-claude' | 'no-tools' | 'empty' | 'paused' | 'budget' | 'failed';

/** Writes one job's insight for the period that is due, once. Never throws. */
export async function runInsight(deps: InsightDeps, job: InsightJob, now = new Date()): Promise<InsightResult> {
  const log = deps.log ?? console.error;
  const range = insightRange(job.period, now);
  if (!range) return 'too-early';
  if (!deps.caller) return 'no-claude';
  try {
    const { rows } = await deps.db.query('select 1 from insights where job = $1 and period_start = $2', [job.id, range.start]);
    if (rows.length > 0) return 'exists';
    const hub = appView(deps.hub, job.app);
    if (hub.list().length === 0) return 'no-tools';
    const plan = await currentPlan(deps.db, deps.credit, deps.model, job.period, now);
    if (!plan) return 'paused';
    // An insight is about half a review.
    const words = Math.round(plan.words / 2);
    const { message } = await runToolLoop({
      caller: deps.caller,
      hub,
      request: { model: plan.model, max_tokens: Math.max(1024, words * 4), system: insightPrompt(job, range, words), messages: [{ role: 'user', content: `Write the insight "${job.title}".` }] },
      context: { app: job.app, page: `insight:${job.id}`, client: 'insights' },
      approve: () => Promise.resolve(false),
      maxRequests: plan.maxRequests,
    });
    const body = textOf(message as Anthropic.Message).trim();
    if (!body) return 'empty';
    await deps.db.query(
      `insert into insights (job, period_start, period_end, app, period, title, body, model) values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (job, period_start) do nothing`,
      [job.id, range.start, range.end, job.app, job.period, job.title, body, plan.model],
    );
    return 'created';
  } catch (err) {
    if (err instanceof BudgetExceededError) return 'budget';
    log(`insight ${job.id} failed (${err instanceof Error ? err.name : 'unknown'})`);
    return 'failed';
  }
}

const MAX_INSIGHTS = 100;

/** Insights created after `since` (oldest first, at most 100), of `apps` only unless null, for home to store and send. */
export async function insightsSince(db: Db, since: Date, apps: readonly string[] | null): Promise<Insight[]> {
  const { rows } = await db.query<{ job: string; app: string; period: Period; period_start: string; period_end: string; title: string; body: string; model: string; created_at: Date | string }>(
    `select job, app, period, to_char(period_start, 'YYYY-MM-DD') as period_start, to_char(period_end, 'YYYY-MM-DD') as period_end, title, body, model, created_at
       from insights where created_at > $1 and ($2::text[] is null or app = any($2)) order by created_at limit ${MAX_INSIGHTS}`,
    [since, apps],
  );
  return rows.map((r) => ({ job: r.job, app: r.app, period: r.period, start: r.period_start, end: r.period_end, title: r.title, body: r.body, model: r.model, createdAt: new Date(r.created_at).toISOString() }));
}

const MAX_ATTEMPTS = 3;

/** Checks every `intervalMs` (default 10 minutes) and runs each due job once, one after another; a failing job at most 3 times. */
export function startInsightScheduler(deps: InsightDeps, options: { intervalMs?: number; now?: () => Date; jobs?: readonly InsightJob[] } = {}) {
  const attempts = new Map<string, number>();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const now = (options.now ?? (() => new Date()))();
      for (const job of options.jobs ?? INSIGHT_JOBS) {
        const range = insightRange(job.period, now);
        const key = range && `${job.id}:${range.start}`;
        if (!key || (attempts.get(key) ?? 0) >= MAX_ATTEMPTS) continue;
        const result = await runInsight(deps, job, now);
        if (result === 'failed' || result === 'empty') attempts.set(key, (attempts.get(key) ?? 0) + 1);
        else if (result === 'created' || result === 'exists') attempts.set(key, MAX_ATTEMPTS);
        else if (result === 'paused' || result === 'budget') break; // The rest would pause too; try again next tick.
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
