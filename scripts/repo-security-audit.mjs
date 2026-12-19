/**
 * Read-only repository security settings audit (#46): endpoint list, a GET-only
 * guard for `gh api` arguments, response parsing and classification. Pure
 * functions, no I/O: the CLI wrapper is scripts/audit-repo-security.mjs.
 *
 * Every setting is classified as:
 *   enabled     – the API shows the protection is on
 *   disabled    – the API shows it is off (or absent)
 *   unavailable – the endpoint could not be read with the current token/proxy
 *   unknown     – the response could not be interpreted
 *   info        – descriptive, not a protection (visibility, merge methods)
 */

/** @typedef {'enabled' | 'disabled' | 'unavailable' | 'unknown' | 'info'} AuditState */
/** @typedef {{ status: number, body: unknown }} AuditResponse */
/** @typedef {{ setting: string, state: AuditState, detail: string, endpoint: string, status: number }} AuditRow */

/** Endpoints read by the audit, relative to `repos/{owner}/{repo}`. Order is the report order. */
export const AUDIT_ENDPOINTS = Object.freeze([
  { key: 'repo', path: '' },
  { key: 'rulesets', path: '/rulesets' },
  { key: 'branch_rules', path: '/rules/branches/{branch}' },
  { key: 'branch_protection', path: '/branches/{branch}/protection' },
  { key: 'branch', path: '/branches/{branch}' },
  { key: 'vulnerability_alerts', path: '/vulnerability-alerts' },
  { key: 'automated_security_fixes', path: '/automated-security-fixes' },
  { key: 'dependabot_alerts', path: '/dependabot/alerts?per_page=1' },
  { key: 'code_scanning_default_setup', path: '/code-scanning/default-setup' },
  { key: 'code_scanning_alerts', path: '/code-scanning/alerts?per_page=1' },
  { key: 'secret_scanning_alerts', path: '/secret-scanning/alerts?per_page=1' },
  { key: 'private_vulnerability_reporting', path: '/private-vulnerability-reporting' },
  { key: 'actions_permissions', path: '/actions/permissions' },
  { key: 'actions_workflow_permissions', path: '/actions/permissions/workflow' },
  { key: 'environments', path: '/environments' },
  { key: 'releases', path: '/releases?per_page=5' },
  { key: 'immutable_releases', path: '/immutable-releases' },
  { key: 'github_dir', path: '/contents/.github' },
  { key: 'workflows_dir', path: '/contents/.github/workflows' },
]);

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

/** The full API path of an endpoint for `repo` ("owner/name") and `branch`. */
export function endpointPath(endpoint, repo, branch = 'main') {
  if (!REPO_RE.test(repo)) throw new Error(`Invalid repository "${repo}"; expected owner/name.`);
  if (!BRANCH_RE.test(branch) || branch.includes('..')) throw new Error(`Invalid branch "${branch}".`);
  return `repos/${repo}${endpoint.path.replace('{branch}', encodeURIComponent(branch))}`;
}

/** `gh api` options that send a body or change the method (gh switches to POST when fields are given). */
const WRITE_FLAGS = new Set(['-f', '-F', '--field', '--raw-field', '--input', '--method']);

/**
 * Throws unless `args` is a read-only `gh api` invocation: `api -X GET … <path>`
 * with no field, input or other method. The audit never writes.
 */
export function assertReadOnlyGhArgs(args) {
  if (!Array.isArray(args) || args[0] !== 'api') throw new Error('Only "gh api" calls are allowed.');
  const x = args.indexOf('-X');
  if (x < 0 || args[x + 1] !== 'GET') throw new Error('Refusing a gh api call that is not an explicit GET.');
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '-X' && args[i + 1] !== 'GET') throw new Error(`Refusing method ${String(args[i + 1])}: the audit is read-only.`);
    if (WRITE_FLAGS.has(a) || /^(--method|--field|--raw-field|--input)=/.test(a) || /^-[fF]./.test(a)) throw new Error(`Refusing "${a}": the audit is read-only.`);
    if (/^-X./.test(a) && a !== '-XGET') throw new Error(`Refusing "${a}": the audit is read-only.`);
  }
  return args;
}

/** The arguments for one read-only GET of `path`, with response headers included. */
export function ghGetArgs(path) {
  if (typeof path !== 'string' || !path || /\s/.test(path) || path.startsWith('-')) throw new Error(`Invalid API path "${path}".`);
  return assertReadOnlyGhArgs(['api', '-X', 'GET', '-i', path]);
}

/** Parses `gh api -i` output: status line, headers, blank line, JSON (or empty) body. */
export function parseGhInclude(stdout) {
  const text = String(stdout ?? '').replace(/\r\n/g, '\n');
  const m = /^HTTP\/[\d.]+\s+(\d{3})/m.exec(text);
  if (!m) return { status: 0, body: undefined };
  const rest = text.slice(m.index);
  const split = rest.indexOf('\n\n');
  const raw = split < 0 ? '' : rest.slice(split + 2).trim();
  let body;
  if (raw) {
    // gh appends "gh: <message> (HTTP nnn)" on stderr; keep only the JSON document if one follows.
    const end = Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']'));
    try {
      body = JSON.parse(end >= 0 ? raw.slice(0, end + 1) : raw);
    } catch {
      body = raw.slice(0, 500);
    }
  }
  return { status: Number(m[1]), body };
}

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const msg = (body) => (isObj(body) && typeof body.message === 'string' ? body.message : '');
const statusOf = (v) => (isObj(v) && typeof v.status === 'string' ? v.status : undefined);

function unreadable(r) {
  if (r.status === 401 || r.status === 403) return `HTTP ${r.status}: ${msg(r.body) || 'forbidden'}`;
  return undefined;
}

const onOff = (b) => (b === true ? 'enabled' : b === false ? 'disabled' : 'unknown');

/**
 * Classifies one endpoint's response into one or more settings rows.
 * @param {string} key endpoint key from AUDIT_ENDPOINTS
 * @param {AuditResponse} r
 * @param {string} endpoint the path that was read (for evidence)
 * @returns {AuditRow[]}
 */
export function classifyResponse(key, r, endpoint) {
  const row = (setting, state, detail) => ({ setting, state, detail, endpoint, status: r.status });
  const denied = unreadable(r);
  const b = r.body;
  switch (key) {
    case 'repo': {
      if (denied || r.status !== 200 || !isObj(b)) return [row('Repository metadata', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
      const sa = isObj(b.security_and_analysis) ? b.security_and_analysis : undefined;
      const sec = (field, setting) => {
        const s = sa ? statusOf(sa[field]) : undefined;
        return row(setting, s === 'enabled' ? 'enabled' : s === 'disabled' ? 'disabled' : sa ? 'unknown' : 'unavailable', s ? `security_and_analysis.${field}.status = ${s}` : `security_and_analysis.${field} not returned`);
      };
      const merge = ['allow_merge_commit', 'allow_squash_merge', 'allow_rebase_merge', 'allow_auto_merge'].map((f) => `${f}=${String(b[f])}`).join(', ');
      return [
        row('Visibility', 'info', `visibility = ${String(b.visibility)}, default_branch = ${String(b.default_branch)}`),
        sec('secret_scanning', 'Secret scanning'),
        sec('secret_scanning_push_protection', 'Secret scanning push protection'),
        sec('secret_scanning_non_provider_patterns', 'Secret scanning non-provider patterns'),
        sec('secret_scanning_validity_checks', 'Secret scanning validity checks'),
        sec('dependabot_security_updates', 'Dependabot security updates'),
        row('Delete head branches on merge', onOff(b.delete_branch_on_merge), `delete_branch_on_merge = ${String(b.delete_branch_on_merge)}`),
        row('Merge methods', 'info', merge),
        row('Web commit sign-off required', onOff(b.web_commit_signoff_required), `web_commit_signoff_required = ${String(b.web_commit_signoff_required)}`),
      ];
    }
    case 'rulesets':
    case 'branch_rules': {
      const setting = key === 'rulesets' ? 'Repository rulesets' : 'Rules applying to the default branch';
      if (denied) return [row(setting, 'unavailable', denied)];
      if (r.status === 200 && Array.isArray(b)) return [row(setting, b.length ? 'enabled' : 'disabled', b.length ? `${b.length} rule(set)s` : 'none (empty list)')];
      return [row(setting, 'unknown', `HTTP ${r.status}`)];
    }
    case 'branch_protection': {
      if (denied) return [row('Classic branch protection', 'unavailable', denied)];
      if (r.status === 200 && isObj(b)) {
        const checks = isObj(b.required_status_checks) && Array.isArray(b.required_status_checks.contexts) ? b.required_status_checks.contexts.join(', ') || 'none' : 'none';
        return [row('Classic branch protection', 'enabled', `required status checks: ${checks}`)];
      }
      if (r.status === 404 && /not protected/i.test(msg(b))) return [row('Classic branch protection', 'disabled', msg(b))];
      return [row('Classic branch protection', 'unknown', `HTTP ${r.status}${msg(b) ? `: ${msg(b)}` : ''}`)];
    }
    case 'branch': {
      if (denied || r.status !== 200 || !isObj(b)) return [row('Default branch protected flag', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
      const p = isObj(b.protection) ? b.protection : {};
      const rsc = isObj(p.required_status_checks) ? p.required_status_checks : {};
      const contexts = Array.isArray(rsc.contexts) ? rsc.contexts : [];
      return [
        row('Default branch protected flag', onOff(b.protected), `protected = ${String(b.protected)}`),
        row('Required status checks', contexts.length ? 'enabled' : 'disabled', `enforcement_level = ${String(rsc.enforcement_level ?? 'n/a')}, contexts = [${contexts.join(', ')}]`),
      ];
    }
    case 'vulnerability_alerts': {
      if (r.status === 204) return [row('Dependabot alerts (vulnerability alerts)', 'enabled', 'HTTP 204')];
      if (r.status === 404) return [row('Dependabot alerts (vulnerability alerts)', 'disabled', 'HTTP 404')];
      return [row('Dependabot alerts (vulnerability alerts)', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'automated_security_fixes': {
      if (r.status === 200 && isObj(b)) return [row('Dependabot automated security fixes', onOff(b.enabled), `enabled = ${String(b.enabled)}, paused = ${String(b.paused)}`)];
      if (r.status === 404) return [row('Dependabot automated security fixes', 'disabled', 'HTTP 404')];
      return [row('Dependabot automated security fixes', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'dependabot_alerts': {
      if (r.status === 200) return [row('Dependabot alerts (alert list)', 'enabled', `alert list readable (${Array.isArray(b) ? b.length : '?'} shown)`)];
      if (/disabled/i.test(msg(b))) return [row('Dependabot alerts (alert list)', 'disabled', `HTTP ${r.status}: ${msg(b)}`)];
      return [row('Dependabot alerts (alert list)', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'code_scanning_default_setup': {
      if (r.status === 200 && isObj(b)) return [row('Code scanning default setup', b.state === 'configured' ? 'enabled' : b.state === 'not-configured' ? 'disabled' : 'unknown', `state = ${String(b.state)}`)];
      return [row('Code scanning default setup', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'code_scanning_alerts': {
      if (r.status === 200) return [row('Code scanning analyses (alert list)', 'enabled', 'alert list readable')];
      if (r.status === 404 && /no analysis|not enabled|disabled/i.test(msg(b))) return [row('Code scanning analyses (alert list)', 'disabled', `HTTP 404: ${msg(b)}`)];
      return [row('Code scanning analyses (alert list)', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'secret_scanning_alerts': {
      if (r.status === 200) return [row('Secret scanning alerts (alert list)', 'enabled', 'alert list readable')];
      if (r.status === 404 && /disabled/i.test(msg(b))) return [row('Secret scanning alerts (alert list)', 'disabled', `HTTP 404: ${msg(b)}`)];
      return [row('Secret scanning alerts (alert list)', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'private_vulnerability_reporting': {
      if (r.status === 200 && isObj(b)) return [row('Private vulnerability reporting', onOff(b.enabled), `enabled = ${String(b.enabled)}`)];
      return [row('Private vulnerability reporting', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'actions_permissions': {
      if (r.status === 200 && isObj(b)) return [row('Actions allowed / SHA pinning policy', b.sha_pinning_required === true ? 'enabled' : 'disabled', `enabled = ${String(b.enabled)}, allowed_actions = ${String(b.allowed_actions)}, sha_pinning_required = ${String(b.sha_pinning_required)}`)];
      return [row('Actions allowed / SHA pinning policy', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'actions_workflow_permissions': {
      if (r.status === 200 && isObj(b)) return [row('Default GITHUB_TOKEN read-only', b.default_workflow_permissions === 'read' ? 'enabled' : 'disabled', `default_workflow_permissions = ${String(b.default_workflow_permissions)}, can_approve_pull_request_reviews = ${String(b.can_approve_pull_request_reviews)}`)];
      return [row('Default GITHUB_TOKEN read-only', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'environments': {
      if (r.status === 200 && isObj(b)) return [row('Deployment environments', Number(b.total_count) > 0 ? 'enabled' : 'disabled', `total_count = ${String(b.total_count)}`)];
      return [row('Deployment environments', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'releases': {
      if (r.status === 200 && Array.isArray(b)) return [row('Published releases', b.length ? 'enabled' : 'disabled', b.length ? `${b.length} most recent: ${b.map((x) => (isObj(x) ? String(x.tag_name) : '?')).join(', ')}` : 'no releases')];
      return [row('Published releases', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'immutable_releases': {
      if (r.status === 200 && isObj(b)) return [row('Release immutability', onOff(b.enabled), `enabled = ${String(b.enabled)}, enforced_by_owner = ${String(b.enforced_by_owner)}`)];
      return [row('Release immutability', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'github_dir': {
      if (r.status === 200 && Array.isArray(b)) {
        const names = b.map((x) => (isObj(x) ? String(x.name) : '')).filter(Boolean);
        const has = names.some((n) => /^dependabot\.ya?ml$/.test(n));
        return [row('Dependabot version updates config (.github/dependabot.yml)', has ? 'enabled' : 'disabled', `.github contains: ${names.join(', ') || '(empty)'}`)];
      }
      if (r.status === 404) return [row('Dependabot version updates config (.github/dependabot.yml)', 'disabled', 'no .github directory')];
      return [row('Dependabot version updates config (.github/dependabot.yml)', denied ? 'unavailable' : 'unknown', denied ?? `HTTP ${r.status}`)];
    }
    case 'workflows_dir': {
      const settings = ['Dependency review workflow', 'OpenSSF Scorecard workflow', 'CodeQL workflow (advanced setup)'];
      if (r.status === 200 && Array.isArray(b)) {
        const names = b.map((x) => (isObj(x) ? String(x.name) : '')).filter(Boolean);
        const found = (re) => names.find((n) => re.test(n));
        const detail = `workflows: ${names.join(', ') || '(none)'}`;
        return [
          row(settings[0], found(/dependency[-_]?review/i) ? 'enabled' : 'disabled', detail),
          row(settings[1], found(/scorecard/i) ? 'enabled' : 'disabled', detail),
          row(settings[2], found(/codeql/i) ? 'enabled' : 'disabled', detail),
        ];
      }
      return settings.map((s) => row(s, r.status === 404 ? 'disabled' : denied ? 'unavailable' : 'unknown', r.status === 404 ? 'no workflows directory' : denied ?? `HTTP ${r.status}`));
    }
    default:
      return [row(key, 'unknown', `no classifier for ${key}`)];
  }
}

/** Renders rows as a Markdown table. */
export function toMarkdown(rows, { repo, date }) {
  const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  return [
    `Repository security settings for ${repo} (read-only audit, ${date})`,
    '',
    '| Setting | State | Evidence | Endpoint (GET) | HTTP |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${esc(r.setting)} | ${r.state} | ${esc(r.detail)} | \`${esc(r.endpoint)}\` | ${r.status} |`),
  ].join('\n');
}
