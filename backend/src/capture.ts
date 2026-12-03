// Quick capture (#1313): one sentence becomes proposed tool calls in the right apps, and nothing is written until the
// owner confirms.
//   POST /api/capture          { text, context? }            -> { captureId, proposals: [{ id, app, tool, input }], note }
//   POST /api/capture/confirm  { captureId, approve: [id…] } -> { results: [{ id, ok, summary }] }
// Claude is asked once, with the tools that change data only; the proposals are kept here (in memory, a few minutes) and
// are not run. The confirm call runs just the proposals the owner approved, with the inputs stored here, so the browser
// cannot change what runs. Access is the same as the AI shell: the owner's shared session, CORS for <app>.<root domain>,
// and the header `X-Requested-With: ai-shell`.
import { randomUUID } from 'node:crypto';

import type Anthropic from '@anthropic-ai/sdk';
import express, { type Request, type Response, Router } from 'express';
import { z } from 'zod';

import { allowedOrigin, summaryOf, textOf, todayInSeoul } from './chat.js';
import { BudgetExceededError, type ClaudeCaller } from './claude.js';
import { type HubTool, ToolCallError, type ToolHub } from './hub.js';
import { claudeTools } from './loop.js';
import type { SessionCheck } from './session.js';

export type CaptureDeps = {
  session: SessionCheck;
  /** Undefined while no Claude key is set: the route answers 503. */
  caller: ClaudeCaller | undefined;
  hub: ToolHub;
  owner: string;
  model: string;
  rootDomain: string | undefined;
  /** How long proposals wait for the owner (default 10 minutes). */
  ttlMs?: number;
  newId?: () => string;
  now?: () => Date;
};

const MAX_PROPOSALS = 10;

const CaptureSchema = z.object({
  text: z.string().trim().min(1).max(2000),
  context: z.object({ app: z.string().regex(/^[a-z0-9-]{1,64}$/) }).optional(),
});
const ConfirmSchema = z.object({ captureId: z.uuid(), approve: z.array(z.string().min(1).max(200)).max(MAX_PROPOSALS) });

export type Proposal = { id: string; app: string; tool: string; input: unknown };
type Stored = { owner: string; proposals: Map<string, { name: string; proposal: Proposal }>; timer: NodeJS.Timeout };

export function capturePrompt(now: Date): string {
  const today = todayInSeoul(now);
  return [
    "You record the owner's notes into their personal apps. The owner types one short sentence in any language, for example a workout, a meal, an expense, a study session or a journal line.",
    `Today is ${today.date} (${today.weekday}) in the owner's time zone, Asia/Seoul. Use it for "today", "yesterday" and other relative dates.`,
    `Call the tool of the app that fits, once for each separate record (at most ${MAX_PROPOSALS}). The owner confirms every call before it runs, so call the tools directly and do not ask for permission.`,
    'Fill only what the sentence says; do not invent values. If no tool fits or a required value is missing, call nothing and say in one short sentence, in the owner\'s language, what is missing.',
  ].join('\n');
}

export function createCaptureRouter(deps: CaptureDeps): Router {
  const router = Router();
  const stored = new Map<string, Stored>();
  const ttlMs = deps.ttlMs ?? 10 * 60_000;
  const newId = deps.newId ?? randomUUID;

  router.use('/capture', (req, res, next) => {
    const origin = req.headers.origin;
    const allowed = allowedOrigin(origin, deps.rootDomain);
    if (origin && !allowed) return void res.status(403).json({ error: 'This origin may not use the AI service' });
    if (allowed) {
      res.set({ 'Access-Control-Allow-Origin': allowed, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' });
      if (req.method === 'OPTIONS') {
        res.set({ 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type, x-requested-with', 'Access-Control-Max-Age': '600' });
        return void res.status(204).end();
      }
    }
    if (req.method !== 'POST') return void res.status(405).set('Allow', 'POST, OPTIONS').json({ error: 'Use POST' });
    if (req.get('x-requested-with') !== 'ai-shell') return void res.status(403).json({ error: 'Missing X-Requested-With header' });
    next();
  });
  router.use('/capture', express.json({ limit: '16kb' }));

  async function owner(req: Request, res: Response): Promise<string | null> {
    const result = await deps.session(req.headers.cookie);
    if (result.status === 'ok' && result.user.id === deps.owner) return result.user.id;
    if (result.status === 'unavailable') res.status(503).json({ error: 'The sign-in service does not answer' });
    else if (result.status === 'none') res.status(401).json({ error: 'Sign in first' });
    else res.status(403).json({ error: 'This account may not use quick capture' });
    return null;
  }

  router.post('/capture', async (req, res) => {
    const user = await owner(req, res);
    if (!user) return;
    const body = CaptureSchema.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'Invalid request' });
    if (!deps.caller) return void res.status(503).json({ error: 'The AI service has no Claude key yet' });
    const writeTools = deps.hub.list().filter((t) => !t.annotations.readOnlyHint);
    if (writeTools.length === 0) return void res.status(503).json({ error: 'No app with tools that record data answers now' });
    const byName = new Map(claudeTools(writeTools, body.data.context?.app).map((t) => [t.name, t]));
    const hubTools = new Map(writeTools.map((t) => [t.name, t] as const));
    try {
      const message = await deps.caller.create(
        {
          model: deps.model,
          max_tokens: 2048,
          system: capturePrompt((deps.now ?? (() => new Date()))()),
          messages: [{ role: 'user', content: body.data.text }],
          tools: [...byName.values()],
        },
        { app: body.data.context?.app ?? null, page: 'capture' },
      );
      const captureId = newId();
      const proposals = new Map<string, { name: string; proposal: Proposal }>();
      for (const block of message.content) {
        if (block.type !== 'tool_use' || proposals.size >= MAX_PROPOSALS) continue;
        const tool: HubTool | undefined = hubTools.get(block.name);
        if (!tool) continue;
        proposals.set(block.id, { name: block.name, proposal: { id: block.id, app: tool.app, tool: tool.tool, input: block.input } });
      }
      if (proposals.size > 0) {
        const timer = setTimeout(() => stored.delete(captureId), ttlMs);
        timer.unref();
        stored.set(captureId, { owner: user, proposals, timer });
      }
      res.json({ captureId, proposals: [...proposals.values()].map((p) => p.proposal), note: textOf(message) });
    } catch (err) {
      if (err instanceof BudgetExceededError) return void res.status(429).json({ error: 'The monthly AI limit is reached. It resets at the start of next month.' });
      console.error(`capture: request failed (${err instanceof Error ? err.name : 'unknown'})`);
      res.status(502).json({ error: 'The assistant could not answer. Try again.' });
    }
  });

  router.post('/capture/confirm', async (req, res) => {
    const user = await owner(req, res);
    if (!user) return;
    const body = ConfirmSchema.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: 'Invalid request' });
    const entry = stored.get(body.data.captureId);
    if (!entry || entry.owner !== user) return void res.status(404).json({ error: 'These proposals expired or were already answered' });
    // One answer per capture: a repeated confirm cannot record the same note twice.
    clearTimeout(entry.timer);
    stored.delete(body.data.captureId);
    const results: { id: string; ok: boolean; summary: string }[] = [];
    for (const id of new Set(body.data.approve)) {
      const item = entry.proposals.get(id);
      if (!item) {
        results.push({ id, ok: false, summary: 'Unknown proposal' });
        continue;
      }
      try {
        const result = await deps.hub.call(item.name, item.proposal.input, { client: 'capture' });
        results.push({ id, ok: true, summary: summaryOf({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(result) } as Anthropic.ToolResultBlockParam) });
      } catch (err) {
        results.push({ id, ok: false, summary: err instanceof ToolCallError ? err.message : 'The tool call failed.' });
      }
    }
    res.json({ results });
  });

  return router;
}
