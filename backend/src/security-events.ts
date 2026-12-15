// Security events for shared-security (#1606; contract: shared-security docs/sending-events.md).
// Hits are counted per (type, key) in memory and one event per key goes out every minute, never one per request.
// A send never breaks the request that caused it: it runs in the background with a 2 s timeout, logs one line on failure, and drops the event.
// Events say what happened, never content: no prompt or answer text, no tool input, no tokens.

export type SecurityEventSink = {
  /** Counts one hit. `key` groups the hits (for example the scope or the tool name); `detail` is a short label, kept for the top list. */
  hit(type: string, key: string, detail?: string): void;
  /** Sends what is counted now. The timer calls it every minute; tests call it directly. */
  flush(): Promise<void>;
  /** Stops the timer and sends what is left. */
  close(): Promise<void>;
};

export type SecurityEventsOptions = {
  /** SECURITY_EVENTS_URL, for example http://shared-security-api:3118/events. */
  url: string;
  /** SECURITY_EVENTS_TOKEN: this service's intake token. */
  token: string;
  windowMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
};

/** A sink that drops everything: used while no intake token is set. */
export const noSecurityEvents: SecurityEventSink = { hit: () => undefined, flush: async () => undefined, close: async () => undefined };

type Bucket = { type: string; key: string; count: number; details: Map<string, number> };

const MAX_BUCKETS = 500;
const MAX_DETAILS = 20;

export function createSecurityEvents(options: SecurityEventsOptions): SecurityEventSink {
  const windowMs = options.windowMs ?? 60_000;
  const timeoutMs = options.timeoutMs ?? 2_000;
  const send = options.fetchImpl ?? fetch;
  const log = options.log ?? ((line: string) => console.error(line));
  let buckets = new Map<string, Bucket>();

  async function post(bucket: Bucket): Promise<void> {
    const top = [...bucket.details.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name]) => name);
    const body = { type: bucket.type, details: { key: bucket.key, count: bucket.count, window: `${Math.round(windowMs / 1000)}s`, top } };
    try {
      const res = await send(options.url, { method: 'POST', headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) log(`security-events: intake answered ${res.status} for ${bucket.type}`);
    } catch (err) {
      log(`security-events: could not send ${bucket.type} (${err instanceof Error ? err.name : 'unknown'})`);
    }
  }

  async function flush(): Promise<void> {
    if (buckets.size === 0) return;
    const sending = [...buckets.values()];
    buckets = new Map();
    await Promise.all(sending.map(post));
  }

  const timer = setInterval(() => void flush(), windowMs);
  timer.unref();

  return {
    hit(type, key, detail) {
      const id = `${type}\n${key}`;
      let bucket = buckets.get(id);
      if (!bucket) {
        // A flood of distinct keys must not grow memory without limit.
        if (buckets.size >= MAX_BUCKETS) return;
        bucket = { type, key, count: 0, details: new Map() };
        buckets.set(id, bucket);
      }
      bucket.count += 1;
      if (detail && (bucket.details.has(detail) || bucket.details.size < MAX_DETAILS)) bucket.details.set(detail, (bucket.details.get(detail) ?? 0) + 1);
    },
    flush,
    async close() {
      clearInterval(timer);
      await flush();
    },
  };
}

/** The sink for the given settings: real when both the URL and the token are set, otherwise a no-op. */
export const securityEventsFor = (url: string | undefined, token: string | undefined, log?: (line: string) => void): SecurityEventSink =>
  url && token ? createSecurityEvents({ url, token, ...(log ? { log } : {}) }) : noSecurityEvents;
