// A small fixed-window limiter by client address, for the service-token API (#53). It slows token guessing and runaway
// callers; the monthly token budget still guards Claude. In memory, one process: enough for one container.
import type { NextFunction, Request, RequestHandler, Response } from 'express';

export type RateLimitOptions = {
  /** Requests allowed per address in one window. */
  limit: number;
  windowMs?: number;
  now?: () => number;
};

export function rateLimit({ limit, windowMs = 60_000, now = Date.now }: RateLimitOptions): RequestHandler {
  const windows = new Map<string, { start: number; count: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const time = now();
    // Old windows go first, so the map cannot grow without bound.
    for (const [key, entry] of windows) if (time - entry.start >= windowMs) windows.delete(key);
    const key = req.ip ?? 'unknown';
    const entry = windows.get(key) ?? { start: time, count: 0 };
    entry.count += 1;
    windows.set(key, entry);
    if (entry.count > limit) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((entry.start + windowMs - time) / 1000))));
      return void res.status(429).json({ error: 'Too many requests' });
    }
    next();
  };
}
