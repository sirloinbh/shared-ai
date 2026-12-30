import assert from 'node:assert/strict';
import test from 'node:test';

import { GitHubReader, MAX_PULL_CHARS, type MergedPull, pullSource, READ_PULL_TOOL } from '../src/github.js';
import { ToolCallError } from '../src/hub.js';
import { fakeGitHub, pullItem } from './fake-github.js';

const CONTEXT = { client: 'insights' };

test('only pull requests of public, unforked repos of the owner are listed, without bots and other types', async () => {
  const github = fakeGitHub({
    repos: [{ name: 'home' }, { name: 'secret', private: true }, { name: 'copy', fork: true }],
    items: [pullItem('home', 1, 'feat: add a screen (#9)'), pullItem('secret', 2, 'feat: hidden'), pullItem('copy', 3, 'feat: from a fork'), pullItem('gone', 4, 'feat: unknown repo'), pullItem('home', 5, 'feat: by a bot', 'Bot'), pullItem('home', 6, 'docs: about a feat')],
  });
  const pulls = await new GitHubReader({ user: 'me', fetch: github.fetch }).mergedPulls('2026-12-28', '2026-12-29', ['feat']);
  assert.deepEqual(pulls.map((p) => p.number), [1, 1]); // one search per day, the fake answers the same twice
  const searches = github.urls.filter((u) => u.pathname === '/search/issues').map((u) => u.searchParams.get('q')!);
  assert.equal(searches.length, 2);
  for (const q of searches) assert.match(q, /^feat in:title user:me is:pr is:merged is:public merged:/);
  assert.match(searches[0]!, /merged:2026-12-28T00:00:00\+09:00\.\.2026-12-28T23:59:59\+09:00$/);
  assert.ok(github.headers.every((h) => !('authorization' in h)), 'no request carries a token');
});

test('the longest range stays within 10 searches', async () => {
  const github = fakeGitHub({ repos: [{ name: 'home' }], items: [] });
  const reader = new GitHubReader({ user: 'me', fetch: github.fetch });
  await reader.mergedPulls('2026-12-21', '2026-12-27', ['feat']);
  await new Promise((r) => setImmediate(r));
  assert.equal(github.urls.filter((u) => u.pathname === '/search/issues').length, 7);
});

test('a pull request is read with its patches, without generated files, and is cut', async () => {
  const files = [{ filename: 'src/a.ts', patch: '+const a = 1;' }, { filename: 'package-lock.json', patch: '+lock' }, { filename: '.claude/skills/x.md', patch: '+copied' }, ...Array.from({ length: 10 }, (_, i) => ({ filename: `src/big${i}.ts`, patch: 'x'.repeat(9_000) }))];
  const github = fakeGitHub({ repos: [{ name: 'home' }], items: [], files });
  const text = await new GitHubReader({ user: 'me', fetch: github.fetch }).readPull({ repo: 'home', number: 1, title: 'feat: a', body: 'Why.' });
  assert.match(text, /^home#1 feat: a\n\nWhy\.\n\n--- src\/a\.ts \(modified, \+1 -0\)\n\+const a = 1;/);
  assert.doesNotMatch(text, /package-lock|copied/);
  assert.ok(text.length <= MAX_PULL_CHARS + 10);
});

test('the tool reads only pull requests of the list, and only so many', async () => {
  const github = fakeGitHub({ repos: [], items: [], files: [] });
  const pulls: MergedPull[] = [];
  const source = pullSource(new GitHubReader({ user: 'me', fetch: github.fetch }), pulls, 1);
  assert.deepEqual(source.list().map((t) => [t.name, t.annotations.readOnlyHint]), [[READ_PULL_TOOL, true]]);
  assert.equal(source.get('other__tool'), undefined);
  pulls.push({ repo: 'home', number: 1, title: 'feat: a', body: '' });
  await assert.rejects(async () => source.call(READ_PULL_TOOL, { repo: 'secret', number: 1 }, CONTEXT), /not in the list/);
  await assert.rejects(async () => source.call(READ_PULL_TOOL, null, CONTEXT), /not in the list/);
  assert.equal(github.urls.length, 0);
  assert.match(String(await source.call(READ_PULL_TOOL, { repo: 'home', number: 1 }, CONTEXT)), /home#1/);
  await assert.rejects(async () => source.call(READ_PULL_TOOL, { repo: 'home', number: 1 }, CONTEXT), /Only 1 pull requests/);
});

test('a refusal, an error and no answer from GitHub become tool errors', async () => {
  for (const [answer, status] of [[() => new Response('', { status: 403 }), 429], [() => new Response('', { status: 500 }), 500], [() => { throw new Error('down'); }, 503]] as const) {
    const reader = new GitHubReader({ user: 'me', fetch: async () => answer() });
    await assert.rejects(reader.mergedPulls('2026-12-29', '2026-12-29', ['feat']), (err) => err instanceof ToolCallError && err.status === status);
  }
});
