/**
 * Which project a page belongs to, and whether an action is inside its scope (#344).
 *
 * Pure and deterministic. Inputs are addresses, the owner's profiles and what
 * the owner granted; page text is never an input, so nothing written on a page
 * can change a decision. Matching is exact (scheme, host, port) unless the
 * owner included subdomains, and two possible answers are a refusal, never a
 * guess. This layer only narrows: the domain policy, SecurityPolicy and the
 * approval gate still apply to everything it lets through.
 */
import { isManualOnlyDomain } from '../security/policy/SecurityPolicy';
import { isRestrictedUrl, parseUrl } from '../shared/util/url';
import type { ProjectConfig, ProjectEnvironment, ProjectProfile, ProjectSite, ScopeAction, ScopeRefusal, ScopeRefusalCode } from './types';

const MAX_URL = 8_000;

export const refuse = (code: ScopeRefusalCode, reason: string): ScopeRefusal => ({ ok: false, code, reason });

/** An http(s) address that means the same thing to a person and to the browser, or why it is refused. */
export function parseScopeUrl(raw: unknown): { ok: true; url: URL } | ScopeRefusal {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL) return refuse('INVALID_URL', 'The address is missing or too long.');
  // The URL parser silently drops or rewrites these, so the address shown and the one opened could differ.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f\\]/.test(raw)) return refuse('INVALID_URL', 'The address contains spaces, control characters or backslashes.');
  const url = parseUrl(raw);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return refuse('INVALID_URL', 'Only http and https addresses belong to a project.');
  if (/^[a-z]+:\/*[^/?#]*@/i.test(raw)) return refuse('INVALID_URL', 'The address carries a user name or password.');
  if (url.hostname.endsWith('.')) return refuse('INVALID_URL', 'The host ends with a dot, which browsers treat as a different site.');
  if (isManualOnlyDomain(raw)) return refuse('MANUAL_ONLY', 'This site is manual-only: the extension never works on it.');
  if (isRestrictedUrl(raw)) return refuse('INVALID_URL', 'Extensions may not work on this page.');
  return { ok: true, url };
}

const parts = (origin: string) => {
  const u = new URL(origin);
  return { scheme: u.protocol, host: u.hostname, port: u.port };
};

export function siteMatches(url: URL, site: ProjectSite): boolean {
  if (url.origin === site.origin) return true;
  if (!site.includeSubdomains) return false;
  const s = parts(site.origin);
  return url.protocol === s.scheme && url.port === s.port && url.hostname.endsWith(`.${s.host}`);
}

/** Whether some address matches both sites. */
export function sitesOverlap(a: ProjectSite, b: ProjectSite): boolean {
  return siteMatches(new URL(b.origin), a) || siteMatches(new URL(a.origin), b);
}

export type PageResolution = { ok: true; project: ProjectProfile; environment: ProjectEnvironment; url: URL } | ScopeRefusal;

/** The one active project and environment an address belongs to. */
export function resolvePage(profiles: readonly ProjectProfile[], rawUrl: unknown): PageResolution {
  const parsed = parseScopeUrl(rawUrl);
  if (!parsed.ok) return parsed;
  const { url } = parsed;
  const hits: { project: ProjectProfile; environment: ProjectEnvironment }[] = [];
  for (const project of profiles) {
    if (!project.active) continue;
    for (const environment of project.config.environments) if (environment.sites.some((s) => siteMatches(url, s))) hits.push({ project, environment });
  }
  if (!hits.length) return refuse('OUT_OF_SCOPE', `${url.origin} is not a site of any active project.`);
  if (hits.length > 1) {
    const names = hits.map((h) => `"${h.project.config.name}" (${h.environment.label})`).join(' and ');
    return refuse('AMBIGUOUS_ORIGIN', `${url.origin} is configured in more than one place: ${names}. Keep it in one.`);
  }
  return { ok: true, ...hits[0]!, url };
}

/** The readings of a path a server might use: as sent, each round of percent-decoding, with and without dot segments. */
function pathReadings(path: string): string[][] {
  const out: string[][] = [];
  let p = path;
  for (let i = 0; i < 4; i++) {
    const segments = p.toLowerCase().split(/[/\\]/).map((s) => s.replace(/;.*$/, '')).filter(Boolean);
    out.push(segments);
    const resolved: string[] = [];
    for (const s of segments) {
      if (s === '..') resolved.pop();
      else if (s !== '.') resolved.push(s);
    }
    out.push(resolved);
    // Decoded one escape run at a time: one malformed escape must not hide the others.
    const next = p.replace(/(?:%[0-9a-f]{2})+/gi, (m) => {
      try {
        return decodeURIComponent(m);
      } catch {
        return m.replace(/%([0-7][0-9a-f])/gi, (_x, h: string) => String.fromCharCode(parseInt(h, 16)));
      }
    });
    if (next === p) break;
    p = next;
  }
  return out;
}

/** The path of an address, plus the route of a hash-routed application ("#/admin", "#!/admin"). */
function pathsOf(url: URL): string[] {
  const hash = /^#!?(\/.*)$/.exec(url.hash)?.[1]?.replace(/[?#].*$/, '');
  return hash ? [url.pathname, hash] : [url.pathname];
}

/** The excluded path an address falls under, if any. Every plausible reading of the path counts. */
export function excludedBy(url: URL, excluded: readonly string[]): string | undefined {
  const readings = pathsOf(url).flatMap(pathReadings);
  return excluded.find((rule) => {
    const want = pathReadings(rule).at(-1)!;
    return readings.some((have) => want.length <= have.length && want.every((w, i) => w === '*' || w === have[i]));
  });
}

const VERB = '(?:log[-_]?(?:out|off)|sign[-_]?(?:out|off)|delete|destroy|remove|unsubscribe|deactivate|purge|revoke)';
const VERB_RE = new RegExp(`^${VERB}(?:[-_](?:account|user|item|project|post|comment|all|me|now))?(?:\\.[a-z]{2,5})?$`);

/** Whether opening this address probably changes something (sign-out and deletion links). Such a navigation counts as `mutate`. */
export function changesStateWhenOpened(url: URL): boolean {
  if (pathsOf(url).flatMap(pathReadings).some((segments) => segments.some((s) => VERB_RE.test(s)))) return true;
  const queries = [url.search, /\?.*$/.exec(url.hash)?.[0] ?? ''];
  return queries.some((q) => [...new URLSearchParams(q)].some(([k, v]) => VERB_RE.test(k.toLowerCase()) || VERB_RE.test(v.toLowerCase())));
}

export interface ScopeRequest {
  url: string;
  action: ScopeAction;
  /** Local name of the account the page is signed in as, when the caller knows it. */
  accountRef?: string;
  /** The address that was opened, when `url` is where the browser ended up. */
  redirectedFrom?: string;
}

export type ScopeDecision = { ok: true; projectId: string; environmentId: string; action: ScopeAction } | (ScopeRefusal & { projectId?: string; environmentId?: string });

export const CHANGES_NOT_ALLOWED = 'This may change data on the site. The owner has to allow changes for this run.';

/**
 * One decision for one address and action. `granted` is what the owner approved
 * for this run; without `mutate` in it, a consequential action is refused with
 * AUTHORIZATION_REQUIRED even where the environment allows it. `ok.action` is
 * the action as judged: opening a sign-out link is `mutate`, not `navigate`.
 */
export function decideScope(profiles: readonly ProjectProfile[], req: ScopeRequest, granted: readonly ScopeAction[] = []): ScopeDecision {
  const page = resolvePage(profiles, req.url);
  let from: PageResolution | undefined;
  if (req.redirectedFrom !== undefined) {
    from = resolvePage(profiles, req.redirectedFrom);
    if (!from.ok) return refuse('REDIRECT_OUT_OF_SCOPE', `The page was opened from an address outside the project. ${from.reason}`);
    if (!page.ok) return refuse('REDIRECT_OUT_OF_SCOPE', `The page redirected out of "${from.project.config.name}". ${page.reason}`);
    if (page.project.id !== from.project.id || page.environment.id !== from.environment.id) {
      return refuse('REDIRECT_OUT_OF_SCOPE', `The page redirected from "${from.project.config.name}" (${from.environment.label}) to "${page.project.config.name}" (${page.environment.label}).`);
    }
  }
  if (!page.ok) return page;
  const { project, environment, url } = page;
  const where = { projectId: project.id, environmentId: environment.id };
  const no = (code: ScopeRefusalCode, reason: string) => ({ ...refuse(code, reason), ...where });
  if (req.accountRef !== undefined) {
    const account = checkAccount(profiles, project.id, req.accountRef);
    if (account) return { ...account, ...where };
  }
  const excluded = excludedBy(url, environment.excludedPaths);
  if (excluded) return no('EXCLUDED_PATH', `The page is under ${excluded}, which this environment excludes.`);
  const action: ScopeAction = req.action === 'navigate' && changesStateWhenOpened(url) ? 'mutate' : req.action;
  if (!environment.allow.includes(action)) {
    return no('ACTION_NOT_ALLOWED', action !== req.action ? `Opening this address may change something on the site, and ${environment.label} does not allow changes.` : `${environment.label} does not allow "${action}".`);
  }
  if (action === 'mutate' && !granted.includes('mutate')) return no('AUTHORIZATION_REQUIRED', CHANGES_NOT_ALLOWED);
  return { ok: true, ...where, action };
}

const accountsOf = (c: ProjectConfig) => c.roles.map((r) => r.accountRef).filter((a): a is string => a !== undefined);

/** Why an account may not be used in a project, or undefined. */
export function checkAccount(profiles: readonly ProjectProfile[], projectId: string, accountRef: string): ScopeRefusal | undefined {
  const owners = profiles.filter((p) => p.active && accountsOf(p.config).includes(accountRef));
  if (owners.length > 1) return refuse('AMBIGUOUS_ACCOUNT', 'This test account is configured in more than one project.');
  if (owners[0]?.id !== projectId) return refuse('ACCOUNT_MISMATCH', 'This account is not a test account of the project.');
  return undefined;
}

export type RepositoryResolution = { ok: true; repository: string } | ScopeRefusal;

/** The repository a project files into: only from the owner's mapping, and only when no other active project has it. */
export function resolveRepository(profiles: readonly ProjectProfile[], projectId: string): RepositoryResolution {
  const repository = profiles.find((p) => p.id === projectId && p.active)?.config.repository;
  if (!repository) return refuse('NO_DESTINATION', 'This project has no repository, or is not active.');
  const sharing = profiles.filter((p) => p.active && p.config.repository?.toLowerCase() === repository.toLowerCase());
  if (sharing.length > 1) return refuse('AMBIGUOUS_REPOSITORY', `${repository} is configured in more than one project.`);
  return { ok: true, repository };
}
