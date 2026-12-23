/** Checks and normalises a project configuration (#344). Unknown fields are errors, so a credential cannot be stored by accident. */
import { scrubSecrets } from '../security/credentials';
import { EMAIL_RE } from '../shared/privacy/redaction';
import { MARK_RE } from './account';
import { excludedBy, parseScopeUrl, sitesOverlap } from './scope';
import { ENVIRONMENT_KINDS, SCOPE_ACTIONS, type AccountMark, type EnvironmentKind, type ProjectConfig, type ProjectEnvironment, type ProjectProblem, type ProjectProfile, type ProjectSite, type RunLimits, type ScopeAction } from './types';

export const DEFAULT_ALLOW: Record<EnvironmentKind, readonly ScopeAction[]> = {
  production: ['observe', 'navigate', 'capture'],
  staging: ['observe', 'navigate', 'capture', 'interact'],
  test: ['observe', 'navigate', 'capture', 'interact'],
};
export const DEFAULT_LIMITS: RunLimits = { maxPages: 25, maxActions: 200, maxMinutes: 30, maxModelCalls: 50 };
/** [least, most] per limit. */
export const LIMIT_BOUNDS: Record<keyof RunLimits, readonly [number, number]> = { maxPages: [1, 500], maxActions: [1, 5_000], maxMinutes: [1, 480], maxModelCalls: [0, 2_000] };
export const MAX_PROJECTS = 50;

/** Short lower-case local name. Too short and too plain for a spreadsheet id, and no e-mail address fits. */
export const REF_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
/** Hosts whose subdomains belong to different owners. Not complete: the browser's public suffix list is not available here. */
const SHARED_SUFFIX = /^(?:(?:co|com|org|net|gov|ac|edu)\.[a-z]{2}|github\.io|gitlab\.io|pages\.dev|workers\.dev|vercel\.app|netlify\.app|web\.app|firebaseapp\.com|herokuapp\.com|azurewebsites\.net|cloudfront\.net|appspot\.com|onrender\.com|fly\.dev|blogspot\.com)$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

class Problems {
  readonly list: ProjectProblem[] = [];
  add(path: string, message: string): void {
    this.list.push({ path, message });
  }
  object(path: string, v: unknown, keys: readonly string[]): Obj {
    if (!isObj(v)) {
      this.add(path, 'Must be an object.');
      return {};
    }
    // The name of an unknown field is not repeated: it could itself be private.
    if (Object.keys(v).some((k) => !keys.includes(k))) this.add(path, `Has a field that is not part of a project. Known fields: ${keys.join(', ')}. Credentials are never stored in a project.`);
    return v;
  }
  items(path: string, v: unknown, max: number, min = 0): unknown[] {
    const list = v === undefined ? [] : v;
    if (!Array.isArray(list)) {
      this.add(path, 'Must be a list.');
      return [];
    }
    if (list.length < min) this.add(path, `Add at least ${min}.`);
    if (list.length > max) this.add(path, `At most ${max}.`);
    return list.slice(0, max);
  }
  text(path: string, v: unknown, max: number): string {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s || s.length > max) this.add(path, `Must be 1–${max} characters.`);
    else if (scrubSecrets(s) !== s) this.add(path, 'Looks like it contains a secret.');
    else if (s.search(EMAIL_RE) >= 0) this.add(path, 'Use a name, not an e-mail address.');
    return s;
  }
  ref(path: string, v: unknown): string {
    if (typeof v === 'string' && REF_RE.test(v) && scrubSecrets(v) === v) return v;
    this.add(path, 'Must be a short local name: lower-case letters, digits, ".", "_" or "-" (at most 40).');
    return '';
  }
  /** Opaque text, kept exactly as given. "|" separates fields in the panel. */
  token(path: string, v: unknown): string {
    if (typeof v === 'string' && /^[!-{}~]{1,128}$/.test(v) && scrubSecrets(v) === v) return v;
    this.add(path, 'Must be the version text exactly as shown for the profile (1–128 characters, no spaces or "|").');
    return '';
  }
  integer(path: string, v: unknown, [min, max]: readonly [number, number]): number {
    if (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max) return v;
    this.add(path, `Must be a whole number from ${min} to ${max}.`);
    return min;
  }
  unique(path: string, values: readonly string[], what: string): void {
    if (new Set(values.map((v) => v.toLowerCase())).size !== values.length) this.add(path, `Each ${what} may appear once.`);
  }
}

function site(p: Problems, path: string, raw: unknown): ProjectSite | undefined {
  const v = p.object(path, raw, ['origin', 'includeSubdomains']);
  if (typeof v.origin === 'string' && /[^\x20-\x7e]/.test(v.origin)) {
    p.add(path, 'Write the host in its ASCII ("xn--") form, so look-alike letters are visible.');
    return undefined;
  }
  const parsed = parseScopeUrl(v.origin);
  if (!parsed.ok) {
    p.add(path, parsed.reason);
    return undefined;
  }
  const { url } = parsed;
  if (url.pathname !== '/' || url.search || url.hash) {
    p.add(path, 'Give the site only, for example https://www.example.test. Use excluded paths to leave pages out.');
    return undefined;
  }
  if (v.includeSubdomains !== undefined && typeof v.includeSubdomains !== 'boolean') p.add(path, 'includeSubdomains must be true or false.');
  if (v.includeSubdomains !== true) return { origin: url.origin };
  const host = url.hostname;
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[') || SHARED_SUFFIX.test(host)) {
    p.add(path, `Subdomains of ${host} can belong to other owners. List each host.`);
    return undefined;
  }
  return { origin: url.origin, includeSubdomains: true };
}

function actions(p: Problems, path: string, raw: unknown, kind: EnvironmentKind): ScopeAction[] {
  if (raw === undefined) return [...DEFAULT_ALLOW[kind]];
  const given = p.items(path, raw, 20);
  if (given.some((a) => !SCOPE_ACTIONS.includes(a as ScopeAction))) p.add(path, `Known actions: ${SCOPE_ACTIONS.join(', ')}.`);
  if (!given.includes('observe')) p.add(path, '"observe" is always needed.');
  return SCOPE_ACTIONS.filter((a) => given.includes(a));
}

function environment(p: Problems, path: string, raw: unknown): ProjectEnvironment {
  const v = p.object(path, raw, ['id', 'label', 'kind', 'sites', 'excludedPaths', 'allow']);
  // An unknown kind is judged as production, the strictest.
  const kind = ENVIRONMENT_KINDS.includes(v.kind as EnvironmentKind) ? (v.kind as EnvironmentKind) : 'production';
  if (v.kind !== kind) p.add(`${path}.kind`, `Must be one of ${ENVIRONMENT_KINDS.join(', ')}.`);
  const excludedPaths = p.items(`${path}.excludedPaths`, v.excludedPaths, 100).map((x, i) => {
    const s = typeof x === 'string' ? x.trim() : '';
    if (!/^\/[^\s?#\\]{1,300}$/.test(s) || /^\/+$/.test(s)) p.add(`${path}.excludedPaths[${i}]`, 'Must be a path such as /admin or /users/*/edit.');
    else if (!excludedBy(new URL(s, 'https://example.test'), [s])) p.add(`${path}.excludedPaths[${i}]`, 'This path would not exclude itself. Write it without escapes or dot segments.');
    return s;
  });
  return {
    id: p.ref(`${path}.id`, v.id),
    label: p.text(`${path}.label`, v.label, 60),
    kind,
    sites: p.items(`${path}.sites`, v.sites, 20, 1).flatMap((s, i) => site(p, `${path}.sites[${i}]`, s) ?? []),
    excludedPaths: [...new Set(excludedPaths)],
    allow: actions(p, `${path}.allow`, v.allow, kind),
  };
}

export function readLimits(raw: unknown, ceiling?: RunLimits): { limits: RunLimits; problems: ProjectProblem[] } {
  const p = new Problems();
  const keys = Object.keys(LIMIT_BOUNDS) as (keyof RunLimits)[];
  const v = p.object('limits', raw ?? {}, keys);
  const limits = { ...(ceiling ?? DEFAULT_LIMITS) };
  for (const k of keys) if (v[k] !== undefined) limits[k] = p.integer(`limits.${k}`, v[k], [LIMIT_BOUNDS[k][0], ceiling?.[k] ?? LIMIT_BOUNDS[k][1]]);
  return { limits, problems: p.list };
}

function signedIn(p: Problems, path: string, raw: unknown): AccountMark {
  const v = p.object(path, raw, ['selector', 'mark']);
  if (typeof v.mark !== 'string' || !MARK_RE.test(v.mark)) p.add(path, 'The account is not remembered yet. Open the site as this account and use "Remember the account".');
  return { selector: p.text(`${path}.selector`, v.selector, 200), mark: String(v.mark) };
}

/** The configuration as it would be stored, or every problem found. */
export function validateConfig(raw: unknown): { ok: true; config: ProjectConfig } | { ok: false; problems: ProjectProblem[] } {
  const p = new Problems();
  const v = p.object('project', raw, ['name', 'environments', 'roles', 'icp', 'repository', 'worksheets', 'limits']);
  const name = p.text('name', v.name, 80);
  const environments = p.items('environments', v.environments, 10, 1).map((e, i) => environment(p, `environments[${i}]`, e));
  p.unique('environments', environments.map((e) => e.id), 'environment id');
  const sites = environments.flatMap((e) => e.sites);
  sites.forEach((s, i) => {
    const other = sites.slice(0, i).find((o) => sitesOverlap(o, s));
    if (other) p.add('environments', `${s.origin} overlaps ${other.origin}. Each page must belong to one environment.`);
  });
  const roles = p.items('roles', v.roles, 20).map((r, i) => {
    const o = p.object(`roles[${i}]`, r, ['id', 'label', 'accountRef', 'signedIn']);
    if (o.signedIn !== undefined && o.accountRef === undefined) p.add(`roles[${i}].signedIn`, 'Give the test account a local name first.');
    return { id: p.ref(`roles[${i}].id`, o.id), label: p.text(`roles[${i}].label`, o.label, 60), ...(o.accountRef !== undefined && { accountRef: p.ref(`roles[${i}].accountRef`, o.accountRef) }), ...(o.signedIn !== undefined && { signedIn: signedIn(p, `roles[${i}].signedIn`, o.signedIn) }) };
  });
  p.unique('roles', roles.map((r) => r.id), 'role');
  p.unique('roles', roles.flatMap((r) => r.accountRef ?? []), 'account');
  const icp = p.items('icp', v.icp, 10).map((r, i) => {
    const o = p.object(`icp[${i}]`, r, ['id', 'version']);
    return { id: p.ref(`icp[${i}].id`, o.id), version: p.token(`icp[${i}].version`, o.version) };
  });
  p.unique('icp', icp.map((r) => r.id), 'customer profile');
  const worksheets = p.items('worksheets', v.worksheets, 10).map((r, i) => {
    const o = p.object(`worksheets[${i}]`, r, ['ref', 'label']);
    return { ref: p.ref(`worksheets[${i}].ref`, o.ref), label: p.text(`worksheets[${i}].label`, o.label, 60) };
  });
  p.unique('worksheets', worksheets.map((w) => w.ref), 'worksheet');
  if (v.repository !== undefined && (typeof v.repository !== 'string' || !REPO_RE.test(v.repository) || /\/\.{1,2}$/.test(v.repository))) p.add('repository', 'Must be owner/name.');
  const { limits, problems } = readLimits(v.limits);
  p.list.push(...problems);
  if (p.list.length) return { ok: false, problems: p.list };
  return { ok: true, config: { name, environments, roles, icp, ...(v.repository !== undefined && { repository: v.repository as string }), worksheets, limits } };
}

/** What stops this configuration from being active next to the other active projects. */
export function findConflicts(id: string | undefined, config: ProjectConfig, profiles: readonly ProjectProfile[]): ProjectProblem[] {
  const out: ProjectProblem[] = [];
  const sites = (c: ProjectConfig) => c.environments.flatMap((e) => e.sites);
  for (const other of profiles) {
    if (other.id === id || !other.active) continue;
    const o = other.config;
    const clash = (path: string, what: string) => out.push({ path, message: `${what} is already used by "${o.name}".` });
    if (o.name.toLowerCase() === config.name.toLowerCase()) clash('name', 'This name');
    for (const s of sites(config)) if (sites(o).some((t) => sitesOverlap(s, t))) clash('environments', s.origin);
    if (config.repository && o.repository?.toLowerCase() === config.repository.toLowerCase()) clash('repository', 'This repository');
    for (const r of config.roles) if (r.accountRef && o.roles.some((x) => x.accountRef === r.accountRef)) clash('roles', `Account "${r.accountRef}"`);
    for (const w of config.worksheets) if (o.worksheets.some((x) => x.ref === w.ref)) clash('worksheets', `Worksheet "${w.ref}"`);
  }
  return out;
}
