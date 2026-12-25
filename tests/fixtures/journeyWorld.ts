/** Saved journeys (#349, #357) over the real project service, with a tiny synthetic notes site instead of a browser. */
import { JourneyService, type JourneyServiceDeps, type PageReading } from '../../src/qa/journeys/JourneyService';
import { MemoryJourneyStore, type JourneyLibrary, type StoredJourney } from '../../src/qa/journeys/store';
import type { JourneyDefinition } from '../../src/qa/journeys/types';
import type { FindingSnapshot } from '../../src/qa/findings/group';
import { newProjectKey } from '../../src/qa/findings/contract';
import type { RawRunFacts } from '../../src/qa/report/contract';
import type { BrowserAction } from '../../src/shared/types/actions';
import { AgentError, type ActionResult, type PageSnapshot, type ResolvedElement } from '../../src/shared/types/results';
import { setup } from '../projectFixtures';
import { tab } from '../integration/fakes';

export const SITE = 'https://staging-alpha.example.test:8443';

export const notes = (over: Partial<JourneyDefinition> = {}): JourneyDefinition => ({
  schemaVersion: 1,
  id: 'notes-create',
  name: 'Create a note',
  version: 1,
  role: 'Editor',
  start: '{{baseUrl}}/notes',
  preconditions: [{ kind: 'text', contains: 'Signed in as Editor' }],
  steps: [{ id: 'save', title: 'Save the note', action: { type: 'click', target: { role: 'button', name: 'Save' } }, expect: [{ kind: 'text', contains: 'Saved' }], budgetMs: 1_000 }],
  goal: { description: 'The note is stored.', checks: [{ kind: 'text', contains: 'Sample note' }], readBack: { via: 'reload' }, budgetMs: 1_000 },
  budgetMs: 60_000,
  teardown: [{ id: 'reset', action: { type: 'navigate', url: '{{baseUrl}}/reset' }, effect: 'mutates', expect: [{ kind: 'text', contains: 'Notes' }] }],
  resettable: true,
  ...over,
});

export class MemoryLibrary implements JourneyLibrary {
  readonly rows = new Map<string, StoredJourney>();
  async list() {
    return [...this.rows.values()].map((r) => structuredClone(r));
  }
  async get(key: string) {
    return structuredClone(this.rows.get(key));
  }
  async put(entry: StoredJourney) {
    this.rows.set(entry.key, structuredClone(entry));
  }
  async delete(key: string) {
    this.rows.delete(key);
  }
}

export async function journeyWorld(over: Partial<JourneyServiceDeps> = {}) {
  const p = await setup();
  const site = { build: 'build-41' as string | undefined, bug: undefined as 'save' | 'store' | undefined, signedIn: true, stored: false, resets: true, message: '', log: [] as string[] };
  /** Set to hold the next click until `release` is called. */
  const gate: { held?: Promise<void>; release: () => void } = { release: () => undefined };
  const hold = () => (gate.held = new Promise((r) => (gate.release = () => ((delete gate.held), r()))));
  const text = () => ['Notes', site.signedIn ? 'Signed in as Editor' : 'Please sign in', site.message, ...(site.stored ? ['Sample note'] : [])].join('\n');
  const execute = async (action: BrowserAction, options: Readonly<Record<string, unknown>> = {}): Promise<ActionResult> => {
    const done = (extra: Partial<ActionResult> = {}): ActionResult => ({ success: true, action, verification: { status: 'verified', evidence: [] }, timestamp: p.clock.now, durationMs: 0, ...extra });
    const id = action.tabId!;
    const at = p.tabs.tabs.get(id)!;
    if (action.type === 'snapshot') return done({ result: { url: at.url, title: 'Notes', truncated: 0, elements: [{ ref: 'e1', role: 'button', name: 'Save', tag: 'button', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 1, height: 1 } } satisfies ResolvedElement] } as unknown as PageSnapshot });
    if (action.type === 'inspectPage') return done({ result: { url: at.url, title: 'Notes', text: text(), textTruncated: false } });
    const run = options['projectRun'] as { planId: string; digest: string };
    const guard = await p.service.check({ phase: 'commit', action, tab: at, run, ...('url' in action && { url: action.url }) } as Parameters<typeof p.service.check>[0]);
    if (guard) return done({ success: false, error: guard.toActionError(), verification: { status: 'not_applicable', evidence: [] } });
    p.clock.now += 20;
    if (action.type === 'click') await gate.held;
    site.log.push(action.type === 'navigate' ? `open ${new URL(action.url).pathname}` : action.type);
    if (action.type === 'navigate' || action.type === 'reload') {
      if (action.type === 'navigate') at.url = action.url;
      site.message = '';
      if (at.url.endsWith('/reset') && site.resets) site.stored = false;
    }
    if (action.type === 'click' && site.bug !== 'save') {
      site.message = 'Saved. Sample note';
      if (site.bug !== 'store') site.stored = true;
    }
    return done({ ...(action.type === 'navigate' && { result: { url: action.url } }) });
  };
  const area: Record<string, unknown> = {};
  const library = new MemoryLibrary();
  const store = new MemoryJourneyStore();
  const reports: { facts: RawRunFacts; snapshot: FindingSnapshot; leftOut: number }[] = [];
  const keys = new Map<string, string>();
  const closed: number[] = [];
  const work: { other?: string } = {};
  const deps: JourneyServiceDeps = {
    projects: p.service,
    projectKey: async (id) => keys.get(id) ?? (keys.set(id, newProjectKey()), keys.get(id)!),
    library,
    store,
    area: { get: async (k) => ({ [k as string]: structuredClone(area[k as string]) }), set: async (v) => void Object.assign(area, structuredClone(v)) } as JourneyServiceDeps['area'],
    execute,
    getTab: async (id) => p.tabs.tabs.get(id),
    openTab: async () => {
      const id = 90 + closed.length;
      p.tabs.tabs.set(id, tab({ id, url: 'about:blank' }));
      return id;
    },
    closeTab: async (id) => {
      if (!p.tabs.tabs.delete(id)) throw new AgentError('TAB_NOT_FOUND', 'gone');
      closed.push(id);
    },
    readPage: async (): Promise<PageReading> => ({ viewport: { width: 1200, height: 800 }, locale: 'en-GB', ...(site.build && { build: site.build }) }),
    saveReport: async (facts, snapshot, leftOut) => void reports.push({ facts, snapshot, leftOut }),
    otherWork: () => work.other,
    cancelApprovals: () => undefined,
    now: () => p.clock.now,
    sleep: async (ms) => void (p.clock.now += ms),
    ...over,
  };
  const create = (more: Partial<JourneyServiceDeps> = {}) => new JourneyService({ ...deps, ...more });
  const service = create();
  const projectId = p.ids.alpha;
  const add = async (def = notes()) => {
    const r = await service.save(projectId, JSON.stringify(def));
    if (!r.ok) throw new Error(JSON.stringify(r.problems));
    return r.key;
  };
  const review = async (key: string, s = service) => s.review({ key, environmentId: 'staging', baseUrl: SITE });
  const refOf = (r: Awaited<ReturnType<typeof review>>) => ({ planId: r.preview.plan.id, digest: r.preview.plan.digest });
  const run = async (def = notes()) => {
    await service.start(refOf(await review(await add(def))), true);
    await service.idle();
    return (await service.state()).last!;
  };
  return { ...p, projects: p.service, site, gate, hold, area, library, store, reports, closed, work, create, service, projectId, add, review, refOf, run };
}
