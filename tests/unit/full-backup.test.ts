/**
 * Full local backup, version 2 (item 10): master prompt library, unlinked
 * loop configurations without runtime history, session-tab preferences and
 * scheduling settings, next to the registry projects; version 1 files still
 * restore. Synthetic fixtures only (`fixture-…` links); in-memory stores.
 */
import { describe, expect, it } from 'vitest';
import { routeOrchestration, type OrchestrationDeps } from '../../src/background/orchestrationRoutes';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { buildConfig } from '../../src/research/loop/ResearchLoopEngine';
import { DEFAULT_SESSION_TAB_PREFERENCES, normalizeSessionTabPreferences, type SessionTabPreferences } from '../../src/research/loop/SessionTabPlan';
import type { LoopProject } from '../../src/research/loop/types';
import type { RegistryBackupFile, RestorePlan, RestoreResult } from '../../src/research/orchestration/backupRestore';
import { MemoryPromptStore, PromptLibrary, DEFAULT_MASTER_TEMPLATE, projectScope } from '../../src/research/orchestration/promptLibrary';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { DEFAULT_SCHEDULER_CONFIG } from '../../src/research/orchestration/scheduler';
import { SchedulerSettingsStore } from '../../src/research/orchestration/schedulerSettings';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import { T0, chatgptUrl, fixtureProject, geminiUrl, perplexityUrl } from '../orchestrationFixtures';

const memoryArea = (): KeyValueArea & { data: Record<string, unknown> } => {
  const data: Record<string, unknown> = {};
  return { data, get: async (k) => (k in data ? { [k]: structuredClone(data[k]) } : {}), set: async (items) => void Object.assign(data, structuredClone(items)) };
};

function prefsPort(initial: SessionTabPreferences = { ...DEFAULT_SESSION_TAB_PREFERENCES }) {
  let prefs = initial;
  return { preferences: async () => prefs, setPreferences: async (p: Partial<SessionTabPreferences>) => (prefs = normalizeSessionTabPreferences(p, prefs)), get current() { return prefs; } };
}

/** An unlinked loop with runtime state that must never reach the backup. */
function loop(id: string, tag: string, extra: Partial<LoopProject> = {}): LoopProject {
  return {
    id,
    config: buildConfig(undefined, { projectName: `Fixture loop ${tag}`, coordinatorUrl: chatgptUrl(`loop-${tag}`), perplexity: { url: perplexityUrl(`loop-${tag}`) }, gemini: { url: geminiUrl(`loop-${tag}`) }, driveFolder: 'fixtureFolder0002' }),
    status: 'paused',
    phase: 'researching',
    sessionChecks: { coordinator: { ok: true, at: T0, message: 'ok', url: chatgptUrl(`loop-${tag}`) } },
    tabs: { coordinator: 4242 },
    currentRoundId: 'round-runtime-1',
    pendingTurnId: 'turn-runtime-1',
    corrections: 1,
    blockedReason: 'Runtime hold reason',
    autoContinue: false,
    autoContinueLimit: 3,
    createdAt: T0,
    updatedAt: T0 + 5,
    ...extra,
  };
}

const TEMPLATE_2 = `${DEFAULT_MASTER_TEMPLATE}\n\nSynthetic edit two.`;

async function device(o: { seed?: boolean } = {}) {
  const registry = new MemoryRegistryStore();
  const loops = new MemoryLoopRepository();
  const prompts = new MemoryPromptStore();
  const lib = new PromptLibrary(prompts);
  const area = memoryArea();
  const scheduler = new SchedulerSettingsStore(area);
  const tabs = prefsPort();
  if (o.seed) {
    await registry.save(fixtureProject({ id: 'prj-a', perplexity: 2, gemini: 2, tag: 'a' }), null);
    await lib.createVersion('global', DEFAULT_MASTER_TEMPLATE, T0, 'first');
    const v2 = await lib.createVersion('global', TEMPLATE_2, T0 + 1);
    await lib.activate('global', v2.id, T0 + 2);
    const pv = await lib.createVersion(projectScope('prj-a'), `${DEFAULT_MASTER_TEMPLATE}\n\nProject note.`, T0 + 3);
    await lib.activate(projectScope('prj-a'), pv.id, T0 + 4);
    await loops.putProject(loop('loop-1', 'one'));
    // A linked loop is restored through its registry project, not as a loop configuration.
    await loops.putProject(loop('loop-linked', 'linked', { orchestration: { registryProjectId: 'prj-a' } as LoopProject['orchestration'] }));
    await scheduler.set({ ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: 4, budgets: { ...DEFAULT_SCHEDULER_CONFIG.budgets, gemini: { maxConcurrent: 3, maxPerWindow: 12, windowMs: 3_600_000, maxConcurrentPerAccount: 2 } } });
    await tabs.setPreferences({ autoOpenOnSave: true, groupByProject: false });
  }
  const d: OrchestrationDeps = { registry, loops, now: () => T0 + 100, scheduler, backup: { loops, prompts, sessionTabs: tabs } };
  const call = <T>(req: Parameters<typeof routeOrchestration>[0]) => routeOrchestration(req, d) as Promise<T>;
  return { registry, loops, prompts, lib, area, scheduler, tabs, d, call };
}

const exportJson = async (dev: Awaited<ReturnType<typeof device>>) => (await dev.call<RegistryBackupFile>({ type: 'orchBackupExport', confirmed: true })).json;

describe('full local backup (item 10, backup version 2)', () => {
  it('exports prompts, unlinked loop configurations, preferences and scheduling, never runtime history', async () => {
    const src = await device({ seed: true });
    const file = await src.call<RegistryBackupFile>({ type: 'orchBackupExport', confirmed: true });
    expect(file).toMatchObject({ projectCount: 1, promptVersionCount: 3, loopCount: 1 });
    const b = JSON.parse(file.json) as Record<string, unknown> & { loops: Record<string, unknown>[] };
    expect(b.version).toBe(2);
    expect(b.loops.map((l) => l.id)).toEqual(['loop-1']);
    expect(Object.keys(b.loops[0]!).sort()).toEqual(['autoContinue', 'autoContinueLimit', 'config', 'createdAt', 'id']);
    for (const runtime of ['round-runtime-1', 'turn-runtime-1', 'Runtime hold reason', '4242', 'sessionChecks', 'currentRoundId', 'blockedReason']) expect(file.json).not.toContain(runtime);
    expect(b.schedulerConfig).toMatchObject({ maxParallelPerProject: 4 });
    expect(b.sessionTabPreferences).toMatchObject({ autoOpenOnSave: true, groupByProject: false });
  });

  it('round-trips into a fresh device: preview first (nothing written), then every section restored', async () => {
    const src = await device({ seed: true });
    const json = await exportJson(src);
    const dst = await device();
    const plan = await dst.call<RestorePlan>({ type: 'orchBackupPreview', json });
    expect(plan).toMatchObject({
      ok: true,
      counts: {
        inBackup: 1,
        added: 1,
        sections: { promptVersions: { inBackup: 3, added: 3, alreadyPresent: 0 }, promptActivations: { inBackup: 2, restored: 2, kept: 0 }, loops: { inBackup: 1, added: 1, kept: 0 }, sessionTabPreferences: true, schedulerSettings: true },
      },
    });
    if (!plan.ok) throw new Error('plan');
    expect(await dst.registry.list()).toEqual([]);
    expect(await dst.loops.listProjects()).toEqual([]);
    expect((await dst.scheduler.view()).isDefault).toBe(true);

    const r = await dst.call<RestoreResult>({ type: 'orchBackupRestore', json, confirmed: true, stateToken: plan.stateToken });
    expect(r).toMatchObject({ ok: true });
    expect((await dst.registry.list()).map((p) => p.id)).toEqual(['prj-a']);
    expect((await dst.lib.resolve('prj-a'))?.template).toContain('Project note.');
    expect((await dst.lib.resolve('other'))?.template).toBe(TEMPLATE_2);
    expect((await dst.lib.history('global')).map((v) => v.id)).toEqual(['global#1', 'global#2']);
    const [restored] = await dst.loops.listProjects();
    // A new draft loop with the configuration only: never started, no runtime state.
    expect(restored).toMatchObject({ id: 'loop-1', status: 'draft', phase: 'configured', corrections: 0, tabs: {}, sessionChecks: {}, autoContinue: false, autoContinueLimit: 3 });
    expect(restored!.config).toEqual((await src.loops.getProject('loop-1'))!.config);
    expect(restored!.currentRoundId).toBeUndefined();
    expect(await dst.scheduler.get()).toEqual(await src.scheduler.get());
    expect(dst.tabs.current).toEqual(src.tabs.current);
    // Restoring the same file again changes nothing: versions are already there, loops are kept.
    const again = await dst.call<RestorePlan>({ type: 'orchBackupPreview', json });
    expect(again).toMatchObject({ ok: true, counts: { sections: { promptVersions: { added: 0, alreadyPresent: 3 }, promptActivations: { restored: 0, kept: 2 }, loops: { added: 0, kept: 1 } } } });
  });

  it('reads a version 1 file (projects only) and leaves the other stores alone', async () => {
    const dst = await device({ seed: true });
    const v1 = JSON.stringify({ format: 'bia-registry-backup', version: 1, warning: 'x', exportedAt: T0, projects: [fixtureProject({ id: 'prj-old', perplexity: 1, gemini: 1, tag: 'old' })] });
    const before = { loops: await dst.loops.listProjects(), scheduler: await dst.scheduler.get(), prefs: dst.tabs.current, global: await dst.lib.resolve('x') };
    const plan = await dst.call<RestorePlan>({ type: 'orchBackupPreview', json: v1 });
    expect(plan).toMatchObject({ ok: true, counts: { inBackup: 1, added: 1, kept: 1 } });
    if (!plan.ok) throw new Error('plan');
    expect(plan.counts.sections).toBeUndefined();
    expect(await dst.call<RestoreResult>({ type: 'orchBackupRestore', json: v1, confirmed: true, stateToken: plan.stateToken })).toMatchObject({ ok: true });
    expect((await dst.registry.list()).map((p) => p.id).sort()).toEqual(['prj-a', 'prj-old']);
    expect({ loops: await dst.loops.listProjects(), scheduler: await dst.scheduler.get(), prefs: dst.tabs.current, global: await dst.lib.resolve('x') }).toEqual(before);
  });

  it('refuses a prompt version that differs from the stored one with the same ID, as a whole', async () => {
    const json = await exportJson(await device({ seed: true }));
    const dst = await device();
    await dst.lib.createVersion('global', `${DEFAULT_MASTER_TEMPLATE}\n\nA different local edit.`, T0);
    expect(await dst.call<RestorePlan>({ type: 'orchBackupPreview', json })).toMatchObject({ ok: false, code: 'conflicts' });
    expect(await dst.registry.list()).toEqual([]);
  });

  it('keeps a loop with the same ID, and refuses a loop whose conversation another loop uses', async () => {
    const json = await exportJson(await device({ seed: true }));
    const same = await device();
    await same.loops.putProject(loop('loop-1', 'local'));
    expect(await same.call<RestorePlan>({ type: 'orchBackupPreview', json })).toMatchObject({ ok: true, counts: { sections: { loops: { added: 0, kept: 1 } } } });
    const clash = await device();
    await clash.loops.putProject(loop('loop-other', 'one'));
    expect(await clash.call<RestorePlan>({ type: 'orchBackupPreview', json })).toMatchObject({ ok: false, code: 'conflicts' });
  });

  it('refuses invalid sections, tampered prompts and credential fields, with no echo and nothing written', async () => {
    const good = JSON.parse(await exportJson(await device({ seed: true }))) as Record<string, unknown> & { promptLibrary: { versions: Record<string, unknown>[] }; loops: Record<string, unknown>[] };
    const tampered = structuredClone(good);
    tampered.promptLibrary.versions[0]!.template = `${DEFAULT_MASTER_TEMPLATE}\n\nAltered.`;
    const badLoop = structuredClone(good);
    badLoop.loops[0]!.config = { ...(badLoop.loops[0]!.config as object), coordinatorUrl: 'https://example.com/not-a-chat' };
    const secret = structuredClone(good);
    (secret.loops[0] as Record<string, unknown>).apiKey = 'sk-synthetic-0000';
    const cases: [unknown, string][] = [
      [{ ...good, schedulerConfig: { ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: 999 } }, 'invalid_sections'],
      [tampered, 'invalid_sections'],
      [badLoop, 'invalid_sections'],
      [{ ...good, loops: 'none' }, 'invalid_sections'],
      [secret, 'secret_fields'],
    ];
    const dst = await device();
    for (const [file, code] of cases) {
      const json = JSON.stringify(file);
      const r = await dst.call<RestorePlan>({ type: 'orchBackupPreview', json });
      expect(r, code).toMatchObject({ ok: false, code });
      expect(JSON.stringify(r)).not.toMatch(/fixture-|Fixture/);
      expect(await dst.call<RestoreResult>({ type: 'orchBackupRestore', json, confirmed: true, stateToken: 'x' })).toMatchObject({ ok: false, code });
    }
    expect(await dst.registry.list()).toEqual([]);
    expect(await dst.loops.listProjects()).toEqual([]);
  });

  it('refuses when a loop or prompt changed on this device after the preview', async () => {
    const json = await exportJson(await device({ seed: true }));
    const dst = await device();
    const plan = await dst.call<RestorePlan>({ type: 'orchBackupPreview', json });
    if (!plan.ok) throw new Error('plan');
    await dst.loops.putProject(loop('loop-new', 'new'));
    expect(await dst.call<RestoreResult>({ type: 'orchBackupRestore', json, confirmed: true, stateToken: plan.stateToken })).toMatchObject({ ok: false, code: 'changed' });
    expect(await dst.registry.list()).toEqual([]);
  });
});
