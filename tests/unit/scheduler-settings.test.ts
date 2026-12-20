/**
 * Owner-editable research scheduling (#36, item 63): validation bounds,
 * persistence in chrome.storage.local (a key/value fake here) and the routes.
 */
import { describe, expect, it } from 'vitest';
import { routeOrchestration, type OrchestrationDeps } from '../../src/background/orchestrationRoutes';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { DEFAULT_SCHEDULER_CONFIG, applyCooldown, emptySchedulerState, planDispatch, type SchedulerConfig, type WorkItem } from '../../src/research/orchestration/scheduler';
import { HOURLY_WINDOW_MS, SCHEDULER_CONFIG_BOUNDS, SCHEDULER_SETTINGS_KEY, SchedulerSettingsStore, validateSchedulerSettings, type SchedulerSettingsSave, type SchedulerSettingsView } from '../../src/research/orchestration/schedulerSettings';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';

const memoryArea = (): KeyValueArea & { data: Record<string, unknown> } => {
  const data: Record<string, unknown> = {};
  return { data, get: async (k) => (k in data ? { [k]: structuredClone(data[k]) } : {}), set: async (items) => void Object.assign(data, structuredClone(items)) };
};

const withBudget = (p: 'perplexity' | 'gemini', b: Partial<SchedulerConfig['budgets']['gemini']>, base: SchedulerConfig = DEFAULT_SCHEDULER_CONFIG): SchedulerConfig => ({ ...base, budgets: { ...base.budgets, [p]: { ...base.budgets[p], ...b } } });

describe('scheduler defaults (owner decision 2026-12-19)', () => {
  it('runs a full 4+4 wave at once: 8 per project; 8 Perplexity + 8 Gemini shared by all projects; 3 active projects', () => {
    expect(DEFAULT_SCHEDULER_CONFIG.maxParallelPerProject).toBe(8);
    expect(DEFAULT_SCHEDULER_CONFIG.budgets.perplexity.maxConcurrent).toBe(8);
    expect(DEFAULT_SCHEDULER_CONFIG.budgets.gemini.maxConcurrent).toBe(8);
    expect(DEFAULT_SCHEDULER_CONFIG.maxActiveProjects).toBe(3);
    expect(DEFAULT_SCHEDULER_CONFIG.maxStartsPerTick).toBeGreaterThanOrEqual(8);
    expect(validateSchedulerSettings(DEFAULT_SCHEDULER_CONFIG)).toEqual({ ok: true, config: DEFAULT_SCHEDULER_CONFIG });
  });
});

describe('validateSchedulerSettings', () => {
  it('accepts every value at its documented minimum and maximum', () => {
    const B = SCHEDULER_CONFIG_BOUNDS;
    for (const edge of ['min', 'max'] as const) {
      const budget = { maxConcurrent: B.maxConcurrent[edge], maxPerWindow: B.maxPerWindow[edge], windowMs: HOURLY_WINDOW_MS, maxConcurrentPerAccount: B.maxConcurrentPerAccount[edge] };
      const r = validateSchedulerSettings({ maxParallelPerProject: B.maxParallelPerProject[edge], maxStartsPerTick: B.maxStartsPerTick[edge], maxActiveProjects: B.maxActiveProjects[edge], budgets: { perplexity: budget, gemini: budget } });
      expect(r.ok, edge).toBe(true);
      if (r.ok) expect(r.config.maxActiveProjects).toBe(B.maxActiveProjects[edge]);
    }
  });

  it('refuses out-of-bounds, fractional, missing and non-numeric values with a reason each', () => {
    const cases: unknown[] = [
      { ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: 0 },
      { ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: SCHEDULER_CONFIG_BOUNDS.maxParallelPerProject.max + 1 },
      { ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: 2.5 },
      { ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: '8' },
      { ...DEFAULT_SCHEDULER_CONFIG, maxStartsPerTick: 0 },
      { ...DEFAULT_SCHEDULER_CONFIG, maxActiveProjects: 0 },
      { ...DEFAULT_SCHEDULER_CONFIG, maxActiveProjects: SCHEDULER_CONFIG_BOUNDS.maxActiveProjects.max + 1 },
      withBudget('perplexity', { maxConcurrent: 17 }),
      withBudget('perplexity', { maxConcurrent: 0 }),
      withBudget('gemini', { maxPerWindow: 10_000 }),
      withBudget('gemini', { maxConcurrent: 2, maxConcurrentPerAccount: 3 }),
      withBudget('gemini', { maxConcurrent: Number.NaN }),
      { maxParallelPerProject: 8 },
      null,
      'eight',
    ];
    for (const c of cases) {
      const r = validateSchedulerSettings(c);
      expect(r.ok, JSON.stringify(c)).toBe(false);
      if (!r.ok) expect(r.problems.length).toBeGreaterThan(0);
    }
  });

  it('always uses a one-hour window and keeps the per-account cap optional', () => {
    const r = validateSchedulerSettings(withBudget('perplexity', { windowMs: 1 }));
    expect(r).toMatchObject({ ok: true, config: { budgets: { perplexity: { windowMs: HOURLY_WINDOW_MS } } } });
    if (r.ok) expect(r.config.budgets.perplexity.maxConcurrentPerAccount).toBeUndefined();
  });
});

describe('SchedulerSettingsStore', () => {
  it('uses the defaults until the owner saves, then persists the validated value', async () => {
    const area = memoryArea();
    const store = new SchedulerSettingsStore(area);
    expect(await store.view()).toMatchObject({ isDefault: true, config: DEFAULT_SCHEDULER_CONFIG });
    const seen: SchedulerConfig[] = [];
    store.onChange((c) => seen.push(c));
    const r = await store.set({ ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: 4, maxActiveProjects: 5 });
    expect(r).toMatchObject({ ok: true, view: { isDefault: false, config: { maxParallelPerProject: 4, maxActiveProjects: 5 } } });
    expect(area.data[SCHEDULER_SETTINGS_KEY]).toMatchObject({ maxParallelPerProject: 4, maxActiveProjects: 5 });
    expect(seen.map((c) => c.maxParallelPerProject)).toEqual([4]);
    // A new store over the same storage (a worker restart) reads it back.
    expect((await new SchedulerSettingsStore(area).get()).maxParallelPerProject).toBe(4);
    await store.reset();
    expect(await new SchedulerSettingsStore(area).view()).toMatchObject({ isDefault: true, config: DEFAULT_SCHEDULER_CONFIG });
    expect(seen.map((c) => c.maxParallelPerProject)).toEqual([4, 8]);
  });

  it('writes nothing for an invalid value, and falls back to the defaults for a corrupt stored one', async () => {
    const area = memoryArea();
    const store = new SchedulerSettingsStore(area);
    expect(await store.set({ ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: -1 })).toMatchObject({ ok: false });
    expect(area.data).toEqual({});
    area.data[SCHEDULER_SETTINGS_KEY] = { maxParallelPerProject: 10_000 };
    expect(await new SchedulerSettingsStore(area).view()).toMatchObject({ isDefault: true, storedInvalid: true, config: DEFAULT_SCHEDULER_CONFIG });
  });
});

describe('scheduling routes', () => {
  const deps = (scheduler?: SchedulerSettingsStore): OrchestrationDeps => ({ registry: new MemoryRegistryStore(), loops: new MemoryLoopRepository(), ...(scheduler && { scheduler }) });

  it('get, set (validated) and reset', async () => {
    const d = deps(new SchedulerSettingsStore(memoryArea()));
    const view = (await routeOrchestration({ type: 'orchSchedulerGet' }, d)) as SchedulerSettingsView;
    expect(view).toMatchObject({ isDefault: true, bounds: SCHEDULER_CONFIG_BOUNDS, defaults: DEFAULT_SCHEDULER_CONFIG });
    const bad = (await routeOrchestration({ type: 'orchSchedulerSet', config: { ...view.config, maxParallelPerProject: 0 } }, d)) as SchedulerSettingsSave;
    expect(bad).toMatchObject({ ok: false, problems: [expect.stringMatching(/between 1 and 32/)] });
    const ok = (await routeOrchestration({ type: 'orchSchedulerSet', config: { ...view.config, maxParallelPerProject: 4 } }, d)) as SchedulerSettingsSave;
    expect(ok).toMatchObject({ ok: true, view: { config: { maxParallelPerProject: 4 } } });
    expect(await routeOrchestration({ type: 'orchSchedulerReset' }, d)).toMatchObject({ isDefault: true });
  });

  it('refuses when no settings store is wired', async () => {
    await expect(routeOrchestration({ type: 'orchSchedulerGet' }, deps())).rejects.toThrow(/not available/);
  });
});

describe('settings never lift a usage-limit hold', () => {
  it('a provider cooling down after a quota notice stays held at the most generous settings', () => {
    const B = SCHEDULER_CONFIG_BOUNDS;
    const max = { maxConcurrent: B.maxConcurrent.max, maxPerWindow: B.maxPerWindow.max, windowMs: HOURLY_WINDOW_MS };
    const r = validateSchedulerSettings({ maxParallelPerProject: B.maxParallelPerProject.max, maxStartsPerTick: B.maxStartsPerTick.max, budgets: { perplexity: max, gemini: max } });
    if (!r.ok) throw new Error('bounds');
    const now = 1_000_000;
    const item = (i: number, provider: 'perplexity' | 'gemini'): WorkItem => ({ id: `p/w/${provider}${i}`, projectId: 'p', waveId: 'w', assignmentId: `${provider}${i}`, agentId: `${provider}${i}`, provider, conversationKey: `${provider}:c${i}`, priority: 50, enqueuedAt: now });
    let s = emptySchedulerState();
    s.queue.push(item(1, 'gemini'), item(2, 'gemini'), item(1, 'perplexity'));
    s = applyCooldown(s, { scope: 'provider', key: 'gemini', until: now + 60_000, reason: 'Usage limit' }, now);
    const plan = planDispatch(s, r.config, now);
    expect(plan.start.map((i) => i.provider)).toEqual(['perplexity']);
    expect(plan.deferred.filter((d) => d.reason === 'provider_cooldown')).toHaveLength(2);
  });
});

describe('soft project limit (item 2)', () => {
  it('warns, without refusing, when a new project goes above the recommended count', async () => {
    const { SOFT_PROJECT_LIMIT, previewDraft, emptyDraft } = await import('../../src/research/orchestration/configDraft');
    const { fixtureProject, chatgptUrl, T0 } = await import('../orchestrationFixtures');
    const others = Array.from({ length: SOFT_PROJECT_LIMIT }, (_, i) => fixtureProject({ id: `prj-s${i}`, perplexity: 1, gemini: 0, tag: `s${i}` }));
    const draft = { ...emptyDraft(), name: 'Fixture new', coordinatorUrl: chatgptUrl('soft-new') };
    const over = previewDraft(draft, undefined, others, T0);
    expect(over).toMatchObject({ ok: true, preview: { warnings: [expect.stringMatching(/project 21\. Up to 20 are recommended/)] } });
    const under = previewDraft(draft, undefined, others.slice(1), T0);
    expect(under.ok && under.preview.warnings).toBeFalsy();
  });
});
