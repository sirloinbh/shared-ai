// A fake api.github.com for the jobs that read pull requests: no network in tests.
type Repo = { name: string; private?: boolean; fork?: boolean };
type File = { filename: string; patch?: string };

export const pullItem = (repo: string, number: number, title: string, type = 'User') => ({ number, title, body: 'Why it was done.', repository_url: `https://api.github.com/repos/me/${repo}`, user: { type } });

export function fakeGitHub(data: { repos: Repo[]; items: ReturnType<typeof pullItem>[]; files?: File[] }) {
  const urls: URL[] = [];
  const headers: Record<string, string>[] = [];
  const answer = (url: URL): unknown => {
    if (/^\/users\/[^/]+\/repos$/.test(url.pathname)) return data.repos.map((r) => ({ private: false, fork: false, ...r }));
    if (url.pathname === '/search/issues') return { items: data.items };
    if (/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/files$/.test(url.pathname)) return (data.files ?? []).map((f) => ({ status: 'modified', additions: 1, deletions: 0, ...f }));
    throw new Error(`unexpected request: ${url}`);
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    urls.push(url);
    headers.push(init?.headers as Record<string, string>);
    return Response.json(answer(url));
  }) as typeof globalThis.fetch;
  return { fetch, urls, headers };
}
