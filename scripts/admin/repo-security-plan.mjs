#!/usr/bin/env node
/**
 * Repository security hardening plan (#46): the exact GitHub REST requests that
 * scripts/admin/repo-security.sh sends when the OWNER runs it with --apply, and
 * how each setting is verified afterwards. Pure functions plus a tiny CLI that
 * the shell script calls; this file never calls `gh` or the network itself.
 *
 * Each change maps to a proposal in docs/REPOSITORY-SECURITY-SETTINGS.md
 * ("Proposed remediations"). Agents must not apply these changes: only the
 * repository owner, with their own `gh` login and an interactive confirmation
 * per change.
 *
 * CLI (used by repo-security.sh):
 *   node repo-security-plan.mjs ids
 *   node repo-security-plan.mjs describe <id>
 *   node repo-security-plan.mjs request <id> --repo owner/name [--ruleset-id N]   -> "METHOD<TAB>PATH<TAB>body|nobody"
 *   node repo-security-plan.mjs verify-path <id> --repo owner/name [--ruleset-id N]
 *   node repo-security-plan.mjs body <id>                                          -> JSON request body
 *   node repo-security-plan.mjs evaluate <id> < gh-api-include-output             -> "PASS|FAIL|UNAVAILABLE<TAB>observed"
 *   node repo-security-plan.mjs ruleset-id < gh-api-include-output-of-rulesets-list
 */
import { pathToFileURL } from 'node:url';
import { parseGhInclude } from '../repo-security-audit.mjs';

/** Name of the ruleset this plan creates and later finds again (idempotency). */
export const RULESET_NAME = 'main-protection (bia #46)';
/** Status checks reported by .github/workflows/ci.yml (check-run names on main 6b69b6d). */
export const REQUIRED_CHECKS = Object.freeze(['checks', 'e2e']);
/** GitHub Actions app id: the source the required checks must come from. */
export const GITHUB_ACTIONS_APP_ID = 15368;
/** Repository role id of "Admin" in ruleset bypass lists. */
export const ADMIN_ROLE_ID = 5;
/** CodeQL default-setup languages (javascript-typescript per #46; actions was detected too, proposal 4). */
export const CODEQL_LANGUAGES = Object.freeze(['javascript-typescript', 'actions']);

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** @param {string} repo */
function base(repo) {
  if (!REPO_RE.test(repo)) throw new Error(`Invalid repository "${repo}"; expected owner/name.`);
  return `repos/${repo}`;
}

/** The ruleset request body (create and update use the same body). */
export function rulesetBody() {
  return {
    name: RULESET_NAME,
    target: 'branch',
    enforcement: 'active',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    // Admins only. "always" keeps an emergency escape hatch; every bypass is
    // recorded by GitHub in the rule insights and must be noted in the issue.
    bypass_actors: [{ actor_id: ADMIN_ROLE_ID, actor_type: 'RepositoryRole', bypass_mode: 'always' }],
    rules: [
      { type: 'deletion' },
      { type: 'non_fast_forward' },
      {
        type: 'pull_request',
        parameters: {
          // Single-owner repository: 0 approvals, because nobody else can approve
          // and GitHub never counts the author's own approval. The PR and its
          // green checks still gate every change. Raise to 1 once a second
          // reviewer exists.
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: true,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_review_thread_resolution: true,
          allowed_merge_methods: ['merge', 'squash', 'rebase'],
        },
      },
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: true,
          do_not_enforce_on_create: false,
          required_status_checks: REQUIRED_CHECKS.map((context) => ({ context, integration_id: GITHUB_ACTIONS_APP_ID })),
        },
      },
    ],
  };
}

/**
 * @typedef {{ status: number, body: unknown }} Response
 * @typedef {{ state: 'PASS' | 'FAIL' | 'UNAVAILABLE', observed: string }} Evaluation
 * @typedef {{
 *   id: string,
 *   title: string,
 *   proposal: number,
 *   expected: string,
 *   ui: string,
 *   body: () => unknown,
 *   request: (repo: string, rulesetId?: number) => { method: 'POST' | 'PUT' | 'PATCH', path: string },
 *   verifyPath: (repo: string, rulesetId?: number) => string | undefined,
 *   evaluate: (r: Response) => Evaluation,
 * }} Change
 */

/** @param {unknown} v @returns {Record<string, any>} */
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? /** @type {Record<string, any>} */ (v) : {});

/** @param {Response} r @param {(b: Record<string, any>) => Evaluation} ok @returns {Evaluation} */
function readable(r, ok) {
  if (r.status === 0) return { state: 'UNAVAILABLE', observed: 'request failed (gh missing or offline)' };
  if (r.status === 401 || r.status === 403) return { state: 'UNAVAILABLE', observed: `HTTP ${r.status}: ${String(obj(r.body).message ?? 'not readable with this token')}` };
  if (r.status === 404) return { state: 'FAIL', observed: `HTTP 404${obj(r.body).message ? `: ${String(obj(r.body).message)}` : ''}` };
  if (r.status < 200 || r.status >= 300) return { state: 'UNAVAILABLE', observed: `HTTP ${r.status}` };
  return ok(obj(r.body));
}

/** @param {boolean} pass @param {string} observed @returns {Evaluation} */
const verdict = (pass, observed) => ({ state: pass ? 'PASS' : 'FAIL', observed });

/** Checks a ruleset (GET rulesets/{id}) against {@link rulesetBody}. @param {Record<string, any>} b */
export function rulesetProblems(b) {
  const p = [];
  if (b.enforcement !== 'active') p.push(`enforcement = ${b.enforcement ?? 'missing'}`);
  if (b.target !== 'branch') p.push('target is not branch');
  const include = obj(obj(b.conditions).ref_name).include;
  if (!Array.isArray(include) || !(include.includes('~DEFAULT_BRANCH') || include.includes('refs/heads/main'))) p.push('does not target the default branch');
  const rules = Array.isArray(b.rules) ? b.rules : [];
  const rule = (/** @type {string} */ t) => rules.find((x) => obj(x).type === t);
  if (!rule('deletion')) p.push('deletion not restricted');
  if (!rule('non_fast_forward')) p.push('force pushes not blocked');
  const pr = obj(obj(rule('pull_request')).parameters);
  if (!rule('pull_request')) p.push('pull request not required');
  else if (pr.required_review_thread_resolution !== true) p.push('conversation resolution not required');
  const sc = obj(obj(rule('required_status_checks')).parameters);
  const contexts = (Array.isArray(sc.required_status_checks) ? sc.required_status_checks : []).map((c) => obj(c).context);
  for (const c of REQUIRED_CHECKS) if (!contexts.includes(c)) p.push(`status check "${c}" not required`);
  const bypass = Array.isArray(b.bypass_actors) ? b.bypass_actors : [];
  if (bypass.some((a) => !(obj(a).actor_type === 'RepositoryRole' && obj(a).actor_id === ADMIN_ROLE_ID))) p.push('bypass list has actors other than repository admins');
  return p;
}

/** @type {readonly Change[]} */
export const CHANGES = Object.freeze([
  {
    id: 'ruleset-main',
    title: 'Ruleset on main: PR, checks + e2e, no force push/deletion',
    proposal: 1,
    expected: `active ruleset "${RULESET_NAME}" on the default branch`,
    ui: 'Settings → Rules → Rulesets → New ruleset → New branch ruleset. Name "main-protection (bia #46)", Enforcement status: Active. Bypass list: Add bypass → Repository admin (Always allow). Target branches: Add target → Include default branch. Rules: Restrict deletions; Block force pushes; Require a pull request before merging (Required approvals 0, Dismiss stale pull request approvals when new commits are pushed, Require conversation resolution before merging); Require status checks to pass (Require branches to be up to date before merging; Add checks: "checks" and "e2e", source GitHub Actions). Create.',
    body: rulesetBody,
    request: (repo, rulesetId) => (rulesetId ? { method: 'PUT', path: `${base(repo)}/rulesets/${rulesetId}` } : { method: 'POST', path: `${base(repo)}/rulesets` }),
    verifyPath: (repo, rulesetId) => (rulesetId ? `${base(repo)}/rulesets/${rulesetId}` : undefined),
    evaluate: (r) =>
      readable(r, (b) => {
        const p = rulesetProblems(b);
        return verdict(!p.length, p.length ? p.join('; ') : `enforcement = active; checks ${REQUIRED_CHECKS.join(', ')} required`);
      }),
  },
  {
    id: 'vulnerability-alerts',
    title: 'Dependabot alerts (vulnerability alerts)',
    proposal: 2,
    expected: 'enabled (GET answers 204)',
    ui: 'Settings → Code security (named "Advanced Security" on some accounts) → Dependabot alerts → Enable.',
    body: () => undefined,
    request: (repo) => ({ method: 'PUT', path: `${base(repo)}/vulnerability-alerts` }),
    verifyPath: (repo) => `${base(repo)}/vulnerability-alerts`,
    // 204 = enabled, 404 = disabled (documented behaviour of this endpoint).
    evaluate: (r) => (r.status === 204 ? verdict(true, 'enabled (204)') : r.status === 404 ? verdict(false, 'disabled (404)') : readable(r, () => verdict(false, `HTTP ${r.status}`))),
  },
  {
    id: 'automated-security-fixes',
    title: 'Dependabot security updates (automated security fixes)',
    proposal: 2,
    expected: 'enabled = true, paused = false',
    ui: 'Settings → Code security → Dependabot security updates → Enable (needs Dependabot alerts on first).',
    body: () => undefined,
    request: (repo) => ({ method: 'PUT', path: `${base(repo)}/automated-security-fixes` }),
    verifyPath: (repo) => `${base(repo)}/automated-security-fixes`,
    evaluate: (r) => readable(r, (b) => verdict(b.enabled === true && b.paused !== true, `enabled = ${b.enabled ?? 'missing'}, paused = ${b.paused ?? 'missing'}`)),
  },
  {
    id: 'private-vulnerability-reporting',
    title: 'Private vulnerability reporting',
    proposal: 3,
    expected: 'enabled = true',
    ui: 'Settings → Code security → Private vulnerability reporting → Enable.',
    body: () => undefined,
    request: (repo) => ({ method: 'PUT', path: `${base(repo)}/private-vulnerability-reporting` }),
    verifyPath: (repo) => `${base(repo)}/private-vulnerability-reporting`,
    evaluate: (r) => readable(r, (b) => verdict(b.enabled === true, `enabled = ${b.enabled ?? 'missing'}`)),
  },
  {
    id: 'codeql-default-setup',
    title: 'CodeQL default setup (javascript-typescript, actions)',
    proposal: 4,
    expected: `state = configured, languages include ${CODEQL_LANGUAGES.join(', ')}`,
    ui: 'Settings → Code security → Code scanning → CodeQL analysis → Set up → Default. Check that JavaScript/TypeScript and GitHub Actions are selected, query suite Default → Enable CodeQL.',
    body: () => ({ state: 'configured', languages: [...CODEQL_LANGUAGES], query_suite: 'default' }),
    request: (repo) => ({ method: 'PATCH', path: `${base(repo)}/code-scanning/default-setup` }),
    verifyPath: (repo) => `${base(repo)}/code-scanning/default-setup`,
    evaluate: (r) =>
      readable(r, (b) => {
        const langs = Array.isArray(b.languages) ? b.languages : [];
        const pass = b.state === 'configured' && CODEQL_LANGUAGES.every((l) => langs.includes(l));
        return verdict(pass, `state = ${b.state ?? 'missing'}, languages = ${langs.join(', ') || 'none'}`);
      }),
  },
  {
    id: 'immutable-releases',
    title: 'Release immutability',
    proposal: 9,
    expected: 'enabled = true',
    ui: 'Settings → General → Releases → Enable release immutability.',
    body: () => undefined,
    request: (repo) => ({ method: 'PUT', path: `${base(repo)}/immutable-releases` }),
    verifyPath: (repo) => `${base(repo)}/immutable-releases`,
    evaluate: (r) => readable(r, (b) => verdict(b.enabled === true, `enabled = ${b.enabled ?? 'missing'}`)),
  },
  {
    id: 'actions-token-permissions',
    title: 'Actions: read-only GITHUB_TOKEN, Actions cannot create or approve PRs',
    proposal: 6,
    expected: 'default_workflow_permissions = read, can_approve_pull_request_reviews = false',
    ui: 'Settings → Actions → General → Workflow permissions → "Read repository contents and packages permissions"; clear "Allow GitHub Actions to create and approve pull requests" → Save.',
    body: () => ({ default_workflow_permissions: 'read', can_approve_pull_request_reviews: false }),
    request: (repo) => ({ method: 'PUT', path: `${base(repo)}/actions/permissions/workflow` }),
    verifyPath: (repo) => `${base(repo)}/actions/permissions/workflow`,
    evaluate: (r) =>
      readable(r, (b) =>
        verdict(
          b.default_workflow_permissions === 'read' && b.can_approve_pull_request_reviews === false,
          `default_workflow_permissions = ${b.default_workflow_permissions ?? 'missing'}, can_approve_pull_request_reviews = ${b.can_approve_pull_request_reviews ?? 'missing'}`,
        ),
      ),
  },
]);

/** @param {string} id */
export function getChange(id) {
  const c = CHANGES.find((x) => x.id === id);
  if (!c) throw new Error(`Unknown change "${id}". Known: ${CHANGES.map((x) => x.id).join(', ')}`);
  return c;
}

/** The id of the ruleset this plan manages, from a GET rulesets list response. @param {Response} r */
export function findRulesetId(r) {
  if (r.status !== 200 || !Array.isArray(r.body)) return undefined;
  const hit = r.body.find((x) => obj(x).name === RULESET_NAME && Number.isInteger(obj(x).id));
  return hit ? /** @type {number} */ (obj(hit).id) : undefined;
}

/** @param {readonly string[]} argv @param {string} name */
function option(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** @returns {Promise<string>} */
async function readStdin() {
  let s = '';
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

/** @param {readonly string[]} argv @returns {Promise<string>} */
export async function cli(argv, stdin = readStdin) {
  const [cmd, id] = argv;
  const repo = option(argv, '--repo') ?? '';
  const rsRaw = option(argv, '--ruleset-id');
  const rulesetId = rsRaw && /^\d+$/.test(rsRaw) ? Number(rsRaw) : undefined;
  switch (cmd) {
    case 'ids':
      return CHANGES.map((c) => c.id).join('\n');
    case 'describe': {
      const c = getChange(String(id));
      return [`title\t${c.title}`, `proposal\t${c.proposal}`, `expected\t${c.expected}`, `ui\t${c.ui}`].join('\n');
    }
    case 'request': {
      const c = getChange(String(id));
      const { method, path } = c.request(repo, rulesetId);
      return `${method}\t${path}\t${c.body() === undefined ? 'nobody' : 'body'}`;
    }
    case 'verify-path':
      return getChange(String(id)).verifyPath(repo, rulesetId) ?? '';
    case 'body': {
      const b = getChange(String(id)).body();
      return b === undefined ? '' : JSON.stringify(b, null, 2);
    }
    case 'evaluate': {
      const raw = await stdin();
      const e = getChange(String(id)).evaluate(raw.trim() ? parseGhInclude(raw) : { status: 0, body: undefined });
      return `${e.state}\t${e.observed.replace(/[\t\n]/g, ' ')}`;
    }
    case 'ruleset-id':
      return String(findRulesetId(parseGhInclude(await stdin())) ?? '');
    default:
      throw new Error('Usage: repo-security-plan.mjs ids|describe|request|verify-path|body|evaluate|ruleset-id ...');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  cli(process.argv.slice(2)).then(
    (out) => {
      if (out) process.stdout.write(`${out}\n`);
    },
    (e) => {
      process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(2);
    },
  );
}
