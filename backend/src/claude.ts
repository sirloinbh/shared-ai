// Every Claude request of shared-ai goes through ClaudeCaller (ADR-0019): it checks the monthly token budget first,
// and records one ai_usage row per request, also when the request fails. A tool loop calls it once per turn, so each
// call inside the loop is checked too. The key comes from ANTHROPIC_API_KEY, which the deploy script reads from SSM
// (/sirloinbh/shared-ai/anthropic-api-key). Tests pass a fake client; no real key is ever needed.
import Anthropic from '@anthropic-ai/sdk';

import type { Db } from './db.js';
import { logError } from './log.js';
import { type CreditCycle, cycleBounds, spentSince } from './pace.js';
import { clientMonthTokens, lastPromptTokens, monthTokens, nextMonthStart, recordUsage, type UsageRow, userMonthTokens } from './usage.js';

/** The one SDK method this service uses, so a fake can stand in for the client in tests. */
export type MessagesClient = {
  messages: { create: (params: Anthropic.MessageCreateParamsNonStreaming, options?: { signal?: AbortSignal }) => Promise<Anthropic.Message> };
};

/**
 * How long the SDK waits for one answer, and how often it tries again after a lost connection, a timeout, a 429 or a 5xx
 * (#116). An answer is not streamed, so the time has to hold CHAT_MAX_TOKENS of output. One retry, because each one may
 * pay for the whole prompt again. The SDK's defaults are 10 minutes and 2 retries.
 */
export const CLIENT_OPTIONS = { timeout: 8 * 60_000, maxRetries: 1 } as const;

/** Where a request comes from, for the usage row. */
export type RequestContext = {
  conversationId?: string | null;
  app?: string | null;
  page?: string | null;
  userId?: string | null;
  /** `ai-shell` or `service:<caller>`. A service caller also has its own monthly cap. */
  client?: string | null;
  /** This user's monthly token cap, for example from their plan (#34). Unset: the caller's default. */
  userTokenLimit?: number | undefined;
  /** Dollars the rows with this `page` may cost per credit cycle: a service job (#172). It replaces the caller's token cap. */
  capUsd?: number | undefined;
};

export class BudgetExceededError extends Error {
  readonly used: number;
  readonly limit: number;
  /** `service`: the shared monthly budget is used up. `user`: this user's own monthly limit is reached (#77). `caller`: a service caller's, or one of its jobs' (#134, #172). */
  readonly scope: 'service' | 'user' | 'caller';
  /** When the limit starts again: the end of the credit cycle, or the next UTC month for a token limit (#115). */
  readonly resetsAt: Date;
  constructor(used: number, limit: number, resetsAt: Date, scope: 'service' | 'user' | 'caller' = 'service') {
    super(
      scope === 'user'
        ? 'Monthly limit reached: your AI token limit for this month is used up'
        : scope === 'caller'
          ? "Monthly limit reached: this caller's AI limit for this month is used up"
          : 'Monthly limit reached: the AI token budget for this month is used up',
    );
    this.used = used;
    this.limit = limit;
    this.scope = scope;
    this.resetsAt = resetsAt;
  }
}

/** What the chat, the service chat and quick capture tell the user about a reached limit, with the day it resets (#115). */
export function limitMessage(err: BudgetExceededError): string {
  const day = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', year: 'numeric' }).format(err.resetsAt);
  return `${err.scope === 'user' ? 'You have used your monthly AI limit.' : 'The monthly AI limit is reached.'} It resets on ${day}.`;
}

/** A short code for the usage row; never the message, which can quote the request. */
export function errorCode(err: unknown): string {
  if (err instanceof BudgetExceededError) return err.scope === 'service' ? 'budget' : `${err.scope}_budget`;
  if (err instanceof Anthropic.APIUserAbortError) return 'aborted';
  if (err instanceof Anthropic.APIConnectionTimeoutError) return 'timeout';
  if (err instanceof Anthropic.APIConnectionError) return 'connection';
  if (err instanceof Anthropic.APIError) return err.status ? `http_${err.status}` : 'api';
  return 'internal';
}

/** Input tokens after which a conversation takes no new turn: every step of a turn pays for the whole history again. */
export const MAX_PROMPT_TOKENS = 150_000;

export type ClaudeCallerOptions = {
  client: MessagesClient;
  db: Db;
  /** AI_MONTHLY_TOKEN_LIMIT: used when no credit cycle is set. */
  monthlyTokenLimit: number;
  /**
   * CLAUDE_CREDIT_BUDGET_USD and CLAUDE_CREDIT_CYCLE_DAY (ADR-0036). Set: the shared budget is the estimated dollars of
   * this credit cycle instead of the tokens of this calendar month.
   */
  credit?: CreditCycle | undefined;
  /** AI_USER_MONTHLY_TOKEN_LIMIT: tokens one user may use per month. Unset: no per-user limit. */
  userMonthlyTokenLimit?: number | undefined;
  /** AI_SERVICE_CALLER_MONTHLY_TOKEN_LIMIT: tokens each service caller may use per month. Unset: no per-caller limit. */
  callerMonthlyTokenLimit?: number | undefined;
  /** Users the per-user limit does not apply to (the owner); the shared budget still does. */
  unlimitedUserIds?: readonly string[];
  now?: () => Date;
  log?: (line: string) => void;
};

export class ClaudeCaller {
  private readonly options: Required<Omit<ClaudeCallerOptions, 'userMonthlyTokenLimit' | 'callerMonthlyTokenLimit' | 'credit'>> & Pick<ClaudeCallerOptions, 'userMonthlyTokenLimit' | 'callerMonthlyTokenLimit' | 'credit'>;

  constructor(options: ClaudeCallerOptions) {
    this.options = { now: () => new Date(), log: (line) => console.error(line), userMonthlyTokenLimit: undefined, callerMonthlyTokenLimit: undefined, credit: undefined, unlimitedUserIds: [], ...options };
  }

  /**
   * Throws BudgetExceededError when the shared budget is used up: the dollars of this credit cycle when a credit is set,
   * else this month's tokens. It is a soft cap: the request that crosses it still finishes, and requests running at the
   * same time are each checked on their own.
   */
  async checkBudget({ userId, userTokenLimit, client, page, capUsd }: RequestContext = {}): Promise<void> {
    const now = this.options.now();
    const { credit } = this.options;
    if (credit) {
      const { start, end } = cycleBounds(now, credit.cycleDay);
      const spent = await spentSince(this.options.db, start);
      if (spent >= credit.budgetUsd) throw new BudgetExceededError(spent, credit.budgetUsd, end);
    } else {
      const used = await monthTokens(this.options.db, now);
      if (used >= this.options.monthlyTokenLimit) throw new BudgetExceededError(used, this.options.monthlyTokenLimit, nextMonthStart(now));
    }
    const { callerMonthlyTokenLimit } = this.options;
    if (capUsd !== undefined && page) {
      const { start, end } = cycleBounds(now, credit?.cycleDay ?? 1);
      const spent = await spentSince(this.options.db, start, page);
      if (spent >= capUsd) throw new BudgetExceededError(spent, capUsd, end, 'caller');
    } else if (client?.startsWith('service:') && callerMonthlyTokenLimit !== undefined) {
      const spent = await clientMonthTokens(this.options.db, client, now);
      if (spent >= callerMonthlyTokenLimit) throw new BudgetExceededError(spent, callerMonthlyTokenLimit, nextMonthStart(now), 'caller');
    }
    const userMonthlyTokenLimit = userTokenLimit ?? this.options.userMonthlyTokenLimit;
    if (!userId || userMonthlyTokenLimit === undefined || this.options.unlimitedUserIds.includes(userId)) return;
    const own = await userMonthTokens(this.options.db, userId, now);
    if (own >= userMonthlyTokenLimit) throw new BudgetExceededError(own, userMonthlyTokenLimit, nextMonthStart(now), 'user');
  }

  /** True when a conversation's last request was so large that the next turn needs a new conversation (#117). */
  async conversationFull(conversationId: string): Promise<boolean> {
    return (await lastPromptTokens(this.options.db, conversationId)) > MAX_PROMPT_TOKENS;
  }

  /**
   * One Claude request: budget check, the call, and its usage row. An abort of `signal` stops it and throws the signal's
   * reason. The row of a stopped request has the code `aborted` and no tokens, because no answer says how many it used.
   */
  async create(params: Anthropic.MessageCreateParamsNonStreaming, context: RequestContext = {}, signal?: AbortSignal): Promise<Anthropic.Message> {
    await this.checkBudget(context);
    signal?.throwIfAborted();
    const started = Date.now();
    const base = { conversationId: context.conversationId ?? null, userId: context.userId ?? null, client: context.client ?? null, app: context.app ?? null, page: context.page ?? null };
    let message: Anthropic.Message;
    try {
      message = await this.options.client.messages.create(params, signal ? { signal } : undefined);
    } catch (err) {
      await this.record({
        ...base,
        model: params.model,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        latencyMs: Date.now() - started,
        stopReason: null,
        toolCalls: 0,
        webSearches: 0,
        errorCode: errorCode(err),
      });
      signal?.throwIfAborted();
      throw err;
    }
    const { usage } = message;
    await this.record({
      ...base,
      model: message.model,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      latencyMs: Date.now() - started,
      stopReason: message.stop_reason,
      toolCalls: message.content.filter((b) => b.type === 'tool_use').length,
      webSearches: usage.server_tool_use?.web_search_requests ?? 0,
      errorCode: null,
    });
    return message;
  }

  /** A row that cannot be written is logged; it must not lose a paid answer or hide the request's own error. */
  private async record(row: UsageRow): Promise<void> {
    try {
      await recordUsage(this.options.db, row);
    } catch (err) {
      logError('usage_row_not_written', err, { model: row.model, tokens: row.inputTokens + row.outputTokens }, this.options.log);
    }
  }
}
