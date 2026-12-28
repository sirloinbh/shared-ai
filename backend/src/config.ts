import { type AppTarget, toolApps } from './apps.js';
import type { CreditCycle } from './pace.js';
import { parseServiceCallers, type ServiceCaller } from './service-auth.js';

const required = (env: NodeJS.ProcessEnv, key: string): string => {
  const value = env[key]?.trim();
  if (!value) throw new Error(`${key} is not set (see .env.example)`);
  return value;
};

const positiveInt = (env: NodeJS.ProcessEnv, key: string, fallback?: number): number => {
  const raw = env[key]?.trim();
  if (!raw) {
    if (fallback === undefined) throw new Error(`${key} is not set (see .env.example)`);
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${key} must be a positive whole number`);
  return value;
};

const usageToken = (env: NodeJS.ProcessEnv): string | undefined => {
  const value = env.AI_USAGE_TOKEN?.trim();
  if (!value) return undefined;
  if (!/^[A-Za-z0-9._~+/=-]{32,256}$/.test(value)) throw new Error('AI_USAGE_TOKEN must be 32 to 256 letters, digits or . _ ~ + / = -');
  return value;
};

/** CLAUDE_CREDIT_BUDGET_USD (dollars, may have cents) and CLAUDE_CREDIT_CYCLE_DAY (1 to 31, default 1). No budget: no credit cycle. */
const creditCycle = (env: NodeJS.ProcessEnv): CreditCycle | undefined => {
  const raw = env.CLAUDE_CREDIT_BUDGET_USD?.trim();
  if (!raw) return undefined;
  const budgetUsd = Number(raw);
  if (!/^\d+(\.\d{1,2})?$/.test(raw) || !(budgetUsd > 0)) throw new Error('CLAUDE_CREDIT_BUDGET_USD must be a positive number of dollars, for example 200');
  const cycleDay = positiveInt(env, 'CLAUDE_CREDIT_CYCLE_DAY', 1);
  if (cycleDay > 31) throw new Error('CLAUDE_CREDIT_CYCLE_DAY must be a day of the month from 1 to 31');
  return { budgetUsd, cycleDay };
};

export type HubConfig = {
  apps: AppTarget[];
  signingKey: string;
  owner: string;
  refreshMs: number;
};

/** What the tool hub needs: the apps, the signing key, and the owner. The MCP stdio entry needs only this. */
export function loadHubConfig(env: NodeJS.ProcessEnv = process.env): HubConfig {
  return {
    apps: toolApps(env),
    signingKey: required(env, 'AI_TOOLS_SIGNING_KEY'),
    owner: env.AI_OWNER_ID?.trim() || 'owner',
    refreshMs: positiveInt(env, 'AI_TOOLS_REFRESH_SECONDS', 180) * 1000,
  };
}

export type ServerConfig = HubConfig & {
  databaseUrl: string;
  port: number;
  monthlyTokenLimit: number;
  /** The monthly Claude credit and its renewal day (ADR-0036). Unset: the token limit is the shared budget. */
  credit: CreditCycle | undefined;
  /** Tokens one user may use per month (AI_USER_MONTHLY_TOKEN_LIMIT); the owner is exempt. */
  userMonthlyTokenLimit: number;
  /** Tokens each service caller may use per month on /api/service/chat (AI_SERVICE_CALLER_MONTHLY_TOKEN_LIMIT). */
  callerMonthlyTokenLimit: number;
  /** Tokens per month by plan (AI_PLAN_TOKEN_LIMITS=`free:200000,plus:1000000`); a plan not listed gets `userMonthlyTokenLimit` (#34). */
  planTokenLimits: Record<string, number>;
  /** Every signed-in user may use the AI shell (AI_OPEN_TO_USERS=true). Default: only the owner. */
  openToUsers: boolean;
  anthropicApiKey: string | undefined;
  model: string;
  /** The shared sign-in service on the shared-auth network (AUTH_INTERNAL_URL). Unset: the AI shell is off. */
  authUrl: string | undefined;
  /** The root domain whose subdomains may call /api/chat from a browser (AI_ROOT_DOMAIN). Unset: no browser origin. */
  rootDomain: string | undefined;
  /** Apps whose backends may call /api/service (AI_SERVICE_TOKENS, hashes only). Empty: the routes are off. */
  serviceCallers: ServiceCaller[];
  /** Where security events go (SECURITY_EVENTS_URL) and this service's intake token (SECURITY_EVENTS_TOKEN). Either unset: no events are sent (#1606). */
  /** AI_USAGE_TOKEN: bearer token for GET /api/internal/usage (the admin console). Unset: the route is off. */
  usageToken: string | undefined;
  securityEventsUrl: string | undefined;
  securityEventsToken: string | undefined;
};

/** `free:200000,plus:1000000` as a map. A malformed entry stops the start: a typo must not silently remove a cap. */
export function parsePlanLimits(value: string | undefined): Record<string, number> {
  const limits: Record<string, number> = {};
  for (const entry of (value ?? '').split(',').map((e) => e.trim()).filter(Boolean)) {
    const match = /^([a-z][a-z0-9_-]{0,31}):([1-9][0-9]*)$/.exec(entry);
    if (!match) throw new Error('AI_PLAN_TOKEN_LIMITS must look like free:200000,plus:1000000');
    limits[match[1]!] = Number(match[2]);
  }
  return limits;
}

/**
 * AI_OPEN_TO_USERS is refused: the AI shell offers every app's tools to whoever may chat, and the generated app list
 * does not say which apps are for the owner only (#107). The open mode in the routers stays for when it does.
 */
const openToUsers = (env: NodeJS.ProcessEnv): false => {
  if (env.AI_OPEN_TO_USERS?.trim().toLowerCase() === 'true') throw new Error('AI_OPEN_TO_USERS=true is not supported yet: other users would get the tools of owner-only apps (#107). Set it to false');
  return false;
};

/** Reads the service settings from the environment. Every key is listed in .env.example. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    ...loadHubConfig(env),
    databaseUrl: required(env, 'DATABASE_URL'),
    port: positiveInt(env, 'PORT', 3111),
    monthlyTokenLimit: positiveInt(env, 'AI_MONTHLY_TOKEN_LIMIT'),
    credit: creditCycle(env),
    userMonthlyTokenLimit: positiveInt(env, 'AI_USER_MONTHLY_TOKEN_LIMIT', 200_000),
    callerMonthlyTokenLimit: positiveInt(env, 'AI_SERVICE_CALLER_MONTHLY_TOKEN_LIMIT', 500_000),
    planTokenLimits: parsePlanLimits(env.AI_PLAN_TOKEN_LIMITS),
    openToUsers: openToUsers(env),
    anthropicApiKey: env.ANTHROPIC_API_KEY?.trim() || undefined,
    model: env.CLAUDE_MODEL?.trim() || 'claude-opus-5-5',
    authUrl: env.AUTH_INTERNAL_URL?.trim() || undefined,
    rootDomain: env.AI_ROOT_DOMAIN?.trim().toLowerCase() || undefined,
    serviceCallers: parseServiceCallers(env.AI_SERVICE_TOKENS),
    usageToken: usageToken(env),
    securityEventsUrl: env.SECURITY_EVENTS_URL?.trim() || undefined,
    securityEventsToken: env.SECURITY_EVENTS_TOKEN?.trim() || undefined,
  };
}
