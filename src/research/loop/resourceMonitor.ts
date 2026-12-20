/**
 * Read-only resource monitor for the research loop (audit item 69).
 *
 * Owner decision 2026-12-19: no new Chrome permission (no `system.memory`).
 * It samples only what the extension can already read:
 *  - open tabs, how many are loading or discarded by Chrome, and how many of
 *    them are bound to research loops (chrome.tabs, "tabs" permission);
 *  - extension storage use (navigator.storage.estimate);
 *  - the JavaScript heap of the context it runs in, where Chrome exposes
 *    `performance.memory` (often absent in the service worker: then omitted);
 *  - event-loop lag in the worker (a zero-delay timer measured a few times);
 *  - the loop's own counters: project slots and queue, browser-action permits.
 *
 * Diagnostic only: it never pauses, opens, closes, discards or reloads
 * anything, and never calls a model. Sampling is event-driven (after engine
 * ticks and when the panel asks) and happens at most once per
 * `minIntervalMs` (default one minute); in between the last sample is returned.
 * A sample holds counts and sizes only: no URL, title, project name or ID.
 */
export interface TabFacts {
  id: number;
  status?: string;
  discarded?: boolean;
}

export interface HeapFacts {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

export interface ResourcePorts {
  /** Every open tab (chrome.tabs.query({})); only id, status and discarded are read. */
  listTabs: () => Promise<TabFacts[]>;
  /** Tab IDs bound to research loops (coordinator, researcher and session tabs). */
  loopTabIds?: () => Promise<ReadonlySet<number>>;
  storageEstimate?: () => Promise<{ usage?: number; quota?: number }>;
  heap?: () => HeapFacts | undefined;
  /** Project slots in use, queued loops and the limit. */
  admission?: () => Promise<{ active: number; queued: number; max: number }>;
  /** Browser-action permits of the chat limiter. */
  browserActions?: () => { actions: { active: number; waiting: number; limit: number; peak: number }; inspections: { active: number; waiting: number; limit: number; peak: number } };
  /** Measures one event-loop delay in ms (default: a zero-delay timer). */
  lagProbe?: () => Promise<number>;
  now?: () => number;
}

export interface ResourceSample {
  at: number;
  /** Why this sample was taken ("tick", "panel", …). */
  reason: string;
  tabs: { open: number; loading: number; discarded: number; loopBound: number; loopBoundDiscarded: number };
  storage?: { usageMB: number; quotaMB: number; percent: number };
  heap?: { usedMB: number; limitMB: number; percent: number };
  /** Worst of a few zero-delay timer measurements. */
  eventLoopLagMs?: number;
  projects?: { active: number; queued: number; max: number };
  browserActions?: { active: number; waiting: number; limit: number; peak: number; inspectionsActive: number; inspectionsWaiting: number; inspectionsLimit: number };
  /** Owner-facing notes (generic text, never a name or link). */
  notes: string[];
}

export const DEFAULT_RESOURCE_INTERVAL_MS = 60_000;
const LAG_PROBES = 3;
const mb = (b: number) => Math.round((b / 1_048_576) * 10) / 10;
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);

const timerLag = (now: () => number) => () =>
  new Promise<number>((resolve) => {
    const t0 = now();
    setTimeout(() => resolve(Math.max(0, now() - t0)), 0);
  });

export class ResourceMonitor {
  private last?: ResourceSample;
  private pending?: Promise<ResourceSample>;
  private readonly now: () => number;

  constructor(
    private readonly ports: ResourcePorts,
    private readonly minIntervalMs = DEFAULT_RESOURCE_INTERVAL_MS,
  ) {
    this.now = ports.now ?? Date.now;
  }

  latest(): ResourceSample | undefined {
    return this.last;
  }

  /** A fresh sample if the last one is older than the interval, else the last one. Never throws. */
  request(reason: string): Promise<ResourceSample> {
    if (this.last && this.now() - this.last.at < this.minIntervalMs) return Promise.resolve(this.last);
    this.pending ??= this.sample(reason).finally(() => (this.pending = undefined));
    return this.pending;
  }

  private async sample(reason: string): Promise<ResourceSample> {
    const p = this.ports;
    const safe = async <T>(f: (() => Promise<T>) | undefined): Promise<T | undefined> => {
      try {
        return f ? await f() : undefined;
      } catch {
        return undefined;
      }
    };
    const [tabs, bound, estimate, admission] = await Promise.all([safe(p.listTabs), safe(p.loopTabIds), safe(p.storageEstimate), safe(p.admission)]);
    const lags: number[] = [];
    const probe = p.lagProbe ?? timerLag(this.now);
    for (let i = 0; i < LAG_PROBES; i++) {
      const v = await safe(probe);
      if (v !== undefined) lags.push(v);
    }
    let heap: HeapFacts | undefined;
    try {
      heap = p.heap?.();
    } catch {
      heap = undefined;
    }
    let actions: ReturnType<NonNullable<ResourcePorts['browserActions']>> | undefined;
    try {
      actions = p.browserActions?.();
    } catch {
      actions = undefined;
    }
    const list = tabs ?? [];
    const boundTabs = bound ? list.filter((t) => bound.has(t.id)) : [];
    const s: ResourceSample = {
      at: this.now(),
      reason: reason.slice(0, 40),
      tabs: {
        open: list.length,
        loading: list.filter((t) => t.status === 'loading').length,
        discarded: list.filter((t) => t.discarded).length,
        loopBound: boundTabs.length,
        loopBoundDiscarded: boundTabs.filter((t) => t.discarded).length,
      },
      notes: [],
    };
    if (estimate?.quota) s.storage = { usageMB: mb(estimate.usage ?? 0), quotaMB: mb(estimate.quota), percent: pct(estimate.usage ?? 0, estimate.quota) };
    if (heap && heap.jsHeapSizeLimit > 0) s.heap = { usedMB: mb(heap.usedJSHeapSize), limitMB: mb(heap.jsHeapSizeLimit), percent: pct(heap.usedJSHeapSize, heap.jsHeapSizeLimit) };
    if (lags.length) s.eventLoopLagMs = Math.max(...lags);
    if (admission) s.projects = admission;
    if (actions) s.browserActions = { ...actions.actions, inspectionsActive: actions.inspections.active, inspectionsWaiting: actions.inspections.waiting, inspectionsLimit: actions.inspections.limit };
    if (s.tabs.loopBoundDiscarded) s.notes.push(`${s.tabs.loopBoundDiscarded} research tab(s) were discarded by Chrome to save memory; they reload when the loop next reads them.`);
    if (s.heap && s.heap.percent >= 80) s.notes.push('Memory use of the extension is high.');
    if (s.storage && s.storage.percent >= 80) s.notes.push('Extension storage is nearly full.');
    if (s.eventLoopLagMs !== undefined && s.eventLoopLagMs >= 250) s.notes.push('The background worker is responding slowly (heavy machine load).');
    if (s.projects && s.projects.queued) s.notes.push(`${s.projects.queued} project(s) queued, waiting for a free project slot.`);
    this.last = s;
    return s;
  }
}
