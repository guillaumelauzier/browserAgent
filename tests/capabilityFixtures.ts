/** Capability runs over the synthetic projects (#370): real project service, item runs and findings; a fake page. */
import { CapabilityRuns, type BackgroundTabs, type CapabilityRunsDeps } from '../src/capabilities/CapabilityRuns';
import { quickSmoke, type SmokeDeps } from '../src/capabilities/quickSmoke';
import { uxAudit, type AuditDeps } from '../src/capabilities/uxAudit';
import { siteMap, type SiteMapDeps } from '../src/capabilities/siteMap';
import { MapStore } from '../src/qa/discovery/MapStore';
import { CapabilityStore } from '../src/capabilities/store';
import type { AnyCapability, CapabilityRunView } from '../src/capabilities/types';
import type { A11yResult, FrameSeen } from '../src/qa/a11y/types';
import { IndexedDbBaselines } from '../src/qa/visual/baselines';
import { PictureReview } from '../src/qa/visual/PictureReview';
import type { PageMeasure } from '../src/qa/visual/types';
import { createRun, type QaRun } from '../src/qa/report/run';
import type { RuntimeCheckResult } from '../src/qa/runtime/runCheck';
import type { RuntimeSample } from '../src/qa/runtime/contract';
import { MemoryRecoveryRepository } from '../src/recovery';
import { AgentError, type ActionResult } from '../src/shared/types/results';
import { encodePng, fill, nodePixels } from './e2e/fixtures/qa-visual/png';
import { rawConfig, setup, type ProjectName } from './projectFixtures';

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

const sample = (failed: string[], observedAt: number, build: string): RuntimeSample => ({
  label: 'lab observation', build, route: '/', profile: { name: 'warm', how: 'synthetic' }, viewport: { width: 800, height: 600 }, window: { fromMs: 0, toMs: 3_000 },
  observedAt, hidden: false, reducedMotion: false, sources: [], values: [], missing: [], steps: [], contributors: [],
  assets: { seen: 5, cached: 0, failed: failed.map((path) => ({ kind: 'script', path, external: false })) },
  errors: [], targets: [], images: [], pictures: [], videos: [], contextEvents: [], fonts: [],
});

export interface PageFake {
  status?: number;
  /** How long its picture takes in each load, in ms; the last one repeats. */
  pictureMs?: number[];
  /** Files that do not load. */
  failed?: string[];
  /** Thrown instead of an answer, one per visit. */
  errors?: AgentError[];
  /** Held until the test lets it go. */
  gate?: Promise<void>;
  layout?: Partial<PageMeasure>;
  access?: Partial<A11yResult>[];
  frames?: FrameSeen[];
  /** Colour of the picture. Default: white. */
  colour?: [number, number, number];
  /** For the site map: addresses the page links to, and where it redirects. */
  links?: string[];
  to?: string;
  /** Runs while the layout is measured. */
  during?: () => unknown;
}

const measured = (over: Partial<PageMeasure> = {}): PageMeasure => ({
  url: '', documentId: 'd1', viewport: { width: 800, height: 600, dpr: 1, clientWidth: 800 }, scroll: { x: 0, y: 0, maxY: 0 }, contentWidth: 800,
  clipsX: false, rtl: false, locale: 'en', browser: 'Chrome 140', colorScheme: 'light', reducedMotion: false, fontsReady: true, modalOpen: false,
  elements: [{ selector: '#buy', kind: 'control', role: 'button', name: 'Buy', rect: { x: 20, y: 20, width: 80, height: 30 }, hit: { tested: 9, blocked: 0, centre: false } }],
  wide: [], truncated: 0, textOverlaps: [], bars: [], dialogs: [], anchors: [], shift: { supported: true, score: 0, sources: [], windowMs: 0 }, masks: [], maskProblems: [], frames: 0, ...over,
});

export type World = Awaited<ReturnType<typeof world>>;

/** `more`: features next to the ones for pages. */
export async function world(options: Partial<CapabilityRunsDeps> = {}, more: readonly AnyCapability[] = []) {
  /** What the page shows as the signed-in account. Only roles that remember one look at it. */
  const account: { shown?: string } = {};
  const base = await setup({ readAccount: async () => (account.shown === undefined ? { matches: 0 } : { matches: 1, text: account.shown }), accountWaitMs: 0 });
  const pages: Record<string, PageFake> = {};
  const visits: string[] = [];
  /** Loads without the browser's stored files; also in `visits`. */
  const reloads: string[] = [];
  const views: CapabilityRunView[] = [];
  const alarms: (number | undefined)[] = [];
  const area = memoryArea();
  const repo = new MemoryRecoveryRepository();
  const page = (tabId: number) => pages[new URL(base.tabs.tabs.get(tabId)!.url).pathname] ?? {};

  const smoke: SmokeDeps = {
    // Stands in for BrowserController: asks the real project guard, then loads.
    execute: async (action, run) => {
      const { tabId, url = base.tabs.tabs.get(tabId)?.url ?? '' } = action as { tabId: number; url?: string };
      const result = (error?: AgentError) => ({ success: !error, action, ...(error && { error: error.toActionError() }) }) as ActionResult;
      const current = base.tabs.tabs.get(tabId);
      if (!current) return result(new AgentError('TAB_NOT_FOUND', 'No such tab.'));
      const refusal = await base.service.check({ phase: 'commit', action, tab: current, url, run });
      if (refusal) return result(refusal);
      visits.push(url);
      if (action.type === 'reload' && action.bypassCache) reloads.push(url);
      base.tabs.tabs.set(tabId, { ...current, url });
      return result(page(tabId).errors?.shift());
    },
    authorize: (req) => base.service.authorize(req),
    tabUrl: async (id) => base.tabs.tabs.get(id)!.url,
    pageStatus: async (id) => ({ kind: 'ok', status: page(id).status ?? 200 }),
    check: async ({ tabId, build, signal }): Promise<RuntimeCheckResult> => {
      const p = page(tabId);
      if (p.gate) await Promise.race([p.gate, new Promise((r) => signal?.addEventListener('abort', r))]);
      base.clock.now += 4_000;
      const taken = p.pictureMs && (p.pictureMs.length > 1 ? p.pictureMs.shift()! : p.pictureMs[0]!);
      const pictures = taken === undefined ? [] : [{ asset: { kind: 'image', path: '/hero.jpg', external: false }, ms: taken }];
      return { status: 'complete', sample: { ...sample(p.failed ?? [], base.clock.now, build), pictures }, agent: { totalMs: 4_000 } };
    },
  };
  /** What is read next to each page. Unset: the owner did not say where the build is shown. */
  const shows: Pick<SmokeDeps, 'conditions'> = {};
  smoke.conditions = async (at) => shows.conditions?.(at);
  const url = (id: number) => base.tabs.tabs.get(id)!.url;
  const scanned: { url: string; frames: string[] }[] = [];
  const domains = { blocked: new Set<string>() };
  const pictures = new IndexedDbBaselines(undefined, `pictures-${crypto.randomUUID()}`);
  let shots = 0;
  const audit: AuditDeps = {
    ...smoke,
    pictures: { pixels: nodePixels, baselines: pictures },
    mayRead: async ({ run, tabId, url: address }) => {
      const tab = base.tabs.tabs.get(tabId)!;
      return base.service.check({ phase: 'commit', action: { type: 'snapshot', tabId }, tab, url: tab.url, ...(address !== tab.url && { frameUrl: address }), run });
    },
    domainAllowed: async (u) => !domains.blocked.has(new URL(u).hostname),
    visual: (tabId, run) => ({
      // Stands in for the controller's screenshot, which asks the project guard.
      capture: async () => {
        const tab = base.tabs.tabs.get(tabId)!;
        const no = await base.service.check({ phase: 'commit', action: { type: 'screenshot', tabId }, tab, url: tab.url, run });
        if (no) throw no;
        shots++;
        const img = { width: 800, height: 600, data: new Uint8ClampedArray(800 * 600 * 4) };
        fill(img, { x: 0, y: 0, width: 800, height: 600 }, page(tabId).colour ?? [255, 255, 255]);
        return encodePng(img);
      },
      url: async () => url(tabId),
      measure: async () => {
        await page(tabId).during?.();
        return measured({ url: url(tabId).replace(/[?#].*$/, ''), ...page(tabId).layout });
      },
    }),
    a11y: {
      url: async (id) => url(id),
      frames: async (id) => page(id).frames ?? [],
      scan: async (id, { frames }) => {
        scanned.push({ url: url(id), frames });
        return {
          url: url(id).replace(/[?#].*$/, ''), viewport: { width: 800, height: 600, dpr: 1 }, colorScheme: 'light', reducedMotion: false, locale: 'en', notApplicable: [],
          present: { images: false, forms: false, dialogs: false, media: false, live: false }, focus: { stops: [], caveats: [] },
          results: (page(id).access ?? [{}]).map((r) => ({ checkId: 'a11y.name.control', outcome: 'pass', method: 'programmatic', message: 'Every control has a name.', observedAt: base.clock.now, ...r })),
        };
      },
    },
    now: () => base.clock.now,
  };
  const mapArea = { ...area, remove: async (key: string) => void area.data.delete(key) };
  const mapper: SiteMapDeps = {
    ...smoke, domainAllowed: audit.domainAllowed, maps: new MapStore(mapArea), now: () => base.clock.now, sleep: async (ms) => void (base.clock.now += ms),
    page: {
      fetchText: async () => undefined,
      probe: async (_id, u) => ({ kind: 'arrives', url: pages[new URL(u).pathname]?.to ? new URL(pages[new URL(u).pathname]!.to!, u).href : u }),
      read: async (id) => {
        const p = page(id);
        if (p.gate) await p.gate;
        return { url: url(id), lang: 'en', viewport: { width: 800, height: 600 }, states: [], hidden: 0, layout: 'plain', signIn: false, links: (p.links ?? []).map((l) => ({ href: new URL(l, url(id)).href, text: l })) };
      },
    },
  };
  /** Background tabs of the fake browser: ids are never used twice. */
  const session = memoryArea();
  const bg = { opened: [] as number[], closed: [] as number[], most: 0 };
  const background: BackgroundTabs = {
    ledger: session,
    open: async () => {
      const id = 100 + bg.opened.length;
      bg.opened.push(id);
      base.tabs.tabs.set(id, { ...base.tabs.tabs.get(1)!, id, url: 'about:blank', active: false });
      bg.most = Math.max(bg.most, bg.opened.length - bg.closed.length);
      return id;
    },
    close: async (id) => {
      if (!base.tabs.tabs.delete(id)) throw new AgentError('TAB_NOT_FOUND', 'No such tab.');
      bg.closed.push(id);
      await base.service.onTabRemoved(id);
    },
  };
  const pictureReview = new PictureReview({
    repo: pictures, now: () => base.clock.now,
    projects: async () => {
      const [{ keys }, { projects }] = await Promise.all([new CapabilityStore(area).read(), base.service.list()]);
      return new Map(projects.flatMap((p) => (keys[p.id] ? [[keys[p.id]!, { name: p.config.name, environments: new Map(p.config.environments.map((e) => [e.id, e.label])) }] as const] : [])));
    },
  });
  const reports: QaRun[] = [];
  const w: { failReports?: string } = {};
  let worker = 0;
  /** A new instance over the same storage: a restarted worker. */
  const create = (over: Partial<CapabilityRunsDeps> = {}) =>
    new CapabilityRuns({
      projects: base.service, capabilities: [quickSmoke(smoke), uxAudit(audit), siteMap(mapper), ...more], store: new CapabilityStore(area), repo, holder: `sw_${++worker}`, browserSession: async () => 'bs_1', forgetProjects: (keys) => pictureReview.forget(keys), background,
      saveReport: async (facts, snapshot, leftOut) => {
        if (w.failReports) throw new Error(w.failReports);
        const made = createRun(facts, snapshot, leftOut);
        if (!made.ok) throw new Error(made.reason);
        reports.push(made.value);
      },
      emit: (v) => views.push(v), wakeAt: (at) => alarms.push(at), now: () => base.clock.now,
      runOptions: { random: () => 0, sleep: async (ms) => void (base.clock.now += ms) }, ...options, ...over,
    });
  const runs = create();
  const site = (n: ProjectName, path = '/') => `https://${n}.example.test${path}`;
  const review = async (paths: string[] = ['/'], n: ProjectName = 'alpha', settings: unknown = { watchSeconds: 2 }, on = runs, capability = 'quick_smoke') => {
    const r = await on.review({ capability, projectId: base.ids[n], environmentId: 'production', startUrls: paths.map((p) => site(n, p)), settings });
    base.clock.now += 1;
    return { ref: { planId: r.preview.plan.id, digest: r.preview.plan.digest }, ...r };
  };
  /** Lets alpha's "editor" remember what is shown now. */
  const rememberEditor = async () => {
    const { mark } = await base.service.readAccount(base.ids.alpha, '#account', 1);
    await base.edit('alpha', { roles: [{ ...rawConfig('alpha').roles[0], signedIn: { selector: '#account', mark } }] });
  };
  const reviewAs = async (paths: string[], roleId: string) => {
    const r = await runs.review({ capability: 'quick_smoke', projectId: base.ids.alpha, environmentId: 'production', roleId, startUrls: paths.map((p) => site('alpha', p)), settings: { watchSeconds: 2 } });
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
  return Object.assign(w, { ...base, pictures: pictureReview, shots: () => shots, bg, background, session, pages, visits, reloads, views, alarms, area, recovery: repo, runs, create, smoke, audit, shows, scanned, domains, account, rememberEditor, reviewAs, reports, site, review, get, until });
}
export const over = (v: CapabilityRunView): boolean => v.status === 'finished' || v.status === 'stopped';
