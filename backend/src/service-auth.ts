// Service callers (#53): an app's backend calls shared-ai with a bearer token instead of the owner's session cookie.
// shared-ai holds only the SHA-256 hash of each caller's token (AI_SERVICE_TOKENS), so the env or SSM value is not a
// usable token. The caller keeps the raw token in its own secret store.
import { createHash, timingSafeEqual } from 'node:crypto';

export type ServiceCaller = {
  /** The caller app, e.g. `dev-career-portfolio`; it becomes the client `service:<name>` in the apps' audit rows. */
  name: string;
  hash: Buffer;
  /** The apps whose tools this caller may use. Null: every app. */
  apps: readonly string[] | null;
};

const NAME = /^[a-z][a-z0-9-]*$/;
const HASH = /^[0-9a-f]{64}$/;

/**
 * Reads `AI_SERVICE_TOKENS`: `<caller>:<sha256-hex>[:<app>+<app>]`, comma separated. A bad entry is an error at start,
 * not a silent skip. The error never quotes the entry, which holds a hash.
 */
export function parseServiceCallers(value: string | undefined): ServiceCaller[] {
  const raw = value?.trim();
  if (!raw) return [];
  const callers = raw.split(',').map((entry, index): ServiceCaller => {
    const bad = (why: string) => new Error(`AI_SERVICE_TOKENS: entry ${index + 1} ${why} (use <caller>:<sha256-hex>[:<app>+<app>])`);
    const [name, hash, appList, ...extra] = entry.trim().split(':');
    if (extra.length > 0) throw bad('has too many parts');
    if (!name || !NAME.test(name)) throw bad('has an invalid caller name');
    if (!hash || !HASH.test(hash)) throw bad('does not have a 64-character lowercase hex SHA-256 hash');
    let apps: string[] | null = null;
    if (appList !== undefined) {
      apps = appList.split('+');
      if (apps.some((app) => !NAME.test(app))) throw bad('has an invalid app name');
    }
    return { name, hash: Buffer.from(hash, 'hex'), apps };
  });
  if (new Set(callers.map((c) => c.name)).size !== callers.length) throw new Error('AI_SERVICE_TOKENS: a caller is listed twice');
  return callers;
}

const BEARER = /^Bearer (\S{1,512})$/;

/**
 * The caller whose token this `Authorization` header carries, or null. The presented token is hashed and compared in
 * constant time with every configured hash (no early exit), so timing does not show which caller or how much matched.
 */
export function authenticateService(header: string | undefined, callers: readonly ServiceCaller[]): ServiceCaller | null {
  const match = BEARER.exec(header ?? '');
  const presented = createHash('sha256')
    .update(match?.[1] ?? '')
    .digest();
  let found: ServiceCaller | null = null;
  for (const caller of callers) if (timingSafeEqual(presented, caller.hash) && match) found = caller;
  return found;
}
