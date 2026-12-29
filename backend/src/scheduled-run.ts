// What the scheduled jobs share (weekly-review.ts, period-review.ts, insights.ts): run Claude over read-only tools once
// for a period and store the text only when Claude finished it (#109). A stored row stops a second run, so a cut-off
// answer must never be stored.
import { CHAT_MAX_TOKENS, textOf } from './chat.js';
import { BudgetExceededError, type ClaudeCaller } from './claude.js';
import type { Db } from './db.js';
import { runToolLoop, type ToolSource } from './loop.js';
import { type CreditCycle, currentPlan, type Period, type Plan } from './pace.js';

export type ScheduledDeps = { db: Db; caller: ClaudeCaller | undefined; model: string; credit?: CreditCycle | undefined; log?: (line: string) => void };

/** `unfinished`: Claude answered, but the answer was cut off, refused or still asked for a tool. Nothing is stored. */
export type RunResult = 'created' | 'exists' | 'no-claude' | 'no-tools' | 'empty' | 'unfinished' | 'paused' | 'budget' | 'failed';

export type ScheduledRun = {
  /** For log lines, for example `weekly review`. */
  label: string;
  period: Period;
  hub: ToolSource;
  /** True when this period already has its row. */
  exists: () => Promise<boolean>;
  request: (plan: Plan) => { system: string; prompt: string };
  context: { app: string | null; page: string; client: string };
  store: (body: string, model: string) => Promise<void>;
};

/** Runs one job for its period, once. Never throws. */
export async function runAndStore(deps: ScheduledDeps, run: ScheduledRun, now: Date): Promise<RunResult> {
  const log = deps.log ?? console.error;
  if (!deps.caller) return 'no-claude';
  try {
    if (await run.exists()) return 'exists';
    if (run.hub.list().length === 0) return 'no-tools';
    const plan = await currentPlan(deps.db, deps.credit, deps.model, run.period, now);
    if (!plan) return 'paused';
    const { system, prompt } = run.request(plan);
    const { message, stopReason, stepLimit } = await runToolLoop({
      caller: deps.caller,
      hub: run.hub,
      // The prompt sets the length; max_tokens also has to hold the thinking, so it is far above it.
      request: { model: plan.model, max_tokens: CHAT_MAX_TOKENS, output_config: { effort: plan.effort }, system, messages: [{ role: 'user', content: prompt }] },
      context: run.context,
      approve: () => Promise.resolve(false),
      maxRequests: plan.maxRequests,
    });
    const body = textOf(message).trim();
    if (stopReason !== 'end_turn' || !body) {
      log(`${run.label} not stored (stop reason ${stopReason ?? 'none'}${stepLimit ? ', at the step limit' : ''}${body ? '' : ', no text'})`);
      return stopReason === 'end_turn' ? 'empty' : 'unfinished';
    }
    await run.store(body, plan.model);
    return 'created';
  } catch (err) {
    if (err instanceof BudgetExceededError) return 'budget';
    log(`${run.label} failed (${err instanceof Error ? err.name : 'unknown'})`);
    return 'failed';
  }
}

/** A period is tried until its attempts reach this, per process. */
export const MAX_ATTEMPTS = 3;

/**
 * What a result adds to the attempts of its period. A failure may be over in a moment, so it is tried three times. A run
 * that ended without a usable answer paid for the whole loop and is likely to end the same way, so it is tried twice.
 */
export function attemptsUsed(result: RunResult | 'too-early'): number {
  if (result === 'created' || result === 'exists') return MAX_ATTEMPTS;
  if (result === 'empty' || result === 'unfinished') return 2;
  return result === 'failed' ? 1 : 0;
}
