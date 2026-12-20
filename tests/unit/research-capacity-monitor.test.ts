/**
 * Wave metrics ring buffer, read-only resource monitor (item 69), the
 * `loopCapacity` route, the diagnostics export field and the new scheduling
 * settings bounds. Synthetic data only.
 */
import { describe, expect, it, vi } from 'vitest';
import { WaveMetricsStore, admissionSample, deriveWaveSamples, summarize, WAVE_METRICS_KEY, type MetricSample } from '../../src/research/loop/waveMetrics';
import { ResourceMonitor } from '../../src/research/loop/resourceMonitor';
import { LoopCapacity, slotText, type LoopCapacityView } from '../../src/research/loop/capacity';
import { ProjectAdmission } from '../../src/research/loop/projectAdmission';
import { routeLoop } from '../../src/background/loopRoutes';
import { buildDiagnostics } from '../../src/background/diagnostics';
import { DEFAULT_SCHEDULER_CONFIG } from '../../src/research/orchestration/scheduler';
import { SCHEDULER_CONFIG_BOUNDS, validateSchedulerSettings } from '../../src/research/orchestration/schedulerSettings';
import type { LoopProjectDetail } from '../../src/research/loop/types';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import type { BuildInfo } from '../../src/shared/buildInfo';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';

const memoryArea = () => {
  const data: Record<string, unknown> = {};
  const area: KeyValueArea & { data: Record<string, unknown> } = { data, get: async (k) => (k in data ? { [k]: structuredClone(data[k]) } : {}), set: async (items) => void Object.assign(data, structuredClone(items)) };
  return area;
};

/** A two-round synthetic detail: round 1 fully verified, then "Next" for round 2. */
function detail(): LoopProjectDetail {
  const turn = (id: string, o: Record<string, unknown>) => ({ id, projectId: 'p1', session: 'perplexity', kind: 'research', text: 'Synthetic prompt', url: 'https://www.perplexity.ai/search/synthetic', state: 'replied', attempts: 1, createdAt: 1_000, updatedAt: 1_000, ...o });
  return {
    project: { id: 'p1', tabs: { perplexity: 11, coordinator: 10 } } as never,
    rounds: [
      { id: 'r1', projectId: 'p1', state: 'completed', turnIds: [], warnings: [], startedAt: 500 },
      { id: 'r2', projectId: 'p1', state: 'requesting', turnIds: [], warnings: [], startedAt: 9_000 },
    ] as never,
    assignments: [{ id: 'a1', roundId: 'r1', agent: 'perplexity', createdAt: 900, researchDoneAt: 5_000, completedAt: 6_500, verification: { attempts: 1 }, artifact: { method: 'drive_api', verifiedAt: 6_500 } }] as never,
    turns: [turn('t1', { submittedAt: 1_600, repliedAt: 4_600, assignmentId: 'a1', roundId: 'r1' }), turn('t2', { session: 'coordinator', kind: 'next', text: 'Next', roundId: 'r2', createdAt: 9_000, submittedAt: 9_400 })] as never,
    events: [],
  };
}

describe('wave metrics', () => {
  it('derives every timing from durable records and the limiter typing times', () => {
    const s = deriveWaveSamples(detail(), (tab) => (tab === 11 ? [{ typingStartedAt: 1_100, typedAt: 1_300, submittedAt: 1_600, chars: 16, waitMs: 100 }] : []));
    const by = Object.fromEntries(s.map((x) => [`${x.kind}:${x.key.split(':')[1]}`, x.ms]));
    expect(by).toEqual({
      'readyToSubmitted:t1': 600,
      'readyToTyped:t1': 300,
      'typedToSubmitted:t1': 300,
      'submittedToReply:t1': 3_000,
      'readyToSubmitted:t2': 400,
      'deliveryVerify:a1': 1_500,
      'nextLatency:r2': 2_900,
    });
    // Without limiter timings (after a restart) only the durable-record metrics remain.
    expect(deriveWaveSamples(detail()).map((x) => x.kind)).not.toContain('readyToTyped');
    expect(JSON.stringify(s)).not.toMatch(/Synthetic|https?:/);
  });

  it('keeps a bounded ring per project, records each sample once, persists numbers only', async () => {
    const area = memoryArea();
    const store = new WaveMetricsStore(area, { perProject: 5, maxProjects: 2 });
    const mk = (i: number): MetricSample => ({ key: `readyToSubmitted:t${i}`, kind: 'readyToSubmitted', ms: i * 10, at: i });
    expect(await store.record('p1', [mk(1), mk(2)], 1)).toBe(2);
    expect(await store.record('p1', [mk(1), mk(2)], 2)).toBe(0);
    await store.record('p1', Array.from({ length: 10 }, (_, i) => mk(i + 3)), 3);
    expect((await store.samples('p1')).map((x) => x.ms)).toEqual([80, 90, 100, 110, 120]);
    await store.record('p2', [admissionSample(1_500, 10)], 10);
    await store.record('p3', [admissionSample(2_500, 11)], 11);
    expect(Object.keys(await store.summaries()).sort()).toEqual(['p2', 'p3']);
    // A restart reads the same ring back.
    expect(await new WaveMetricsStore(area).summary('p3')).toEqual({ admissionWait: { n: 1, p50: 2_500, p95: 2_500, max: 2_500, last: 2_500 } });
    expect(Object.keys(area.data)).toEqual([WAVE_METRICS_KEY]);
    expect(summarize([])).toEqual({});
  });
});

describe('resource monitor (item 69)', () => {
  it('samples available signals at most once a minute, counts only, with notes', async () => {
    let now = 0;
    const listTabs = vi.fn(async () => [
      { id: 1, status: 'complete', discarded: false, url: 'https://example.com/private', title: 'Private title' },
      { id: 2, status: 'loading', discarded: false },
      { id: 3, status: 'complete', discarded: true },
    ]);
    const m = new ResourceMonitor({
      listTabs,
      loopTabIds: async () => new Set([2, 3]),
      storageEstimate: async () => ({ usage: 90 * 1_048_576, quota: 100 * 1_048_576 }),
      heap: () => ({ usedJSHeapSize: 10 * 1_048_576, totalJSHeapSize: 20 * 1_048_576, jsHeapSizeLimit: 100 * 1_048_576 }),
      admission: async () => ({ active: 3, queued: 2, max: 3 }),
      lagProbe: async () => 300,
      now: () => now,
    });
    const s = await m.request('tick');
    expect(s).toMatchObject({ tabs: { open: 3, loading: 1, discarded: 1, loopBound: 2, loopBoundDiscarded: 1 }, storage: { percent: 90 }, heap: { usedMB: 10, percent: 10 }, eventLoopLagMs: 300, projects: { queued: 2 } });
    expect(s.notes.join(' ')).toMatch(/discarded.*nearly full.*slowly.*queued/s);
    expect(JSON.stringify(s)).not.toMatch(/https?:|Private/);
    now = 30_000;
    expect(await m.request('panel')).toBe(s);
    expect(listTabs).toHaveBeenCalledTimes(1);
    now = 61_000;
    expect((await m.request('panel')).at).toBe(61_000);
    expect(listTabs).toHaveBeenCalledTimes(2);
  });

  it('missing signals are omitted, and a failing port never throws', async () => {
    const m = new ResourceMonitor({ listTabs: async () => Promise.reject(new Error('no tabs')), heap: () => undefined, lagProbe: async () => 1 });
    const s = await m.request('tick');
    expect(s.tabs.open).toBe(0);
    expect(s.heap).toBeUndefined();
    expect(s.storage).toBeUndefined();
  });
});

describe('capacity route and diagnostics', () => {
  async function capacity() {
    const admission = new ProjectAdmission({ maxActive: () => 1 });
    const p = (id: string) => ({ id, status: 'running' as const, createdAt: 1 });
    await admission.sync([p('project-a'), p('project-b')], 1_000);
    const monitor = new ResourceMonitor({ listTabs: async () => [], lagProbe: async () => 0, now: () => 2_000 });
    const metrics = new WaveMetricsStore();
    await metrics.record('project-b', [admissionSample(700, 1_500)], 1_500);
    return new LoopCapacity({ admission, monitor, metrics, repo: { listProjects: async () => [], detail: async () => undefined }, now: () => 2_000 });
  }

  it('loopCapacity shows the queued text, validates the ID and is refused without the service', async () => {
    const c = await capacity();
    const deps = { engine: {} as never, google: {} as never, capacity: c };
    const cap = async (projectId?: string) => (await routeLoop({ type: 'loopCapacity', ...(projectId !== undefined && { projectId }) }, deps)) as LoopCapacityView;
    const v = await cap('project-b');
    expect(v.project).toEqual({ state: 'queued', position: 1, text: 'Queued — waiting for a free project slot (position 1 of 1; 1 of 1 slots in use).' });
    expect(v.metrics?.admissionWait?.last).toBe(700);
    expect((await cap('project-a')).project?.state).toBe('active');
    expect((await cap()).project).toBeUndefined();
    await expect(routeLoop({ type: 'loopCapacity', projectId: '<script>' }, deps)).rejects.toThrow(/Unknown project/);
    await expect(routeLoop({ type: 'loopCapacity' }, { engine: {} as never, google: {} as never })).rejects.toThrow(/not available/);
    expect(slotText({ max: 3, active: [], queue: [] }, 'x').state).toBe('not_running');
  });

  it('the diagnostics export carries counts and timings, never project IDs', async () => {
    const c = await capacity();
    const build: BuildInfo = { version: '0.0.0', commit: 'synthetic', buildDate: 'unknown' } as BuildInfo;
    const file = await buildDiagnostics({ build, now: () => 0, getSettings: async () => DEFAULT_SETTINGS, providerStatus: async () => Promise.reject(new Error('none')), listTasks: async () => [], recentLogs: () => [], researchCapacity: () => c.diagnostics() });
    const json = JSON.parse(file.json) as { researchCapacity: { projectSlots: unknown; waveMetrics: { project: string }[] } };
    expect(json.researchCapacity.projectSlots).toEqual({ max: 1, active: 1, queued: 1, longestWaitMs: 1_000 });
    expect(json.researchCapacity.waveMetrics).toEqual([{ project: 'project 1', admissionWait: { n: 1, p50: 700, p95: 700, max: 700, last: 700 } }]);
    expect(file.json).not.toMatch(/project-a|project-b/);
  });
});

describe('scheduling settings: browser actions, inspections, local inference', () => {
  it('defaults 4 / 8 / 1, bounds checked, inspections never below actions, old stored values still valid', () => {
    expect(DEFAULT_SCHEDULER_CONFIG).toMatchObject({ maxConcurrentBrowserActions: 4, maxConcurrentInspections: 8, maxLocalInference: 1 });
    const { maxConcurrentBrowserActions: _a, maxConcurrentInspections: _i, maxLocalInference: _l, ...old } = DEFAULT_SCHEDULER_CONFIG;
    expect(validateSchedulerSettings(old)).toMatchObject({ ok: true, config: { maxConcurrentBrowserActions: 4, maxConcurrentInspections: 8, maxLocalInference: 1 } });
    const B = SCHEDULER_CONFIG_BOUNDS;
    for (const k of ['maxConcurrentBrowserActions', 'maxConcurrentInspections', 'maxLocalInference'] as const) {
      expect(validateSchedulerSettings({ ...DEFAULT_SCHEDULER_CONFIG, maxConcurrentInspections: 32, [k]: B[k].max + 1 }).ok).toBe(false);
      expect(validateSchedulerSettings({ ...DEFAULT_SCHEDULER_CONFIG, [k]: 0 }).ok).toBe(false);
      expect(validateSchedulerSettings({ ...DEFAULT_SCHEDULER_CONFIG, [k]: 1.5 }).ok).toBe(false);
    }
    expect(validateSchedulerSettings({ ...DEFAULT_SCHEDULER_CONFIG, maxConcurrentBrowserActions: 16, maxConcurrentInspections: 32, maxLocalInference: 4 })).toMatchObject({ ok: true });
    expect(validateSchedulerSettings({ ...DEFAULT_SCHEDULER_CONFIG, maxConcurrentBrowserActions: 10, maxConcurrentInspections: 4 })).toMatchObject({ ok: false, problems: ['Page inspections at once cannot be lower than browser actions at once.'] });
  });
});
