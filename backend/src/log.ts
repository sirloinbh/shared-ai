// Error lines as one JSON object per line, the shape project-standards docs/logging.md sets. The daily report
// (deploy/report.sh) and the deploy count only lines with "level":"error" (#124). A line names the error by class and
// short code; never pass a message, a prompt, a tool input or an answer.

type Fields = Record<string, string | number | boolean>;

/** One JSON line. `warn` is for what mends itself and must not fail the daily report. */
export const logLine = (level: 'error' | 'warn', event: string, fields: Fields = {}): string => JSON.stringify({ time: new Date().toISOString(), level, event, ...fields });

/** The error's class name and, when there is one, its short code (`ECONNRESET`, `57P01`) or HTTP status. */
export function describeError(err: unknown): Fields {
  if (!(err instanceof Error)) return { error: 'unknown' };
  const { code, status } = err as { code?: unknown; status?: unknown };
  const short = typeof code === 'string' && /^\w{1,40}$/.test(code) ? code : typeof status === 'number' ? `http_${status}` : undefined;
  return { error: err.name === 'Error' ? err.constructor.name : err.name, ...(short ? { code: short } : {}) };
}

export function logError(event: string, err?: unknown, fields: Fields = {}, log: (line: string) => void = console.error): void {
  log(logLine('error', event, { ...fields, ...(err === undefined ? {} : describeError(err)) }));
}
