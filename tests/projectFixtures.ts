/** Five synthetic projects (#344). Fictional names and example.test hosts only. */
import { ProjectService, type ProjectServiceDeps } from '../src/projects/ProjectService';
import { InMemoryProjectRepository } from '../src/projects/ProjectRepository';
import type { ModelFacts, ProjectConfig, ProjectProfile, ScopeAction } from '../src/projects/types';
import { validateConfig } from '../src/projects/validate';
import { FakeTabs, tab } from './integration/fakes';

export const NAMES = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'] as const;
export type ProjectName = (typeof NAMES)[number];

/** Production and staging on their own hosts, plus a second production domain. */
export function rawConfig(name: string, over: Record<string, unknown> = {}) {
  const base: ScopeAction[] = ['observe', 'navigate', 'capture'];
  return {
    name: `Synthetic ${name}`,
    environments: [
      { id: 'production', label: 'Production', kind: 'production', sites: [{ origin: `https://${name}.example.test` }, { origin: `https://${name}-shop.example.test` }], excludedPaths: ['/admin', '/users/*/edit'] },
      { id: 'staging', label: 'Staging', kind: 'staging', sites: [{ origin: `https://staging-${name}.example.test:8443` }], excludedPaths: [], allow: [...base, 'interact', 'mutate'] },
    ],
    roles: [{ id: 'editor', label: 'Editor', accountRef: `${name}-editor` }, { id: 'visitor', label: 'Visitor' }],
    icp: [{ id: 'buyers', version: 'v2-synthetic' }],
    repository: `synthetic-${name}/site`,
    worksheets: [{ ref: `${name}-findings`, label: 'Findings' }],
    limits: { maxPages: 3, maxActions: 6, maxMinutes: 10, maxModelCalls: 2 },
    ...over,
  };
}

export function config(name: string, over: Record<string, unknown> = {}): ProjectConfig {
  const v = validateConfig(rawConfig(name, over));
  if (!v.ok) throw new Error(JSON.stringify(v.problems));
  return v.config;
}

export const profile = (name: string, over: Partial<ProjectProfile> = {}, configOver: Record<string, unknown> = {}): ProjectProfile => ({ schemaVersion: 1, id: `prj_${name}`, revision: 1, active: true, config: config(name, configOver), createdAt: 1, updatedAt: 1, ...over });
export const FIVE = NAMES.map((n) => profile(n));

/** A service over five saved projects, with a tab per project on its production home page (tab 1 = alpha …). */
export async function setup(over: Partial<ProjectServiceDeps> = {}) {
  const repo = over.repo ?? new InMemoryProjectRepository();
  const tabs = new FakeTabs();
  tabs.tabs.clear();
  NAMES.forEach((n, i) => tabs.tabs.set(i + 1, tab({ id: i + 1, url: `https://${n}.example.test/`, active: i === 0 })));
  const clock = { now: 1_000_000 };
  const model: ModelFacts = { configured: true, origin: 'https://models.example.test', model: 'mock-model', textAllowed: true, screenshotsAllowed: false };
  const deps: ProjectServiceDeps = { repo, tabs, modelFacts: async () => ({ ...model }), now: () => clock.now, ...over };
  const service = new ProjectService(deps);
  const ids = {} as Record<ProjectName, string>;
  for (const n of NAMES) {
    clock.now += 1; // projects are listed by age
    ids[n] = (await service.save({ config: rawConfig(n), active: true })).id;
  }

  /** Previewed and approved; started when `tabId` is given. */
  const run = async (n: ProjectName, o: { env?: string; tabId?: number; actions?: ScopeAction[]; useModel?: boolean; limits?: object; roleId?: string } = {}) => {
    const env = o.env ?? 'production';
    const startUrls = [env === 'staging' ? `https://staging-${n}.example.test:8443/` : `https://${n}.example.test/`];
    const { plan } = await service.preview({ projectId: ids[n], environmentId: env, startUrls, ...(o.actions && { actions: o.actions }), ...(o.useModel && { useModel: true }), ...(o.limits && { limits: o.limits }), ...(o.roleId && { roleId: o.roleId }) });
    const ref = { planId: plan.id, digest: plan.digest };
    await service.approve(ref, plan.actions.includes('mutate'));
    if (o.tabId !== undefined) await service.start(ref, o.tabId);
    return ref;
  };
  /** Saves a changed configuration of a project. */
  const edit = async (n: ProjectName, over: Record<string, unknown>) => {
    const current = (await repo.listProfiles()).find((p) => p.id === ids[n])!;
    return service.save({ id: current.id, revision: current.revision, config: rawConfig(n, over), active: true });
  };
  return { repo, tabs, clock, model, deps, service, ids, run, edit };
}

/** The refusal code of a rejected call, or 'resolved'. */
export async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'resolved';
  } catch (e) {
    const err = e as { code?: string; details?: { scopeCode?: string } };
    return err.details?.scopeCode ?? err.code ?? String(e);
  }
}
