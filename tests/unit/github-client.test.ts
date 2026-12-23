// @vitest-environment node
/** #356: the GitHub client with an injected transport. Synthetic; nothing reaches GitHub. */
import { describe, expect, it, vi } from 'vitest';
import { GITHUB_API, GitHubClient } from '../../src/integrations/github/GitHubClient';
import { GitHubTokenStore } from '../../src/integrations/github/GitHubTokenStore';
import { memoryArea, token } from '../fixtures/qa/issueHarness';

const SECRET = token('owner');
const issue = (n: number, over = {}) => ({ number: n, title: 't', body: 'b', state: 'open', user: { id: 7, login: 'synthetic-owner' }, created_at: '2026-01-01T00:00:00Z', labels: [], html_url: `https://github.com/example-org/site/issues/${n}`, repository_url: `${GITHUB_API}/repos/example-org/site`, ...over });
const client = (answer: (url: string, init: RequestInit) => Response | Promise<Response>, origin = GITHUB_API) => {
  const fetch = vi.fn(async (url: string, init: RequestInit) => answer(url, init));
  return { fetch, gh: new GitHubClient({ secret: SECRET, origin }, { fetch }) };
};
const json = (body: unknown, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers });

describe('GitHub client', () => {
  it('sends the token only to the API, and follows no redirect', async () => {
    const ok = client(() => json({ id: 7, login: 'synthetic-owner' }));
    await ok.gh.account();
    const [url, init] = ok.fetch.mock.calls[0]!;
    expect(url).toBe('https://api.github.com/user');
    expect(init).toMatchObject({ redirect: 'manual', credentials: 'omit', headers: { authorization: `Bearer ${SECRET}` } });

    const other = client(() => json({}), 'https://api.example.test');
    await expect(other.gh.account()).rejects.toMatchObject({ kind: 'rejected' });
    expect(other.fetch).not.toHaveBeenCalled();

    const moved = client(() => new Response(null, { status: 301, headers: { location: 'https://evil.example.test/' } }));
    await expect(moved.gh.repository('example-org/site')).rejects.toMatchObject({ kind: 'moved' });
    expect(moved.fetch).toHaveBeenCalledTimes(1);
  });

  it('sends a post with a body that the browser cannot repeat by itself', async () => {
    const { gh, fetch } = client(() => new Response(JSON.stringify(issue(1)), { status: 201 }));
    await gh.createIssue('example-org/site', { title: 't', body: 'b', labels: [] });
    const init = fetch.mock.calls[0]![1] as RequestInit & { duplex?: string };
    expect(init.duplex).toBe('half');
    expect(init.body).toBeInstanceOf(ReadableStream);
    expect(await new Response(init.body).json()).toEqual({ title: 't', body: 'b', labels: [] });
  });

  it('does not follow a next page to another address', async () => {
    const { gh, fetch } = client(() => json([issue(1)], { link: '<https://evil.example.test/repos>; rel="next"' }));
    await expect(gh.newestIssues('example-org/site', () => false)).rejects.toMatchObject({ kind: 'rejected' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reads pages by the link header and says when there is more', async () => {
    const { gh, fetch } = client((url) => json([issue(1)], { link: `<${url}&x>; rel="next"` }));
    expect(await gh.newestIssues('example-org/site', () => false)).toMatchObject({ complete: false });
    expect(fetch).toHaveBeenCalledTimes(10);
    expect(await gh.newestIssues('example-org/site', () => true)).toMatchObject({ complete: true, items: [{ number: 1 }] });
    expect(fetch).toHaveBeenCalledTimes(11);
  });

  it('refuses an issue of another repository and answers it cannot read', async () => {
    for (const bad of [issue(1, { repository_url: `${GITHUB_API}/repos/evil-org/site` }), issue(1, { number: '1' }), [], null]) await expect(client(() => json(bad)).gh.issue('example-org/site', 1)).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(client(() => json({ id: 1, full_name: 'example-org/site', visibility: 'private', private: false })).gh.repository('example-org/site')).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it.each([
    [500, true],
    [502, true],
    [408, true],
    [200, true],
    [403, false],
    [422, false],
  ])('knows whether a post answered with %i may have arrived', async (status, mayHavePosted) => {
    const { gh, fetch } = client(() => new Response('{}', { status }));
    await expect(gh.createIssue('example-org/site', { title: 't', body: 'b', labels: [] })).rejects.toMatchObject({ mayHavePosted });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('GitHub token', () => {
  it('takes fine-grained tokens only, bound to the API', async () => {
    const area = memoryArea();
    const store = new GitHubTokenStore(area, GITHUB_API);
    for (const bad of ['ghp_SYNTHETIC0000000', 'github_pat_ SYNTHETIC', 'x']) await expect(store.set(bad)).rejects.toMatchObject({ code: 'INVALID_ACTION' });
    await store.set(` ${SECRET} `);
    expect(await store.get()).toEqual({ secret: SECRET, origin: GITHUB_API });
    expect(await new GitHubTokenStore(area, 'https://api.example.test').get()).toBeUndefined();
    await store.set('');
    expect(await store.get()).toBeUndefined();
  });
});
