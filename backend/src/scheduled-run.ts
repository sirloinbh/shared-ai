// What the scheduled jobs share (weekly-review.ts, period-review.ts, insights.ts): run Claude over read-only tools once
// for a period and store the text only when Claude finished it (#109). A stored row stops a second run, so a cut-off
// answer must never be stored.
import { CHAT_MAX_TOKENS, textOf } from './chat.js';
import { BudgetExceededError, type ClaudeCaller, errorCode } from './claude.js';
import type { Db } from './db.js';
import { logError } from './log.js';
import { runToolLoop, type ToolSource } from './loop.js';
import { type CreditCycle, currentPlan, cycleBounds, type Period, type Plan, spentSince } from './pace.js';

export type ScheduledDeps = { db: Db; caller: ClaudeCaller | undefined; model: string; credit?: CreditCycle | undefined; log?: (line: string) => void };

/**
 * `unfinished`: Claude answered, but the answer was cut off, refused or still asked for a tool. Nothing is stored.
 * `nothing-new`: the app has no new records for the job, so Claude was not asked (#165).
 * `capped`: the job spent its own monthly cap (ADR-0038).
 * `unreachable`: it failed before Claude gave any answer, so it cost nothing (#112); `failed` is every other failure.
 */
export type RunResult = 'created' | 'exists' | 'no-claude' | 'no-tools' | 'nothing-new' | 'capped' | 'empty' | 'unfinished' | 'paused' | 'budget' | 'unreachable' | 'failed';

export type ScheduledRun = {
  /** For log lines, for example `weekly review`. */
  label: string;
  period: Period;
  hub: ToolSource;
  /** Used instead of the plan of the pace, which then only decides whether the job may run (ADR-0038). */
  plan?: Plan | undefined;
  /** Dollars this job may spend per credit cycle. Checked before a run, so the run that crosses it still finishes. */
  capUsd?: number | undefined;
  /** True when this period already has its row. */
  exists: () => Promise<boolean>;
  /** False: the app has nothing new to write about, so the run ends before Claude is asked. */
  hasNews?: () => Promise<boolean>;
  request: (plan: Plan) => { system: string; prompt: string };
  context: { app: string | null; page: string; client: string };
  store: (body: string, model: string) => Promise<void>;
};

/** Runs one job for its period, once. Never throws. */
export async function runAndStore(deps: ScheduledDeps, run: ScheduledRun, now: Date): Promise<RunResult> {
  if (!deps.caller) return 'no-claude';
  let answers = 0;
  try {
    if (await run.exists()) return 'exists';
    if (run.hub.list().length === 0) return 'no-tools';
    const paced = await currentPlan(deps.db, deps.credit, deps.model, run.period, now);
    if (!paced) return 'paused';
    const plan = run.plan ?? paced;
    if (run.capUsd !== undefined && (await spentSince(deps.db, cycleBounds(now, deps.credit?.cycleDay ?? 1).start, run.context.page)) >= run.capUsd) return 'capped';
    if (run.hasNews && !(await run.hasNews())) return 'nothing-new';
    const { system, prompt } = run.request(plan);
    const { message, stopReason, stepLimit } = await runToolLoop({
      caller: deps.caller,
      hub: run.hub,
      // The prompt sets the length; max_tokens also has to hold the thinking, so it is far above it.
      request: { model: plan.model, max_tokens: CHAT_MAX_TOKENS, output_config: { effort: plan.effort }, system, messages: [{ role: 'user', content: prompt }] },
      context: run.context,
      approve: () => Promise.resolve(false),
      maxRequests: plan.maxRequests,
      hooks: { onMessage: () => void (answers += 1) },
    });
    const body = textOf(message).trim();
    if (stopReason !== 'end_turn' || !body) {
      logError('job_not_stored', undefined, { job: run.label, stopReason: stopReason ?? 'none', stepLimit, text: body !== '' }, deps.log);
      return stopReason === 'end_turn' ? 'empty' : 'unfinished';
    }
    await run.store(body, plan.model);
    return 'created';
  } catch (err) {
    if (err instanceof BudgetExceededError) return 'budget';
    logError('job_failed', err, { job: run.label }, deps.log);
    return costNothing(err, answers) ? 'unreachable' : 'failed';
  }
}

/**
 * A failure that cost nothing and may pass: Claude gave no answer in this run, and the reason was not a timeout (Claude
 * may have worked on it) or a request it refuses each time (a 4xx other than 429).
 */
function costNothing(err: unknown, answers: number): boolean {
  if (answers > 0) return false;
  const code = errorCode(err);
  return code !== 'timeout' && (code === 'http_429' || !/^http_4/.test(code));
}

/** A period is tried until its attempts reach this, per process. */
const MAX_ATTEMPTS = 3;
/** The wait after the first failure that cost nothing. It doubles each time, up to the longest one. */
const FIRST_RETRY_MS = 5 * 60_000;
const LONGEST_RETRY_MS = 6 * 3_600_000;
/** The wait before a job without new records, or at its cap, looks again: records of yesterday may still be added during the day. */
const LOOK_AGAIN_MS = 3 * 3_600_000;

/** What one scheduler tried so far, by period (and job), in memory: a restart starts from zero. */
export class Attempts {
  private readonly periods = new Map<string, { used: number; free: number; retryAt: number }>();

  /** True while the period has attempts left and is not waiting after a failure. */
  due(key: string, now: Date): boolean {
    const p = this.periods.get(key);
    return !p || (p.used < MAX_ATTEMPTS && now.getTime() >= p.retryAt);
  }

  /**
   * Counts a result. A failure may be over in a moment, so it is tried three times. A run that ended without a usable
   * answer paid for the whole loop and is likely to end the same way, so it is tried twice. A failure that cost nothing
   * is not counted but waits longer each time (#112). `paused` and `budget` are tried again on every tick, because the
   * pace and the budget can change within the period.
   */
  record(key: string, result: RunResult | 'too-early', now: Date): void {
    const p = this.periods.get(key) ?? { used: 0, free: 0, retryAt: 0 };
    if (result === 'created' || result === 'exists') p.used = MAX_ATTEMPTS;
    else if (result === 'empty' || result === 'unfinished') p.used += 2;
    else if (result === 'failed') p.used += 1;
    else if (result === 'nothing-new' || result === 'capped') p.retryAt = now.getTime() + LOOK_AGAIN_MS;
    else if (result === 'unreachable') p.retryAt = now.getTime() + Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** p.free++);
    this.periods.set(key, p);
  }
}
