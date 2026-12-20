/**
 * The engine uses the owner's scheduling settings (#36, item 63): a 4+4 wave
 * runs 8 at once with the defaults, and at most the configured number when
 * the owner lowers it; a change applies to the next plan without a restart.
 * Synthetic pool (fake pages, Drive and register).
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_SCHEDULER_CONFIG } from '../../src/research/orchestration/scheduler';
import { SchedulerSettingsStore } from '../../src/research/orchestration/schedulerSettings';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import { pool } from './poolHarness';

const memoryArea = (): KeyValueArea => {
  const data: Record<string, unknown> = {};
  return { get: async (k) => (k in data ? { [k]: structuredClone(data[k]) } : {}), set: async (items) => void Object.assign(data, structuredClone(items)) };
};

/** Runs one full wave and returns the most work items the scheduler had running at once. */
async function peakRunning(s: Awaited<ReturnType<typeof pool>>): Promise<number> {
  await s.engine.linkRegistry(s.id, s.rp.id);
  await s.engine.start(s.id);
  let peak = 0;
  for (let i = 0; i < 120; i++) {
    const p = await s.step();
    peak = Math.max(peak, (await s.schedulerStore.load())?.running.length ?? 0);
    if (p.status === 'awaiting_user' && p.phase === 'ready') break;
  }
  const v = await s.engine.view(s.id);
  expect(v.assignments).toHaveLength(8);
  expect(v.assignments.every((a) => a.status === 'completed')).toBe(true);
  return peak;
}

describe('owner-editable scheduling in the engine (#36)', () => {
  it('runs a 4+4 wave 8 at once by default', async () => {
    const s = await pool({ perplexity: 4, gemini: 4, tag: 'sched8' });
    expect(s.deps.orchestration!.scheduler.config).toBeUndefined();
    expect(await peakRunning(s)).toBe(8);
  });

  it('runs at most 4 at once when the owner sets 4, and the change applies without a restart', async () => {
    const s = await pool({ perplexity: 4, gemini: 4, tag: 'sched4' });
    // As in the background worker: the stored setting is loaded into the engine's scheduler deps, and every change follows.
    const settings = new SchedulerSettingsStore(memoryArea());
    const sched = s.deps.orchestration!.scheduler;
    sched.config = await settings.get();
    settings.onChange((c) => (sched.config = c));
    expect(await settings.set({ ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: 4 })).toMatchObject({ ok: true });
    expect(await peakRunning(s)).toBe(4);
  });

  it('provider limits still apply under a generous per-project setting', async () => {
    const s = await pool({ perplexity: 4, gemini: 4, tag: 'schedpx' });
    s.deps.orchestration!.scheduler.config = { ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: 32, budgets: { ...DEFAULT_SCHEDULER_CONFIG.budgets, perplexity: { ...DEFAULT_SCHEDULER_CONFIG.budgets.perplexity, maxConcurrent: 1 } } };
    expect(await peakRunning(s)).toBe(5);
  });
});
