/** Capability runs over the synthetic projects (#370): real project service, item runs and findings; a fake page. */
import { CapabilityRuns, type CapabilityRunsDeps } from '../src/capabilities/CapabilityRuns';
import { quickSmoke, type SmokeDeps } from '../src/capabilities/quickSmoke';
import { CapabilityStore } from '../src/capabilities/store';
import type { CapabilityRunView } from '../src/capabilities/types';
import type { RuntimeCheckResult } from '../src/qa/runtime/runCheck';
import type { RuntimeSample } from '../src/qa/runtime/contract';
import { MemoryRecoveryRepository } from '../src/recovery';
import { AgentError, type ActionResult } from '../src/shared/types/results';
import { setup, type ProjectName } from './projectFixtures';

export function memoryArea() {
  const data = new Map<string, string>();
  return {
    data,
    get: async (key: string) => (data.has(key) ? { [key]: JSON.parse(data.get(key)!) as unknown } : {}),
    set: async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) data.set(k, JSON.stringify(v));
    },
  };
}

const sample = (failed: string[], observedAt: number): RuntimeSample => ({
  label: 'lab observation', build: 'not stated', route: '/', profile: { name: 'warm', how: 'synthetic' }, viewport: { width: 800, height: 600 }, window: { fromMs: 0, toMs: 3_000 },
  observedAt, hidden: false, reducedMotion: false, sources: [], values: [], missing: [], steps: [], contributors: [],
  assets: { seen: 5, cached: 0, failed: failed.map((path) => ({ kind: 'script', path, external: false })) },
  errors: [], targets: [], images: [], videos: [], contextEvents: [], fonts: [],
});

export interface PageFake {
  status?: number;
  /** Files that do not load. */
  failed?: string[];
  /** Thrown instead of an answer, one per visit. */
  errors?: AgentError[];
  /** Held until the test lets it go. */
  gate?: Promise<void>;
}

export type World = Awaited<ReturnType<typeof world>>;

export async function world(options: Partial<CapabilityRunsDeps> = {}) {
  const base = await setup();
  const pages: Record<string, PageFake> = {};
  const visits: string[] = [];
  const views: CapabilityRunView[] = [];
  const alarms: (number | undefined)[] = [];
  const area = memoryArea();
  const repo = new MemoryRecoveryRepository();
  const page = (tabId: number) => pages[new URL(base.tabs.tabs.get(tabId)!.url).pathname] ?? {};

  const smoke: SmokeDeps = {
    // Stands in for BrowserController: asks the real project guard, then loads.
    execute: async (action, run) => {
      const { tabId, url } = action as { tabId: number; url: string };
      const result = (error?: AgentError) => ({ success: !error, action, ...(error && { error: error.toActionError() }) }) as ActionResult;
      const current = base.tabs.tabs.get(tabId);
      if (!current) return result(new AgentError('TAB_NOT_FOUND', 'No such tab.'));
      const refusal = await base.service.check({ phase: 'commit', action, tab: current, url, run });
      if (refusal) return result(refusal);
      visits.push(url);
      base.tabs.tabs.set(tabId, { ...current, url });
      return result(page(tabId).errors?.shift());
    },
    authorize: (req) => base.service.authorize(req),
    tabUrl: async (id) => base.tabs.tabs.get(id)!.url,
    pageStatus: async (id) => ({ kind: 'ok', status: page(id).status ?? 200 }),
    check: async ({ tabId, signal }): Promise<RuntimeCheckResult> => {
      const p = page(tabId);
      if (p.gate) await Promise.race([p.gate, new Promise((r) => signal?.addEventListener('abort', r))]);
      base.clock.now += 4_000;
      return { status: 'complete', sample: sample(p.failed ?? [], base.clock.now), agent: { totalMs: 4_000 } };
    },
  };
  let worker = 0;
  /** A new instance over the same storage: a restarted worker. */
  const create = (over: Partial<CapabilityRunsDeps> = {}) =>
    new CapabilityRuns({
      projects: base.service, capabilities: [quickSmoke(smoke)], store: new CapabilityStore(area), repo, holder: `sw_${++worker}`, browserSession: async () => 'bs_1',
      emit: (v) => views.push(v), wakeAt: (at) => alarms.push(at), now: () => base.clock.now,
      runOptions: { random: () => 0, sleep: async (ms) => void (base.clock.now += ms) }, ...options, ...over,
    });
  const runs = create();
  const site = (n: ProjectName, path = '/') => `https://${n}.example.test${path}`;
  const review = async (paths: string[] = ['/'], n: ProjectName = 'alpha', settings: unknown = { watchSeconds: 2 }, on = runs) => {
    const r = await on.review({ capability: 'quick_smoke', projectId: base.ids[n], environmentId: 'production', startUrls: paths.map((p) => site(n, p)), settings });
    base.clock.now += 1;
    return { ref: { planId: r.preview.plan.id, digest: r.preview.plan.digest }, ...r };
  };
  const get = async (planId: string, on = runs) => (await on.overview()).runs.find((r) => r.planId === planId)!;
  const until = async (planId: string, done: (v: CapabilityRunView) => boolean, on = runs) => {
    for (let i = 0; i < 300; i++) {
      const v = await get(planId, on);
      if (v && done(v)) return v;
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error(`The run did not get there: ${JSON.stringify(await get(planId, on))}`);
  };
  return { ...base, pages, visits, views, alarms, area, recovery: repo, runs, create, smoke, site, review, get, until };
}
export const over = (v: CapabilityRunView): boolean => v.status === 'finished' || v.status === 'stopped';
