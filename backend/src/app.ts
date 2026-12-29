import express, { type ErrorRequestHandler } from 'express';

import { type CaptureDeps, createCaptureRouter } from './capture.js';
import { type ChatDeps, createChatRouter } from './chat.js';
import { createTodayRouter, type TodayDeps } from './today.js';
import { createReviewRouter, type ReviewRouteDeps } from './weekly-review.js';
import { createInternalUsageRouter, type InternalUsageDeps } from './internal-usage.js';
import { logError } from './log.js';
import { createServiceRouter, type ServiceDeps } from './service.js';

export type AppOptions = {
  /** Resolves when the database answers. */
  ping: () => Promise<void>;
  /** The apps whose tools the hub holds now. */
  apps: () => string[];
  /** The AI shell's routes (#612). Left out, /api/chat answers 404. */
  chat?: ChatDeps;
  /** Quick capture (#1313). Needs `chat` too (its guard covers these routes); left out, /api/chat/capture answers 404. */
  capture?: CaptureDeps;
  /** The latest weekly review (#1316). Needs `chat` too (its guard covers the route). */
  review?: ReviewRouteDeps;
  /** The home screen's today cards (#1312). Needs `chat` too (its guard covers the route). */
  today?: TodayDeps;
  /** The service-token caller API for app backends (#53). Left out, /api/service answers 404. */
  service?: ServiceDeps;
  /** The admin console's usage read (epic #1588). Left out, /api/internal/usage answers 404. */
  internalUsage?: InternalUsageDeps;
};

/** What a route did not catch: a request error (a bad or too large body) keeps its status, anything else is a logged 500. */
const onError: ErrorRequestHandler = (err: unknown, req, res, next) => {
  const { status, limit } = (err ?? {}) as { status?: unknown; limit?: unknown };
  const known = typeof status === 'number' && status >= 400 && status < 500 ? status : undefined;
  if (known === undefined) logError('request_error', err, { method: req.method, path: req.path });
  if (res.headersSent) return next(err);
  // The body parser puts its limit on the error, in bytes.
  const tooLarge = typeof limit === 'number' ? `The request body must be at most ${Math.floor(limit / 1024)} kB` : 'The request body is too large';
  res.status(known ?? 500).json({ error: known === undefined ? 'Internal error' : known === 413 ? tooLarge : 'Invalid request' });
};

/** The HTTP API: the health check and, when `chat` is given, the AI shell's /api/chat. */
export function createApp({ ping, apps, chat, capture, review, today, service, internalUsage }: AppOptions) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((_req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Content-Security-Policy': "frame-ancestors 'none'", 'Cache-Control': 'no-store' });
    next();
  });

  app.get('/api/health', async (_req, res) => {
    try {
      await ping();
      res.json({ status: 'ok', apps: apps() });
    } catch {
      res.status(503).json({ status: 'db_unavailable' });
    }
  });

  if (chat) app.use('/api', createChatRouter(chat));
  if (chat && capture) app.use('/api', createCaptureRouter(capture));
  if (chat && review) app.use('/api', createReviewRouter(review));
  if (chat && today) app.use('/api', createTodayRouter(today));
  if (service) app.use('/api', createServiceRouter(service));
  if (internalUsage) app.use('/api', createInternalUsageRouter(internalUsage));

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });
  app.use(onError);
  return app;
}
