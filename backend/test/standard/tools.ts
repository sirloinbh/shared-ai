// Managed file. Edit it in sirloinbh/project-standards templates/app/backend/src/standard/
// AI tools of the app (ADR-0017, #559): the shared-ai service lists them with GET /internal/tools and calls one with
// POST /internal/tools/<name>. Every call carries a short-lived EdDSA JWT signed by shared-ai (owner, client, scopes);
// the app checks it with shared-ai's public key, checks the scope, and writes one audit_log row per call. A write tool
// runs in a transaction with its audit row. Input is any Standard Schema (the app's Zod 4 schemas), so this file
// imports no validation library. Docs: docs/ai-tools.md in project-standards.
//
//   app.use(express.json({ limit: '256kb' }));
//   registerToolRoutes(app, { app: 'workout-memo', tools, pool, publicKey: process.env.AI_TOOLS_PUBLIC_KEY, requireBinding: true });
import { createPublicKey, type KeyObject, verify } from 'node:crypto';

import type { Express, NextFunction, Request, Response } from 'express';

import { type AuditDb, type AuditEntry, writeAudit } from './audit.js';
import { type TxClient, withTransaction } from './db.js';

type StandardResult<T> = { value: T; issues?: undefined } | { issues: readonly { message: string }[] };
/** The Standard Schema interface (standardschema.dev) with its optional JSON Schema part, which Zod 4 implements. */
export type ToolInput<T = unknown> = {
  readonly '~standard': {
    validate: (value: unknown) => StandardResult<T> | Promise<StandardResult<T>>;
    jsonSchema?: { input: (options: { target: 'draft-2020-12' }) => Record<string, unknown> } | undefined;
    types?: { readonly input: unknown; readonly output: T } | undefined;
  };
};
type Output<S> = S extends ToolInput<infer T> ? T : never;

/** Who is calling, from the verified JWT. */
export type ToolCaller = { owner: string; client: string; scopes: readonly string[] };

export type ToolOutcome = {
  /** The JSON answer for the AI. */
  result: unknown;
  /** For the audit row: the record the tool read or changed, and small before/after summaries. */
  entityId?: string | number | null | undefined;
  before?: unknown;
  after?: unknown;
};

/** `D` is the app's database type (its `Db`), so `run` can call the app's own query functions. */
export type Tool<S extends ToolInput = ToolInput, D extends AuditDb = AuditDb> = {
  /** `<verb>_<noun>` in snake_case: `list_workouts`, `add_workout`. */
  name: string;
  description: string;
  input: S;
  /** `read` needs `<app>:read`, `write` needs `<app>:write`. */
  access: 'read' | 'write';
  /** The audit action and entity of the call. */
  action: AuditEntry['action'];
  entity: string;
  /** Marks a tool that deletes or overwrites data; clients ask before running it. */
  destructive?: boolean | undefined;
  /** `db` is the transaction client for a write tool and the pool for a read tool. */
  run: (input: Output<S>, context: { db: D; caller: ToolCaller }) => Promise<ToolOutcome>;
};

/**
 * Keeps the tool's input type for `run`; the list passed to registerToolRoutes holds any tools. Annotate the
 * context to get the app's database type: `run: async (input, { db }: { db: Db }) => …`.
 */
export function defineTool<S extends ToolInput, D extends AuditDb = AuditDb>(tool: Tool<S, D>): Tool<ToolInput, D> {
  return tool;
}

/** The database setting the row-level security policies read (docs/user-data.md). */
const USER_SETTING = 'app.user_id';

/** Sets the caller as the database user for the open transaction only (`set_config(..., true)`). */
async function setCaller(client: AuditDb, owner: string) {
  await client.query('SELECT set_config($1, $2, true)', [USER_SETTING, owner]);
}

/** A pg Pool: `query` for read tools and audit rows, `connect` for a write tool's transaction. */
export type ToolPool<D extends AuditDb = AuditDb> = D & { connect: () => Promise<D & TxClient> };

// shared-ai signs a token for one call (it uses 60 s); a token valid for longer than this is rejected.
export const MAX_TOKEN_SECONDS = 120;
/** The `tool` claim of the token for GET /internal/tools. */
export const LIST_TOOL = '@list';
const CLOCK_SKEW_SECONDS = 30;
const NAME = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;

class CallError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function base64url(part: string) {
  return Buffer.from(part, 'base64url');
}

/** The verified token: the caller plus the claims that bind it to one call (`null` when an older signer omits them). */
export type VerifiedCall = ToolCaller & { jti: string | null; tool: string | null; exp: number };

/** Checks a compact EdDSA JWT from shared-ai for this app and returns the caller, or throws a 401 CallError. */
export function verifyCallToken(token: string, key: KeyObject, app: string, now = Date.now()): VerifiedCall {
  const parts = token.split('.');
  if (parts.length !== 3) throw new CallError(401, 'Invalid call token');
  const [header, payload, signature] = parts as [string, string, string];
  let head: { alg?: unknown };
  let claims: Record<string, unknown>;
  try {
    head = JSON.parse(base64url(header).toString('utf8')) as { alg?: unknown };
    claims = JSON.parse(base64url(payload).toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new CallError(401, 'Invalid call token');
  }
  if (typeof head !== 'object' || head === null || typeof claims !== 'object' || claims === null) {
    throw new CallError(401, 'Invalid call token');
  }
  if (head.alg !== 'EdDSA') throw new CallError(401, 'Invalid call token');
  let valid = false;
  try {
    valid = verify(null, Buffer.from(`${header}.${payload}`), key, base64url(signature));
  } catch {
    // A malformed signature is a bad token, not a server error.
  }
  if (!valid) throw new CallError(401, 'Invalid call token');
  const seconds = Math.floor(now / 1000);
  const { iss, aud, sub, client, scope, iat, exp, jti, tool } = claims;
  if (iss !== 'shared-ai' || aud !== app) throw new CallError(401, 'Call token is not for this app');
  if (typeof iat !== 'number' || typeof exp !== 'number' || iat > seconds + CLOCK_SKEW_SECONDS) {
    throw new CallError(401, 'Invalid call token');
  }
  if (exp <= seconds - CLOCK_SKEW_SECONDS || exp - iat > MAX_TOKEN_SECONDS) {
    throw new CallError(401, 'Call token expired');
  }
  if (typeof sub !== 'string' || !sub || typeof client !== 'string' || !client || typeof scope !== 'string') {
    throw new CallError(401, 'Invalid call token');
  }
  if ((jti !== undefined && (typeof jti !== 'string' || !jti)) || (tool !== undefined && (typeof tool !== 'string' || !tool))) {
    throw new CallError(401, 'Invalid call token');
  }
  return {
    owner: sub,
    client,
    scopes: scope.split(' ').filter(Boolean),
    jti: jti ?? null,
    tool: tool ?? null,
    exp,
  };
}

/** `jti` values of accepted tokens, kept until their expiry plus the clock skew, so a captured token cannot be replayed. */
export function createSeenTokens() {
  const seen = new Map<string, number>();
  return {
    /** Records the token; false when its `jti` was already used. */
    use(jti: string, exp: number, now = Date.now()) {
      const seconds = Math.floor(now / 1000);
      for (const [id, until] of seen) if (until <= seconds) seen.delete(id);
      if (seen.has(jti)) return false;
      seen.set(jti, exp + CLOCK_SKEW_SECONDS);
      return true;
    },
  };
}

type CallContext = { key: KeyObject; app: string; seen: ReturnType<typeof createSeenTokens>; requireBinding: boolean };

/**
 * Verifies the Bearer token of one call: it must name this tool and carry a `jti` not seen before. A token without
 * `tool` or `jti` (an older shared-ai) passes only while `requireBinding` is false.
 */
function caller(req: Request, ctx: CallContext, tool: string) {
  const match = /^Bearer (\S+)$/.exec(req.get('authorization') ?? '');
  if (!match?.[1]) throw new CallError(401, 'Call token missing');
  const verified = verifyCallToken(match[1], ctx.key, ctx.app);
  if (verified.tool === null || verified.jti === null) {
    if (ctx.requireBinding) throw new CallError(401, 'Call token is not bound to one call');
    return verified;
  }
  if (verified.tool !== tool) throw new CallError(401, 'Call token is not for this tool');
  if (!ctx.seen.use(verified.jti, verified.exp)) throw new CallError(401, 'Call token was already used');
  return verified;
}

/** The tool list entry shared-ai turns into an MCP tool (it adds the app prefix to the name). */
export function describeTool(tool: Tool<ToolInput, never>, app: string) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.input['~standard'].jsonSchema?.input({ target: 'draft-2020-12' }) ?? { type: 'object' },
    scope: `${app}:${tool.access}`,
    annotations: { readOnlyHint: tool.access === 'read', destructiveHint: tool.destructive === true },
  };
}

/**
 * The default for `log`: one JSON line in the shape of the request log, with `"level":"error"` so the daily error report
 * counts it (ADR-0021), and the error's message and code, no stack trace (#1036).
 */
function logToolError(message: string, err: unknown) {
  const { message: detail, code } = (typeof err === 'object' && err !== null ? err : {}) as { message?: unknown; code?: unknown };
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      level: 'error',
      event: 'audit_write_failed',
      message,
      error: typeof detail === 'string' ? detail : String(err),
      ...(code === undefined ? {} : { code }),
    }),
  );
}

/**
 * Serves the tools at /internal/tools when the shared-ai public key (PEM, Ed25519) is set; without it the routes are
 * not registered and the paths answer the app's JSON 404. Register it after express.json() and before notFound.
 */
export function registerToolRoutes<D extends AuditDb>(
  app: Express,
  options: {
    app: string;
    tools: readonly Tool<ToolInput, D>[];
    pool: ToolPool<D>;
    publicKey: string | undefined;
    /** Reject a token without `tool` and `jti`. Set it once shared-ai signs them (docs/ai-tools.md, deploy order). */
    requireBinding?: boolean;
    /** Where a failed best-effort audit write is reported. Default: one JSON line with `level: "error"` (logToolError). */
    log?: (message: string, err: unknown) => void;
  },
) {
  if (!options.publicKey) return;
  const ctx: CallContext = {
    key: createPublicKey(options.publicKey.replace(/\\n/g, '\n')),
    app: options.app,
    seen: createSeenTokens(),
    requireBinding: options.requireBinding === true,
  };
  const byName = new Map<string, Tool<ToolInput, D>>();
  for (const tool of options.tools) {
    if (!NAME.test(tool.name) || byName.has(tool.name)) throw new Error(`Invalid or repeated tool name: ${tool.name}`);
    byName.set(tool.name, tool);
  }
  // Built once, so an input schema JSON Schema cannot express fails at start, not on every list call.
  const listed = { app: options.app, tools: options.tools.map((tool) => describeTool(tool, options.app)) };
  const log = options.log ?? logToolError;
  // The rows for a denied, invalid, or failed call and the row of a read are best effort: if the audit table or the
  // connection is broken, the caller still gets the original answer or error, and the failed write is logged.
  const auditSoft = async (owner: string, entry: AuditEntry) => {
    try {
      // As the caller (#1668): audit_log has a forced row-level security policy on `user_id`, so under a role it applies
      // to, a row written with no `app.user_id` is refused. The setting lasts for this transaction only.
      await withTransaction(options.pool, async (client) => {
        await setCaller(client, owner);
        await writeAudit(client, entry);
      });
    } catch (err) {
      log('Tool audit row could not be written', err);
    }
  };
  const fail = (res: Response, err: unknown, next: NextFunction) => {
    if (err instanceof CallError) res.status(err.status).json({ error: err.message });
    else next(err);
  };

  app.get('/internal/tools', (req: Request, res: Response, next: NextFunction) => {
    try {
      caller(req, ctx, LIST_TOOL);
      res.json(listed);
    } catch (err) {
      fail(res, err, next);
    }
  });

  app.post('/internal/tools/:name', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const who = caller(req, ctx, String(req.params['name']));
      const tool = byName.get(String(req.params['name']));
      if (!tool) throw new CallError(404, 'Tool not found');
      const requestId: unknown = res.locals['requestId'];
      const audit = {
        actor: { type: 'ai-tool', id: who.owner, client: who.client, tool: tool.name },
        action: tool.action,
        entity: tool.entity,
        requestId: typeof requestId === 'string' ? requestId : null,
      } satisfies Partial<AuditEntry>;
      if (!who.scopes.includes(`${options.app}:${tool.access}`)) {
        await auditSoft(who.owner, { ...audit, result: 'denied' });
        throw new CallError(403, `Scope ${options.app}:${tool.access} is required`);
      }
      const checked = await tool.input['~standard'].validate(req.body ?? {});
      if (checked.issues) {
        await auditSoft(who.owner, { ...audit, result: 'error' });
        throw new CallError(400, checked.issues.map((issue) => issue.message).join(', ') || 'Invalid input');
      }
      if (tool.access === 'read') {
        let outcome: ToolOutcome;
        try {
          outcome = await tool.run(checked.value, { db: options.pool, caller: who });
        } catch (err) {
          await auditSoft(who.owner, { ...audit, result: 'error' });
          throw err;
        }
        await auditSoft(who.owner, { ...audit, entityId: outcome.entityId ?? null });
        res.json({ result: outcome.result });
        return;
      }
      let outcome: ToolOutcome;
      try {
        outcome = await withTransaction(options.pool, async (client) => {
          await setCaller(client, who.owner);
          const done = await tool.run(checked.value, { db: client, caller: who });
          await writeAudit(client, {
            ...audit,
            entityId: done.entityId ?? null,
            before: done.before,
            after: done.after,
          });
          return done;
        });
      } catch (err) {
        // The change rolled back with its row; this row records the failed attempt.
        await auditSoft(who.owner, { ...audit, result: 'error' });
        throw err;
      }
      res.json({ result: outcome.result });
    } catch (err) {
      fail(res, err, next);
    }
  });
}
