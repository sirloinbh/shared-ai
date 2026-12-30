// Merged pull requests of the owner's public GitHub repos, for the jobs that write from the owner's own code (#166, #167).
// Read-only and without a token: GitHub answers an anonymous request with public data only, so a private repo cannot get
// in. Every repo is also checked against the owner's public, unforked repos before it is read. GitHub allows an anonymous
// address 60 requests an hour (searches: 10 a minute), so one job reads a limited number of pull requests.
import { type CallContext, type HubTool, ToolCallError } from './hub.js';
import type { ToolSource } from './loop.js';

export type MergedPull = { repo: string; number: number; title: string; body: string };

const API = 'https://api.github.com';
const TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;
/** The list of pull requests goes into the prompt, so it has a limit; the days of the range share it equally. */
const MAX_LISTED = 350;
const DAY_MS = 86_400_000;
/** Kinds of changes that show the owner's work. GitHub finds the word, the title check keeps only the commit type. */
export type PullType = 'feat' | 'fix';
/** Characters of one pull request as Claude reads it: its description, then its changes. Below MAX_RESULT_CHARS of the tool loop. */
export const MAX_PULL_CHARS = 30_000;
const MAX_BODY_CHARS = 5_000;
const MAX_PATCH_CHARS = 6_000;
/** Generated or copied files that say nothing about the owner's work. */
const NOISE = /(^|\/)(package-lock\.json|dist|\.standards|\.claude|\.agents)(\/|$)|\.(snap|svg|lock|min\.js)$/;

type SearchItem = { number: number; title: string; body: string | null; repository_url: string; user: { type?: string } | null };
type RepoItem = { name: string; private: boolean; fork: boolean };
type FileItem = { filename: string; status: string; additions: number; deletions: number; patch?: string };

export type GitHubOptions = { user: string; fetch?: typeof fetch };

export class GitHubReader {
  private readonly fetch: typeof fetch;
  private readonly user: string;

  constructor(options: GitHubOptions) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.user = options.user;
  }

  private async get<T>(path: string): Promise<T> {
    let response: Response;
    try {
      response = await this.fetch(`${API}${path}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'pull-request-reader' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new ToolCallError(503, 'GitHub did not answer');
    }
    if (response.status === 403 || response.status === 429) throw new ToolCallError(429, 'GitHub allows no more requests for now');
    if (!response.ok) throw new ToolCallError(response.status, `GitHub answered HTTP ${response.status}`);
    return (await response.json()) as T;
  }

  /** The names of the owner's public repos that are not forks. */
  private async publicRepos(): Promise<Set<string>> {
    const repos = await this.get<RepoItem[]>(`/users/${this.user}/repos?type=owner&per_page=${PAGE_SIZE}`);
    return new Set(repos.filter((r) => !r.private && !r.fork).map((r) => r.name));
  }

  /**
   * The pull requests of these types merged from `from` to `to` (Seoul dates), without bots. One search per day and type,
   * because a search gives at most 100 results a page and GitHub allows 10 searches a minute. A busy day is not complete.
   */
  async mergedPulls(from: string, to: string, types: readonly PullType[]): Promise<MergedPull[]> {
    const repos = await this.publicRepos();
    const days: string[] = [];
    for (let t = Date.parse(from); t <= Date.parse(to); t += DAY_MS) days.push(new Date(t).toISOString().slice(0, 10));
    const perSearch = Math.min(PAGE_SIZE, Math.floor(MAX_LISTED / (days.length * types.length)));
    const pulls: MergedPull[] = [];
    for (const day of days) {
      for (const type of types) {
        const query = encodeURIComponent(`${type} in:title user:${this.user} is:pr is:merged is:public merged:${day}T00:00:00+09:00..${day}T23:59:59+09:00`);
        const { items } = await this.get<{ items: SearchItem[] }>(`/search/issues?q=${query}&sort=created&order=desc&per_page=${perSearch}`);
        for (const item of items) {
          const repo = item.repository_url.slice(item.repository_url.lastIndexOf('/') + 1);
          if (!repos.has(repo) || item.user?.type === 'Bot' || !new RegExp(`^${type}[(:!]`).test(item.title)) continue;
          pulls.push({ repo, number: item.number, title: item.title, body: item.body ?? '' });
        }
      }
    }
    return pulls;
  }

  /** One pull request as text: the description and the changed files, cut to MAX_PULL_CHARS. */
  async readPull(pull: MergedPull): Promise<string> {
    const files = await this.get<FileItem[]>(`/repos/${this.user}/${pull.repo}/pulls/${pull.number}/files?per_page=${PAGE_SIZE}`);
    const parts = [`${pull.repo}#${pull.number} ${pull.title}`, cut(pull.body, MAX_BODY_CHARS)];
    for (const f of files.filter((x) => !NOISE.test(x.filename))) {
      parts.push(`--- ${f.filename} (${f.status}, +${f.additions} -${f.deletions})\n${cut(f.patch ?? '(no text change shown)', MAX_PATCH_CHARS)}`);
    }
    return cut(parts.join('\n\n'), MAX_PULL_CHARS);
  }
}

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}\n(cut)`);

export const READ_PULL_TOOL = 'github__read_pull_request';

/** One tool for Claude: read a pull request of the given list, and nothing else. At most `maxReads` in one run. The list may be filled later. */
export function pullSource(reader: GitHubReader, pulls: readonly MergedPull[], maxReads: number): ToolSource {
  const tool: HubTool = {
    app: 'github',
    tool: 'read_pull_request',
    name: READ_PULL_TOOL,
    description: `Read one pull request of the list: its description and its code changes. At most ${maxReads} calls.`,
    inputSchema: { type: 'object', properties: { repo: { type: 'string' }, number: { type: 'integer' } }, required: ['repo', 'number'], additionalProperties: false },
    scope: 'github:read',
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  let reads = 0;
  return {
    list: () => [tool],
    get: (name: string) => (name === tool.name ? tool : undefined),
    call: async (_name: string, input: unknown, _context: CallContext) => {
      const { repo, number } = (input ?? {}) as { repo?: unknown; number?: unknown };
      const pull = pulls.find((p) => p.repo === repo && p.number === number);
      if (!pull) throw new ToolCallError(404, 'This pull request is not in the list');
      if (reads >= maxReads) throw new ToolCallError(429, `Only ${maxReads} pull requests can be read. Write from what you have.`);
      reads += 1;
      return reader.readPull(pull);
    },
  };
}
