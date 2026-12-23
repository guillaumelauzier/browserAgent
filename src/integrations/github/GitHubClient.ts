/**
 * The few GitHub REST calls that issue publishing needs (#356). It reads, and
 * it creates an issue or a comment; it cannot edit, close or delete.
 *
 * Every request goes to one API origin with the owner's token, follows no
 * redirect and is sent once. Answers are untrusted: only checked fields are
 * passed on, and error texts are ours, never GitHub's.
 *
 * Endpoints and headers: github/rest-api-description and docs.github.com/rest.
 */
import { credentialFor, isRedirect, type BoundCredential } from '../../security/credentials';
import { parseRetryAfter } from '../googleRequestScheduler';

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_API_VERSION = '2026-03-10';

const PAGE = 100;
/** Pages read before a list counts as too long to be read completely. */
const MAX_PAGES = 10;
const DAY_MS = 86_400_000;

export type GitHubErrorKind = 'auth' | 'forbidden' | 'not-found' | 'gone' | 'moved' | 'rejected' | 'rate-limited' | 'unavailable';

export class GitHubError extends Error {
  constructor(
    readonly kind: GitHubErrorKind,
    message: string,
    /** Only for a write: whether GitHub may have carried it out. */
    readonly mayHavePosted = false,
  ) {
    super(message);
    this.name = 'GitHubError';
  }
}

export const VISIBILITIES = ['public', 'private', 'internal'] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export interface Repository {
  id: number;
  /** As GitHub spells it, `owner/name`. */
  fullName: string;
  visibility: Visibility;
  hasIssues: boolean;
  archived: boolean;
}
export interface Account {
  id: number;
  login: string;
}
export interface Issue {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  author: string;
  authorId: number;
  createdAt: string;
  labels: string[];
  url: string;
  isPullRequest: boolean;
}
export interface Comment {
  id: number;
  body: string;
  authorId: number;
  url: string;
}
export interface Listing<T> {
  items: T[];
  /** False when there is more than was read. */
  complete: boolean;
}

export interface GitHubClientOptions {
  /** Local test server only. */
  base?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  timeoutMs?: number;
  /** Where the end of a rate limit is remembered. */
  pause?: { pausedUntil(): Promise<number>; pauseUntil(until: number): Promise<void> };
}

export const issueUrl = (fullName: string, number: number): string => `https://github.com/${fullName}/issues/${number}`;
const clock = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** Answers to a write that say it was not carried out. */
const NOT_POSTED = new Set([400, 401, 403, 404, 410, 411, 413, 415, 422, 429]);

/**
 * Chromium sends a POST with a plain body a second time by itself when a
 * reused connection breaks before the answer, which would make two issues. It
 * cannot repeat a streamed body. That needs HTTP/2; over HTTP/1.1 the request
 * fails before anything is sent, so only the local test server gets plain text.
 */
function postBody(url: string, body: unknown): RequestInit & { duplex?: 'half' } {
  const text = JSON.stringify(body);
  return url.startsWith('https:') ? { body: new Blob([text]).stream(), duplex: 'half' } : { body: text };
}

type Json = Record<string, unknown>;
class Malformed extends Error {}
const obj = (v: unknown): Json => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Malformed();
  return v as Json;
};
const list = (v: unknown): unknown[] => {
  if (!Array.isArray(v)) throw new Malformed();
  return v;
};
const str = (v: unknown): string => {
  if (typeof v !== 'string') throw new Malformed();
  return v;
};
const id = (v: unknown): number => {
  if (!Number.isSafeInteger(v) || (v as number) <= 0) throw new Malformed();
  return v as number;
};
const isIn = (repositoryUrl: unknown, fullName: string) => typeof repositoryUrl === 'string' && repositoryUrl.toLowerCase().endsWith(`/repos/${fullName}`.toLowerCase());

function toIssue(v: unknown, fullName: string): Issue {
  const o = obj(v);
  if (!isIn(o.repository_url, fullName)) throw new Malformed();
  // `user` is null for a deleted account.
  const user = o.user ? obj(o.user) : undefined;
  return {
    number: id(o.number),
    title: str(o.title),
    body: typeof o.body === 'string' ? o.body : '',
    state: o.state === 'open' ? 'open' : 'closed',
    author: user ? str(user.login) : 'unknown',
    authorId: user ? id(user.id) : 0,
    createdAt: str(o.created_at),
    labels: list(o.labels).map((l) => (typeof l === 'string' ? l : str(obj(l).name))),
    url: str(o.html_url),
    isPullRequest: !!o.pull_request,
  };
}
function toComment(v: unknown): Comment {
  const o = obj(v);
  return { id: id(o.id), body: typeof o.body === 'string' ? o.body : '', authorId: o.user ? id(obj(o.user).id) : 0, url: str(o.html_url) };
}

interface Answer {
  json: unknown;
  /** The next page, when GitHub names one. */
  next?: string;
}

export class GitHubClient {
  private readonly base: string;
  private readonly now: () => number;

  constructor(
    private readonly credential: BoundCredential,
    private readonly opts: GitHubClientOptions = {},
  ) {
    this.base = opts.base ?? GITHUB_API;
    this.now = opts.now ?? Date.now;
  }

  async repository(fullName: string): Promise<Repository> {
    const { json } = await this.get(`/repos/${fullName}`);
    return this.read(() => {
      const r = obj(json);
      const visibility = r.visibility === undefined ? (r.private === false ? 'public' : 'private') : VISIBILITIES.find((v) => v === r.visibility);
      if (!visibility || (visibility === 'public') === (r.private !== false)) throw new Malformed();
      return { id: id(r.id), fullName: str(r.full_name), visibility, hasIssues: r.has_issues === true, archived: r.archived !== false };
    });
  }

  async account(): Promise<Account> {
    const { json } = await this.get('/user');
    return this.read(() => ({ id: id(obj(json).id), login: str(obj(json).login) }));
  }

  async labels(fullName: string): Promise<string[]> {
    const out: string[] = [];
    for await (const page of this.pages(`/repos/${fullName}/labels?per_page=${PAGE}`)) out.push(...this.read(() => list(page.json).map((l) => str(obj(l).name))));
    return out;
  }

  async issue(fullName: string, number: number): Promise<Issue> {
    const { json } = await this.get(`/repos/${fullName}/issues/${number}`);
    return this.read(() => toIssue(json, fullName));
  }

  /** Issues and pull requests, newest first, until `enough` is true for one of them or there are no more. */
  async newestIssues(fullName: string, enough: (i: Issue) => boolean): Promise<Listing<Issue>> {
    const items: Issue[] = [];
    let complete = false;
    for await (const page of this.pages(`/repos/${fullName}/issues?state=all&sort=created&direction=desc&per_page=${PAGE}`)) {
      const read = this.read(() => list(page.json).map((i) => toIssue(i, fullName)));
      items.push(...read);
      complete = !page.next || read.some(enough);
      if (complete) break;
    }
    return { items, complete };
  }

  async comments(fullName: string, number: number): Promise<Listing<Comment>> {
    const items: Comment[] = [];
    let complete = false;
    for await (const page of this.pages(`/repos/${fullName}/issues/${number}/comments?per_page=${PAGE}`)) {
      items.push(...this.read(() => list(page.json).map(toComment)));
      complete = !page.next;
    }
    return { items, complete };
  }

  /** Issues of one repository, open and closed, whose title, body or comments match. `words` must hold no search syntax. */
  async search(fullName: string, words: string): Promise<Listing<Issue>> {
    const { json } = await this.get(`/search/issues?q=${encodeURIComponent(`${words} repo:${fullName} is:issue`)}&per_page=${PAGE}`);
    return this.read(() => {
      const o = obj(json);
      const all = list(o.items);
      return { items: all.map((i) => toIssue(i, fullName)).filter((i) => !i.isPullRequest), complete: o.incomplete_results === false && typeof o.total_count === 'number' && o.total_count <= all.length };
    });
  }

  async createIssue(fullName: string, issue: { title: string; body: string; labels: readonly string[] }): Promise<Issue> {
    const { json } = await this.send('POST', `${this.base}/repos/${fullName}/issues`, issue);
    return this.read(() => toIssue(json, fullName), true);
  }

  async createComment(fullName: string, number: number, body: string): Promise<Comment> {
    const { json } = await this.send('POST', `${this.base}/repos/${fullName}/issues/${number}/comments`, { body });
    return this.read(() => toComment(json), true);
  }

  async comment(fullName: string, commentId: number): Promise<Comment> {
    const { json } = await this.get(`/repos/${fullName}/issues/comments/${commentId}`);
    return this.read(() => toComment(json));
  }

  private get(path: string): Promise<Answer> {
    return this.send('GET', this.base + path);
  }

  private async *pages(path: string): AsyncGenerator<Answer> {
    let url: string | undefined = this.base + path;
    for (let n = 0; url && n < MAX_PAGES; n++) {
      const answer: Answer = await this.send('GET', url);
      yield answer;
      url = answer.next;
    }
  }

  private read<T>(parse: () => T, write = false): T {
    try {
      return parse();
    } catch {
      throw new GitHubError('unavailable', 'GitHub gave an answer this version cannot read.', write);
    }
  }

  private async send(method: 'GET' | 'POST', url: string, body?: unknown): Promise<Answer> {
    const write = method === 'POST';
    const until = (await this.opts.pause?.pausedUntil()) ?? 0;
    if (until > this.now()) throw new GitHubError('rate-limited', `GitHub asked to wait. Try again after ${clock(until)}.`);
    const allowed = url.startsWith(`${this.base}/`) ? credentialFor(this.credential, url) : { send: false as const };
    if (!allowed.send) throw new GitHubError('rejected', 'The token may not be sent to this address.');

    // Built before the try: a failure here is not an uncertain post.
    const payload = write ? postBody(url, body) : {};
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.opts.timeoutMs ?? 30_000);
    let res: Response;
    let text: string;
    try {
      res = await (this.opts.fetch ?? ((u, i) => fetch(u, i)))(url, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${allowed.secret}`,
          'x-github-api-version': GITHUB_API_VERSION,
          ...(write && { 'content-type': 'application/json' }),
        },
        ...payload,
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: abort.signal,
      });
      text = isRedirect(res) ? '' : await res.text();
    } catch {
      throw new GitHubError('unavailable', 'GitHub did not answer.', write);
    } finally {
      clearTimeout(timer);
    }
    if (isRedirect(res)) throw new GitHubError('moved', 'GitHub says this address has moved. The repository or issue was renamed or transferred.');
    if (res.status !== (write ? 201 : 200)) throw await this.failure(res, text, write);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new GitHubError('unavailable', 'GitHub gave an answer this version cannot read.', write);
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1];
    return { json, ...(next && { next }) };
  }

  private async failure(res: Response, text: string, write: boolean): Promise<GitHubError> {
    const { status, headers } = res;
    const none = headers.get('x-ratelimit-remaining') === '0';
    const after = parseRetryAfter(headers.get('retry-after'), this.now());
    // A 403 can be a rate limit too. GitHub's text is only tested, never shown.
    if (status === 429 || (status === 403 && (none || after !== undefined || /secondary rate limit|abuse detection/i.test(text)))) {
      const reset = Number(headers.get('x-ratelimit-reset')) * 1000 - this.now();
      const wait = after ?? (none && reset > 0 ? reset : 60_000);
      const until = this.now() + Math.min(Math.max(wait, 1_000), DAY_MS);
      await this.opts.pause?.pauseUntil(until);
      return new GitHubError('rate-limited', `GitHub's request limit is reached. Try again after ${clock(until)}.`);
    }
    if (status === 401) return new GitHubError('auth', 'GitHub refused the token. It may have expired or been revoked.');
    if (status === 403) return new GitHubError('forbidden', write ? 'The token may not write issues in this repository. It needs the permission "Issues: Read and write".' : 'The token may not read this. It needs the permission "Issues: Read and write" on this repository.');
    if (status === 404) return new GitHubError('not-found', 'GitHub did not find it, or the token has no access to it.');
    if (status === 410) return new GitHubError('gone', 'It was deleted, or issues are turned off in this repository.');
    if (!write || NOT_POSTED.has(status)) return status >= 500 ? new GitHubError('unavailable', 'GitHub has a problem at the moment.') : new GitHubError('rejected', `GitHub refused the request (${status}).`);
    return new GitHubError('unavailable', `GitHub answered with an error (${status}).`, true);
  }
}
