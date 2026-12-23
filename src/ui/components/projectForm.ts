/** Text form of a project configuration (#344): one entry per line. Reads and writes text only; the background validates. */
import type { AccountMark, EnvironmentKind, ProjectConfig, RunLimits, ScopeAction } from '../../projects/types';

export interface EnvironmentForm { id: string; label: string; kind: EnvironmentKind; sites: string; excluded: string; allow: ScopeAction[] }
export interface ProjectForm {
  name: string;
  environments: EnvironmentForm[];
  repository: string;
  roles: string;
  /** By local account name: renaming the account in the text drops what was remembered for it. */
  signedIn: Record<string, Partial<AccountMark>>;
  worksheets: string;
  icp: string;
  limits: Record<keyof RunLimits, string>;
}

const SUBDOMAINS = '+subdomains';
const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);
const cells = (s: string) => s.split('|').map((x) => x.trim());

export const newEnvironment = (n: number): EnvironmentForm => ({ id: n ? `env-${n + 1}` : 'production', label: n ? `Environment ${n + 1}` : 'Production', kind: 'production', sites: '', excluded: '', allow: ['observe', 'navigate', 'capture'] });
export const emptyForm = (): ProjectForm => ({ name: '', environments: [newEnvironment(0)], repository: '', roles: '', signedIn: {}, worksheets: '', icp: '', limits: { maxPages: '25', maxActions: '200', maxMinutes: '30', maxModelCalls: '50' } });

export function toForm(c: ProjectConfig): ProjectForm {
  const { maxPages, maxActions, maxMinutes, maxModelCalls } = c.limits;
  return {
    name: c.name,
    environments: c.environments.map((e) => ({ id: e.id, label: e.label, kind: e.kind, sites: e.sites.map((s) => (s.includeSubdomains ? `${s.origin} ${SUBDOMAINS}` : s.origin)).join('\n'), excluded: e.excludedPaths.join('\n'), allow: e.allow })),
    repository: c.repository ?? '',
    roles: c.roles.map((r) => [r.id, r.label, ...(r.accountRef ? [r.accountRef] : [])].join(' | ')).join('\n'),
    signedIn: Object.fromEntries(c.roles.flatMap((r) => (r.accountRef && r.signedIn ? [[r.accountRef, r.signedIn]] : []))),
    worksheets: c.worksheets.map((w) => `${w.ref} | ${w.label}`).join('\n'),
    icp: c.icp.map((r) => `${r.id} | ${r.version}`).join('\n'),
    limits: { maxPages: String(maxPages), maxActions: String(maxActions), maxMinutes: String(maxMinutes), maxModelCalls: String(maxModelCalls) },
  };
}

/** Roles of the text field that name an account. */
export const accountRoles = (f: ProjectForm): { label: string; accountRef: string }[] => lines(f.roles).map(cells).flatMap(([id, label, accountRef]) => (accountRef ? [{ label: label || id!, accountRef }] : []));

/** What the form says, unchecked. */
export function fromForm(f: ProjectForm): unknown {
  // An empty limit is an error, not zero.
  const limit = (s: string) => (s.trim() ? Number(s) : null);
  return {
    name: f.name,
    environments: f.environments.map((e) => ({
      id: e.id,
      label: e.label,
      kind: e.kind,
      sites: lines(e.sites).map((l) => (l.endsWith(` ${SUBDOMAINS}`) ? { origin: l.slice(0, -SUBDOMAINS.length).trim(), includeSubdomains: true } : { origin: l })),
      excludedPaths: lines(e.excluded),
      allow: e.allow,
    })),
    ...(f.repository.trim() && { repository: f.repository.trim() }),
    roles: lines(f.roles).map(cells).map(([id, label, accountRef]) => {
      const { selector = '', mark } = (accountRef && Object.hasOwn(f.signedIn, accountRef) && f.signedIn[accountRef]) || {};
      return { id, label: label || id, ...(accountRef && { accountRef }), ...(selector.trim() && { signedIn: { selector: selector.trim(), ...(mark && { mark }) } }) };
    }),
    worksheets: lines(f.worksheets).map(cells).map(([ref, label]) => ({ ref, label: label || ref })),
    icp: lines(f.icp).map(cells).map(([id, version]) => ({ id, version })),
    limits: { maxPages: limit(f.limits.maxPages), maxActions: limit(f.limits.maxActions), maxMinutes: limit(f.limits.maxMinutes), maxModelCalls: limit(f.limits.maxModelCalls) },
  };
}
