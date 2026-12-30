// The jobs with a fixed plan, their own cap and a switch (project-standards ADR-0038), and the two that read GitHub (#166, #167).
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import type Anthropic from '@anthropic-ai/sdk';

import { ClaudeCaller } from '../src/claude.js';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db.js';
import { GitHubReader } from '../src/github.js';
import { ToolHub } from '../src/hub.js';
import { INSIGHT_JOBS, jobRange, jobsOn, runInsight } from '../src/insights.js';
import { createSigner } from '../src/signing.js';
import { startFakeApp } from './fake-app.js';
import { fakeGitHub, pullItem } from './fake-github.js';

const INTERVIEW = INSIGHT_JOBS.find((j) => j.id === 'home-interview-daily')!;
const CASE_STUDY = INSIGHT_JOBS.find((j) => j.id === 'dev-career-portfolio-case-study-weekly')!;
/** 08:00 in Seoul. */
const at = (date: string) => new Date(`${date}T08:00:00+09:00`);
const TUESDAY = at('2026-12-29');
const OPUS_DOLLAR = 250_000; // input tokens of Opus 5.6 that cost $1

function setup(options: { spent?: Record<string, number>; items?: ReturnType<typeof pullItem>[]; answers?: Anthropic.ContentBlock[][] } = {}) {
  const { spent = {}, items = [pullItem('home', 1, 'feat: add a screen')] } = options;
  const stored: unknown[][] = [];
  const usagePages: unknown[] = [];
  const digests = new Map<unknown, unknown>();
  const db: Db = {
    query: async <R>(sql: string, values: unknown[] = []) => {
      if (/from ai_usage where created_at/.test(sql)) {
        const page = values[1] as string | null | undefined;
        const usd = page ? (spent[page] ?? 0) : Object.values(spent).reduce((a, b) => a + b, 0);
        return { rows: [{ model: 'claude-opus-5-6', long_prompt: false, input: String(usd * OPUS_DOLLAR), output: '0', cache_read: '0', cache_write: '0', web_searches: '0' }] as R[] };
      }
      if (/insert into ai_usage/.test(sql)) return usagePages.push(values[2]), { rows: [] as R[] };
      if (/select 1 from insight_inputs/.test(sql)) return { rows: (digests.get(values[0]) === values[1] ? [{}] : []) as R[] };
      if (/insert into insight_inputs/.test(sql)) return digests.set(values[0], values[1]), { rows: [] as R[] };
      if (/select 1 from insights/.test(sql)) return { rows: stored.filter((r) => r[0] === values[0] && r[1] === values[1]) as R[] };
      if (/insert into insights/.test(sql)) return stored.push(values), { rows: [] as R[] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const read = { type: 'tool_use', id: 't1', name: 'github__read_pull_request', input: { repo: 'home', number: 1 }, caller: { type: 'direct' } } as Anthropic.ContentBlock;
  const queue = options.answers ?? [[read], [{ type: 'text', text: 'Q1.', citations: null } as Anthropic.ContentBlock]];
  const credit = { budgetUsd: 100, cycleDay: 20 };
  const caller = new ClaudeCaller({
    client: {
      messages: {
        create: async (params) => {
          requests.push(structuredClone(params));
          const content = queue.shift()!;
          return { id: 'm', type: 'message', role: 'assistant', model: params.model, content, stop_reason: content[0]!.type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as Anthropic.Message;
        },
      },
    },
    db,
    monthlyTokenLimit: 1000,
    credit,
    now: () => TUESDAY,
    log: () => {},
  });
  const signer = createSigner(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const github = fakeGitHub({ repos: [{ name: 'home' }], items, files: [{ filename: 'src/a.ts', patch: '+a' }] });
  const deps = { db, caller, hub: new ToolHub({ apps: [], signer, owner: 'user-1', log: () => {} }), model: 'claude-opus-5-5', credit, log: () => {}, github: new GitHubReader({ user: 'me', fetch: github.fetch }) };
  return { deps, requests, stored, usagePages, github };
}

test('a working-day job skips the weekend, and Monday covers Friday to Sunday', () => {
  assert.deepEqual(jobRange(INTERVIEW, TUESDAY), { start: '2026-12-28', end: '2026-12-28' });
  assert.deepEqual(jobRange(INTERVIEW, at('2026-12-28')), { start: '2026-12-25', end: '2026-12-27' });
  assert.deepEqual(jobRange(INTERVIEW, at('2027-01-01')), { start: '2026-12-31', end: '2026-12-31' });
  assert.equal(jobRange(INTERVIEW, at('2026-12-26')), undefined);
  assert.equal(jobRange(INTERVIEW, at('2026-12-27')), undefined);
  assert.equal(jobRange(INTERVIEW, new Date('2026-12-29T06:59:00+09:00')), undefined);
});

test('the interview job reads a listed pull request and stores one insight per day, with its fixed model at any pace', async () => {
  // Nothing spent on the 9th day of the cycle is behind the pace: a paced job would move up to Fable.
  const s = setup();
  assert.equal(await runInsight(s.deps, INTERVIEW, TUESDAY), 'created');
  assert.deepEqual(s.requests.map((r) => [r.model, r.output_config?.effort]), [['claude-opus-5-6', 'medium'], ['claude-opus-5-6', 'medium']]);
  assert.match(JSON.stringify(s.requests[0]!.messages), /home#1 feat: add a screen/);
  assert.match(JSON.stringify(s.requests[1]!.messages), /src\/a\.ts/);
  assert.deepEqual(s.stored[0]!.slice(0, 5), ['home-interview-daily', '2026-12-28', '2026-12-28', 'home', 'day']);
  assert.deepEqual(s.usagePages, ['insight:home-interview-daily', 'insight:home-interview-daily']);
  assert.equal(await runInsight(s.deps, INTERVIEW, TUESDAY), 'exists');
  assert.equal(s.requests.length, 2);
});

test('the case study reads the features of the past week, once', async () => {
  const s = setup();
  const sunday = new Date('2026-12-27T20:30:00+09:00');
  assert.equal(await runInsight(s.deps, CASE_STUDY, sunday), 'created');
  assert.equal(s.requests[0]!.model, 'claude-fable-5-2');
  const searches = s.github.urls.filter((u) => u.pathname === '/search/issues').map((u) => u.searchParams.get('q')!);
  assert.equal(searches.length, 7);
  assert.match(searches[0]!, /merged:2026-12-21/);
  assert.match(searches[6]!, /merged:2026-12-27/);
  assert.equal(await runInsight(s.deps, CASE_STUDY, sunday), 'exists');
});

test('no merged pull request, the own cap and the spent target each stop the job before Claude', async () => {
  const page = 'insight:home-interview-daily';
  for (const [options, result] of [[{ items: [] }, 'nothing-new'], [{ spent: { [page]: 13 } }, 'capped'], [{ spent: { other: 90 } }, 'paused']] as const) {
    const s = setup({ ...options, ...('items' in options ? { items: [] } : {}) } as Parameters<typeof setup>[0]);
    assert.equal(await runInsight(s.deps, INTERVIEW, TUESDAY), result);
    assert.equal(s.requests.length, 0);
    assert.equal(s.stored.length, 0);
  }
  // The spend of the other jobs does not count against this cap.
  assert.equal(await runInsight(setup({ spent: { other: 30, [page]: 12 } }).deps, INTERVIEW, TUESDAY), 'created');
});

test('AI_JOBS_OFF turns single jobs off and reports an unknown id', () => {
  const env = { DATABASE_URL: 'x', AI_TOOLS_SIGNING_KEY: 'x', AI_MONTHLY_TOKEN_LIMIT: '1' };
  assert.deepEqual(loadConfig(env).jobsOff, []);
  const off = loadConfig({ ...env, AI_JOBS_OFF: ' home-interview-daily, typo , news-digest-brief' }).jobsOff;
  const lines: string[] = [];
  const on = jobsOn(off, (line) => lines.push(line));
  assert.equal(on.length, INSIGHT_JOBS.length - 1);
  assert.ok(!on.includes(INTERVIEW));
  assert.deepEqual(lines, ['AI_JOBS_OFF: there is no job typo']);
  assert.equal(jobsOn([]).length, INSIGHT_JOBS.length);
});

test('every job with a fixed plan has a cap', () => {
  const fixed = INSIGHT_JOBS.filter((j) => j.fixed);
  assert.deepEqual(fixed.map((j) => [j.id, j.fixed!.capUsd]), [['study-log-coding-daily', 5], ['home-interview-daily', 13], ['dev-career-portfolio-case-study-weekly', 17]]);
});

const CODING = INSIGHT_JOBS.find((j) => j.id === 'study-log-coding-daily')!;
const CODING_TOOL = { name: 'problem_of_the_day', description: 'The problem of the day.', inputSchema: { type: 'object', properties: { date: { type: 'string' } } }, scope: 'study-log:read', annotations: { readOnlyHint: true, destructiveHint: false } };
const OTHER_TOOL = { ...CODING_TOOL, name: 'list_study_logs' };

/** The setup above with a study-log that serves these tools. */
async function withStudyLog(tools: unknown[], answers: number, run: (s: ReturnType<typeof setup>, app: Awaited<ReturnType<typeof startFakeApp>>) => Promise<void>) {
  const signer = createSigner(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const app = await startFakeApp('study-log', createPublicKey(signer.publicKeyPem()), tools);
  const s = setup({ answers: Array.from({ length: answers }, () => [{ type: 'text', text: 'Hint 1.', citations: null } as Anthropic.ContentBlock]) });
  s.deps.hub = new ToolHub({ apps: [{ name: 'study-log', url: app.url }], signer, owner: 'user-1', log: () => {} });
  await s.deps.hub.refresh();
  try {
    await run(s, app);
  } finally {
    await app.close();
  }
}

test('the coding coach gets the problem of today in its prompt and asks Claude once, without other tools (#168)', async () => {
  await withStudyLog([OTHER_TOOL, CODING_TOOL], 2, async (s, app) => {
    app.state.result = { problem: { title: 'Two Sum' }, latestAttempt: null };
    assert.equal(await runInsight(s.deps, CODING, TUESDAY), 'created');
    assert.deepEqual(app.state.calls.map((c) => [c.tool, c.input]), [['problem_of_the_day', { date: '2026-12-29' }]]);
    assert.equal(s.requests.length, 1);
    const [request] = s.requests;
    assert.equal(request!.model, 'claude-opus-5-6');
    assert.deepEqual(request!.tools?.map((t) => 'name' in t && t.name), ['study_log__problem_of_the_day']);
    assert.deepEqual(request!.tool_choice, { type: 'none' });
    assert.match(JSON.stringify(request!.messages), /Two Sum/);
    assert.match(JSON.stringify(request!.system), /dated 2026-12-28 or later/);
    // The next day with the same answer costs nothing; another problem does.
    assert.equal(await runInsight(s.deps, CODING, at('2026-12-30')), 'nothing-new');
    app.state.result = { problem: { title: 'Three Sum' }, latestAttempt: null };
    assert.equal(await runInsight(s.deps, CODING, at('2026-12-30')), 'created');
    assert.equal(s.requests.length, 2);
  });
});

test('the coding coach does not run while study-log has no such tool (#168)', async () => {
  await withStudyLog([OTHER_TOOL], 1, async (s) => {
    assert.equal(await runInsight(s.deps, CODING, TUESDAY), 'no-tools');
    assert.equal(s.requests.length, 0);
  });
});
