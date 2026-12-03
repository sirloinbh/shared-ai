// Service callers (#53): an app's backend calls shared-ai with a bearer token instead of the owner's session cookie.
// Each caller's token is configured in AI_SERVICE_TOKENS as `<caller>:<token>` (user decision 2026-11-29: raw tokens in
// env/SSM, so it is a secret like the other keys). At start a digest of each token is kept; a request's token is
// digested the same way and the two fixed-length digests are compared in constant time, so neither length nor content
// leaks through timing.
import { createHash, timingSafeEqual } from 'node:crypto';

export type ServiceCaller = {
  /** The caller app, e.g. `dev-career-portfolio`; it becomes the client `service:<name>` in the apps' audit rows. */
  name: string;
  /** SHA-256 of the token: a fixed length, whatever the token's length. */
  digest: Buffer;
  /** The apps whose tools this caller may use. Null: every app. */
  apps: readonly string[] | null;
  /**
   * The only write tools this caller may call, by hub name (`dev_career_portfolio__create_application`). Empty: none.
   * A caller never gets a write tool that is not named here, and even a named one is only a direct call: Claude is
   * never offered it in a chat turn.
   */
  writes: readonly string[];
};

const NAME = /^[a-z][a-z0-9-]*$/;
// A hub tool name: the app with `_` for `-`, two underscores, then the tool name.
const HUB_TOOL = /^[a-z][a-z0-9]*(_[a-z0-9]+)*__[a-z][a-z0-9]*(_[a-z0-9]+)+$/;
// At least 32 characters, from the base64url and base64 alphabets; no `:` or `,`, which separate the parts.
const TOKEN = /^[A-Za-z0-9._~+/=-]{32,256}$/;

/**
 * Reads `AI_SERVICE_TOKENS`: `<caller>:<token>[:<app>+<app>[:<write tool>+<write tool>]]`, comma separated. An empty app
 * part (`caller:token::tool`) means every app. A bad entry is an error at start,
 * not a silent skip. The error never quotes the entry, which holds a token.
 */
export function parseServiceCallers(value: string | undefined): ServiceCaller[] {
  const raw = value?.trim();
  if (!raw) return [];
  const callers = raw.split(',').map((entry, index): ServiceCaller => {
    const bad = (why: string) => new Error(`AI_SERVICE_TOKENS: entry ${index + 1} ${why} (use <caller>:<token>[:<app>+<app>[:<write tool>+<write tool>]])`);
    const [name, token, appList, writeList, ...extra] = entry.trim().split(':');
    if (extra.length > 0) throw bad('has too many parts');
    if (!name || !NAME.test(name)) throw bad('has an invalid caller name');
    if (!token || !TOKEN.test(token)) throw bad('has no token of 32 to 256 letters, digits or . _ ~ + / = -');
    let apps: string[] | null = null;
    if (appList) {
      apps = appList.split('+');
      if (apps.some((app) => !NAME.test(app))) throw bad('has an invalid app name');
    }
    const writes = writeList ? writeList.split('+') : [];
    if (writes.some((tool) => !HUB_TOOL.test(tool))) throw bad('has an invalid write tool name');
    return { name, digest: sha256(token), apps, writes };
  });
  if (new Set(callers.map((c) => c.name)).size !== callers.length) throw new Error('AI_SERVICE_TOKENS: a caller is listed twice');
  return callers;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest();

const BEARER = /^Bearer (\S{1,512})$/;

/**
 * The caller whose token this `Authorization` header carries, or null. The presented token is digested and compared in
 * constant time with every configured digest (no early exit), so timing does not show which caller or how much matched.
 */
export function authenticateService(header: string | undefined, callers: readonly ServiceCaller[]): ServiceCaller | null {
  const match = BEARER.exec(header ?? '');
  const presented = sha256(match?.[1] ?? '');
  let found: ServiceCaller | null = null;
  for (const caller of callers) if (timingSafeEqual(presented, caller.digest) && match) found = caller;
  return found;
}
