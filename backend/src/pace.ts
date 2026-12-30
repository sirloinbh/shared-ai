// Spend in dollars against the monthly Claude API credit (project-standards ADR-0036, #90). The credit renews on a fixed
// day of the month (CLAUDE_CREDIT_CYCLE_DAY, Asia/Seoul) and expires unused at the end of the cycle, so scheduled jobs
// follow a pace: by any moment of the cycle, 90% of the budget times the share of the cycle that has passed should be
// spent. The other 10% is a reserve for interactive use. Behind the pace, jobs may spend more (`high`); ahead of it,
// less (`low`); with the usable 90% spent, optional jobs stop (`stop`). Cost is an estimate from the ai_usage rows and
// the price table below; the Console stays the bill (ADR-0019).
import type { Db } from './db.js';

/** USD per million tokens. */
export type Price = { input: number; output: number; cacheRead: number; cacheWrite: number };

/**
 * From https://platform.claude.com/docs/en/about-claude/pricing on 2026-12-30 (5-minute cache writes). Matched by
 * prefix, so a dated model ID finds its row. A longer prompt costs more only where LONG_PROMPT_PRICES says so.
 */
export const PRICES: Readonly<Record<string, Price>> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

/** Input tokens of one request, cached or not, above which LONG_PROMPT_PRICES apply to the whole request. */
export const LONG_PROMPT_TOKENS = 100_000;

export const LONG_PROMPT_PRICES: Readonly<Record<string, Price>> = {
  'claude-haiku-5-5': { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
};

/** USD for one web search ($10 per 1,000), on top of the tokens. */
export const WEB_SEARCH_USD = 0.01;

/** A model not in the table costs as much as the most expensive one, so the estimate errs high, never low. */
const FALLBACK: Price = PRICES['claude-fable-5-2']!;

export function priceOf(model: string, longPrompt = false): Price {
  const key = Object.keys(PRICES).find((k) => model === k || model.startsWith(`${k}-`));
  if (!key) return FALLBACK;
  return (longPrompt ? LONG_PROMPT_PRICES[key] : undefined) ?? PRICES[key]!;
}

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** `longPrompt`: the request (or each request of the sum) had more than LONG_PROMPT_TOKENS input tokens. */
export function costUsd(model: string, tokens: Tokens, extra: { longPrompt?: boolean; webSearches?: number } = {}): number {
  const p = priceOf(model, extra.longPrompt);
  return (tokens.input * p.input + tokens.output * p.output + tokens.cacheRead * p.cacheRead + tokens.cacheWrite * p.cacheWrite) / 1_000_000 + (extra.webSearches ?? 0) * WEB_SEARCH_USD;
}

/** CLAUDE_CREDIT_BUDGET_USD and CLAUDE_CREDIT_CYCLE_DAY. */
export type CreditCycle = { budgetUsd: number; cycleDay: number };

const SEOUL_OFFSET_MS = 9 * 3_600_000; // Asia/Seoul has no daylight saving time.
const DAY_MS = 86_400_000;

/** Midnight Seoul time of `day` in the given month, as a UTC instant. A day past the month's end means its last day. */
function seoulMidnight(year: number, month: number, day: number): Date {
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, last)) - SEOUL_OFFSET_MS);
}

/** The credit cycle that holds `now`: from the cycle day 00:00 Seoul time to the same day of the next month. */
export function cycleBounds(now: Date, cycleDay: number): { start: Date; end: Date } {
  const seoul = new Date(now.getTime() + SEOUL_OFFSET_MS);
  const year = seoul.getUTCFullYear();
  const month = seoul.getUTCMonth();
  let start = seoulMidnight(year, month, cycleDay);
  if (start > now) start = seoulMidnight(year, month - 1, cycleDay);
  const startSeoul = new Date(start.getTime() + SEOUL_OFFSET_MS);
  const end = seoulMidnight(startSeoul.getUTCFullYear(), startSeoul.getUTCMonth() + 1, cycleDay);
  return { start, end };
}

/** Estimated dollars of every ai_usage row since `start`, or only of the rows with this `page` (one scheduled job). */
export async function spentSince(db: Db, start: Date, page?: string): Promise<number> {
  const { rows } = await db.query<{ model: string; long_prompt: boolean; input: string; output: string; cache_read: string; cache_write: string; web_searches: string }>(
    `select model, (input_tokens + cache_read_tokens + cache_write_tokens) > ${LONG_PROMPT_TOKENS} as long_prompt,
            sum(input_tokens)::text as input, sum(output_tokens)::text as output,
            sum(cache_read_tokens)::text as cache_read, sum(cache_write_tokens)::text as cache_write,
            sum(web_searches)::text as web_searches
       from ai_usage where created_at >= $1 and ($2::text is null or page = $2) group by model, long_prompt`,
    [start, page ?? null],
  );
  return rows.reduce(
    (sum, r) => sum + costUsd(r.model, { input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cache_read), cacheWrite: Number(r.cache_write) }, { longPrompt: r.long_prompt, webSearches: Number(r.web_searches) }),
    0,
  );
}

export type PaceLevel = 'high' | 'normal' | 'low' | 'stop';

export type Pace = {
  start: Date;
  end: Date;
  budgetUsd: number;
  spentUsd: number;
  /** Where the spend should be by now: the usable 90% times the share of the cycle that has passed. */
  targetUsd: number;
  /** What is left of the usable 90%, spread evenly over the days left (at least one). */
  dailyTargetUsd: number;
  level: PaceLevel;
};

/** Share of the budget kept for interactive use; scheduled jobs aim at the rest. */
export const RESERVE = 0.1;
/** How far, as a share of the usable budget, the spend may be from the target before the level changes. */
export const BAND = 0.1;

export function paceOf(spentUsd: number, credit: CreditCycle, now: Date): Pace {
  const { start, end } = cycleBounds(now, credit.cycleDay);
  const usable = credit.budgetUsd * (1 - RESERVE);
  const passed = Math.min(1, Math.max(0, (now.getTime() - start.getTime()) / (end.getTime() - start.getTime())));
  const targetUsd = usable * passed;
  const daysLeft = Math.max(1, Math.ceil((end.getTime() - now.getTime()) / DAY_MS));
  const dailyTargetUsd = Math.max(0, usable - spentUsd) / daysLeft;
  let level: PaceLevel = 'normal';
  if (spentUsd >= usable) level = 'stop';
  else if (spentUsd < targetUsd - BAND * usable) level = 'high';
  else if (spentUsd > targetUsd + BAND * usable) level = 'low';
  return { start, end, budgetUsd: credit.budgetUsd, spentUsd, targetUsd, dailyTargetUsd, level };
}

/** The pace now, read from ai_usage. */
export async function currentPace(db: Db, credit: CreditCycle, now: Date = new Date()): Promise<Pace> {
  const { start } = cycleBounds(now, credit.cycleDay);
  return paceOf(await spentSince(db, start), credit, now);
}

/** The period a scheduled review covers. */
export type Period = 'day' | 'week' | 'month';

export type Effort = 'low' | 'medium' | 'high';

/** Model, effort, length and requests for a pace level; undefined when the usable credit is spent. */
export type Plan = { model: string; effort: Effort; words: number; maxRequests: number };

const MODELS: Record<Exclude<PaceLevel, 'stop'>, string | undefined> = { low: 'claude-sonnet-5-5', normal: undefined, high: 'claude-fable-5-2' };
// Set for each level, because the default differs by model (Opus 5.5 medium, Sonnet 5.5 and Fable 5.2 high).
const EFFORT: Record<Exclude<PaceLevel, 'stop'>, Effort> = { low: 'medium', normal: 'medium', high: 'high' };
const WORDS: Record<Period, Record<Exclude<PaceLevel, 'stop'>, number>> = {
  day: { low: 120, normal: 200, high: 350 },
  week: { low: 200, normal: 300, high: 500 },
  month: { low: 300, normal: 500, high: 800 },
};
const REQUESTS: Record<Exclude<PaceLevel, 'stop'>, number> = { low: 8, normal: 12, high: 20 };

/** `normal` uses the configured model (CLAUDE_MODEL). */
export function planFor(level: PaceLevel, period: Period, model: string): Plan | undefined {
  if (level === 'stop') return undefined;
  return { model: MODELS[level] ?? model, effort: EFFORT[level], words: WORDS[period][level], maxRequests: REQUESTS[level] };
}

/** The plan for this moment: from the pace when a credit is set, else `normal`. */
export async function currentPlan(db: Db, credit: CreditCycle | undefined, model: string, period: Period, now: Date = new Date()): Promise<Plan | undefined> {
  const level = credit ? (await currentPace(db, credit, now)).level : 'normal';
  return planFor(level, period, model);
}
