// A small GitHub REST mock (#356) for the unit tests and the e2e server. It
// follows github/rest-api-description for the fields the client reads.
// Synthetic data only. `record` is what the tests check: every request, and
// every issue and comment it really created.

export function createMockGitHub(base) {
  const s = {
    /** By token. @type {Record<string, { id: number, login: string, canWrite: boolean }>} */
    tokens: {},
    /** By full name. @type {Record<string, any>} */
    repos: {},
    /** Old full names, answered with a redirect. @type {Record<string, boolean>} */
    moved: {},
    /** New issues are not in the search index. */
    searchLags: false,
    /** New issues are not in lists either. */
    listLags: false,
    /**
     * Each is used once: an answer instead of the work (`status`), a connection that breaks before it, or a reply
     * lost or damaged after it. `match` is tested on "METHOD path".
     * @type {{ match: RegExp, status?: number, headers?: Record<string, string>, body?: unknown, before?: string, after?: string }[]}
     */
    faults: [],
    incompleteSearch: false,
    pageSize: 100,
    now: () => Date.now(),
    nextId: 1000,
    /** @type {{ requests: { method: string, path: string }[], created: { repo: string, kind: string, number: number, title?: string, body: string }[] }} */
    record: { requests: [], created: [] },
  };
  /** @returns {{ status: number, json: any, headers: Record<string, string> }} */
  const reply = (status, json, headers = {}) => ({ status, json, headers: { 'content-type': 'application/json', ...headers } });
  const user = (u) => ({ id: u.id, login: u.login });
  const issueJson = (repo, i) => ({
    id: i.id,
    number: i.number,
    title: i.title,
    body: i.body,
    state: i.state,
    user: user(i.user),
    created_at: new Date(i.createdAt).toISOString(),
    labels: i.labels.map((name) => ({ name })),
    html_url: `https://github.com/${repo.full_name}/${i.pull ? 'pull' : 'issues'}/${i.number}`,
    repository_url: `${base}/repos/${repo.full_name}`,
    ...(i.pull && { pull_request: {} }),
  });
  const commentJson = (repo, i, c) => ({ id: c.id, body: c.body, user: user(c.user), html_url: `https://github.com/${repo.full_name}/issues/${i.number}#issuecomment-${c.id}` });

  /** @param {string} fullName @param {Record<string, unknown>} over */
  function addRepo(fullName, over = {}) {
    const repo = { id: s.nextId++, full_name: fullName, private: true, visibility: 'private', has_issues: true, archived: false, labels: [], issues: [], ...over };
    s.repos[fullName.toLowerCase()] = repo;
    return repo;
  }
  /** @param {string} fullName @param {Record<string, unknown>} over */
  function addIssue(fullName, over = {}) {
    const repo = s.repos[fullName.toLowerCase()];
    const issue = { id: s.nextId++, number: repo.issues.length + 1, title: 'Synthetic issue', body: '', state: 'open', user: { id: 900, login: 'synthetic-colleague' }, createdAt: s.now(), labels: [], comments: [], ...over };
    repo.issues.push(issue);
    return issue;
  }
  function paged(url, all) {
    const page = Number(url.searchParams.get('page') ?? 1);
    const size = Math.min(s.pageSize, Number(url.searchParams.get('per_page') ?? 30));
    const next = new URL(url);
    next.searchParams.set('page', String(page + 1));
    return reply(200, all.slice((page - 1) * size, page * size), all.length > page * size ? { link: `<${next}>; rel="next"` } : {});
  }

  function work(method, url, path, who, body) {
    if (path === '/user') return reply(200, user(who));
    if (path === '/search/issues') {
      const q = url.searchParams.get('q');
      const repo = s.repos[/ repo:(\S+)/.exec(q)?.[1]?.toLowerCase()];
      if (!repo) return reply(422, { message: 'Validation Failed' });
      const words = q.replace(/ (?:repo|is):\S+/g, '').replaceAll('"', '').toLowerCase().split(' ');
      const items = repo.issues.filter((i) => !i.pull && !i.lagging && words.every((w) => [i.title, i.body, ...i.comments.map((c) => c.body)].join('\n').toLowerCase().includes(w)));
      return reply(200, { total_count: items.length, incomplete_results: s.incompleteSearch, items: items.slice(0, 100).map((i) => issueJson(repo, i)) });
    }
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    if (m && s.moved[m[1].toLowerCase()]) return reply(301, { message: 'Moved Permanently' }, { location: `${base}/repositories/1` });
    const repo = m && s.repos[m[1].toLowerCase()];
    if (!repo) return reply(404, { message: 'Not Found' });
    const rest = m[2] ?? '';
    if (method === 'GET' && !rest) return reply(200, { id: repo.id, full_name: repo.full_name, private: repo.private, visibility: repo.visibility, has_issues: repo.has_issues, archived: repo.archived });
    if (method === 'GET' && rest === '/labels') return paged(url, repo.labels.map((name) => ({ name })));
    if (method === 'GET' && rest === '/issues') return paged(url, repo.issues.filter((i) => !i.unlisted).sort((a, b) => b.createdAt - a.createdAt || b.number - a.number).map((i) => issueJson(repo, i)));
    if (method === 'POST' && !who.canWrite) return reply(403, { message: 'Resource not accessible by personal access token' });
    if (method === 'POST' && rest === '/issues') {
      const issue = addIssue(repo.full_name, { title: body.title, body: body.body, labels: body.labels.filter((l) => repo.labels.includes(l)), user: who, lagging: s.searchLags, unlisted: s.listLags });
      s.record.created.push({ repo: repo.full_name, kind: 'issue', number: issue.number, title: body.title, body: body.body });
      return reply(201, issueJson(repo, issue));
    }
    const c = /^\/issues\/comments\/(\d+)$/.exec(rest);
    if (c) {
      for (const i of repo.issues) for (const x of i.comments) if (x.id === Number(c[1])) return reply(200, commentJson(repo, i, x));
      return reply(404, { message: 'Not Found' });
    }
    const n = /^\/issues\/(\d+)(\/comments)?$/.exec(rest);
    const issue = n && repo.issues.find((i) => i.number === Number(n[1]));
    if (!issue) return reply(404, { message: 'Not Found' });
    if (!n[2]) return method === 'GET' ? reply(200, issueJson(repo, issue)) : reply(404, {});
    if (method === 'GET') return paged(url, issue.comments.map((x) => commentJson(repo, issue, x)));
    const comment = { id: s.nextId++, body: body.body, user: who };
    issue.comments.push(comment);
    s.record.created.push({ repo: repo.full_name, kind: 'comment', number: issue.number, body: body.body });
    return reply(201, commentJson(repo, issue, comment));
  }

  /** `address` is the whole URL. Returns undefined when the connection breaks. */
  function handle(method, address, authorization, body) {
    const url = new URL(address);
    const path = url.pathname.slice(new URL(base).pathname.replace(/\/$/, '').length);
    s.record.requests.push({ method, path });
    const at = s.faults.findIndex((f) => f.match.test(`${method} ${path}`));
    const fault = at >= 0 ? s.faults.splice(at, 1)[0] : undefined;
    if (fault?.before === 'drop') return undefined;
    if (fault?.status) return reply(fault.status, fault.body ?? { message: 'Synthetic failure' }, fault.headers);
    const who = s.tokens[/^Bearer (.+)$/.exec(authorization ?? '')?.[1]];
    if (!who) return reply(401, { message: 'Bad credentials' });
    const out = work(method, url, path, who, body);
    if (fault?.after === 'drop') return undefined;
    if (fault?.after === 'garbage') return { ...out, json: 'not what was expected' };
    return out;
  }
  return { state: s, record: s.record, addRepo, addIssue, handle };
}
