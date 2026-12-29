// The home screen's "today" (#1312): one read-only call per app, no Claude involved.
//   POST /api/chat/today  {} -> { cards: [{ app, summary } | { app, error }] }
// Every app registers the read-only `today_summary` tool (docs/ai-tools.md in project-standards). This route calls it on
// each app that lists it, in parallel, checks the answer against the contract and returns one card per app; an app that
// does not answer (also one that served the tool before and is down now, #119), or answers something else, becomes an error
// card so the rest still show. The route lives under
// /api/chat so the AI shell's guard covers it (CORS for <app>.<root domain> with credentials, POST only, the header
// `X-Requested-With: ai-shell`); the owner's shared session is checked here.
import { type Request, Router } from 'express';
import { z } from 'zod';

import { sendRefusal } from './chat.js';
import type { HubTool, ToolHub } from './hub.js';
import type { SessionCheck } from './session.js';

export type TodayDeps = {
  session: SessionCheck;
  hub: Pick<ToolHub, 'list' | 'call' | 'downTools'>;
  owner: string;
};

export const SummarySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  headline: z.string().min(1).max(80),
  items: z.array(z.object({ label: z.string().min(1).max(40), value: z.string().min(1).max(60) })).max(4),
  empty: z.boolean(),
  path: z.string().regex(/^\/[^\s]{0,200}$/).refine((p) => !p.startsWith('//'), 'path must stay on the app'),
});
export type TodaySummary = z.infer<typeof SummarySchema>;
export type TodayCard = { app: string; summary: TodaySummary } | { app: string; error: string };

/** The read-only `today_summary` tools in a list. */
export const summaryTools = (tools: readonly HubTool[]): HubTool[] => tools.filter((t) => t.tool === 'today_summary' && t.annotations.readOnlyHint && t.scope.endsWith(':read'));

export async function collectCards(hub: TodayDeps['hub']): Promise<TodayCard[]> {
  const cards = await Promise.all(
    summaryTools(hub.list()).map(async (tool): Promise<TodayCard> => {
      try {
        const parsed = SummarySchema.safeParse(await hub.call(tool.name, {}, { client: 'home' }));
        return parsed.success ? { app: tool.app, summary: parsed.data } : { app: tool.app, error: 'The app answered in an unexpected shape' };
      } catch {
        return { app: tool.app, error: 'The app did not answer' };
      }
    }),
  );
  for (const tool of summaryTools(hub.downTools())) cards.push({ app: tool.app, error: 'The app did not answer' });
  return cards.sort((a, b) => a.app.localeCompare(b.app));
}

export function createTodayRouter(deps: TodayDeps): Router {
  const router = Router();
  router.post('/chat/today', async (req: Request, res) => {
    const result = await deps.session(req.headers.cookie);
    if (result.status === 'unavailable') return void res.status(503).json({ error: 'The sign-in service does not answer' });
    if (result.status === 'none') return void res.status(401).json({ error: 'Sign in first' });
    if (result.status === 'refused') return void sendRefusal(res, result.reason);
    if (result.user.id !== deps.owner) return void res.status(403).json({ error: 'This account may not use the AI shell' });
    res.json({ cards: await collectCards(deps.hub) });
  });
  return router;
}
