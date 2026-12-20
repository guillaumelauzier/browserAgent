import { describe, expect, it } from 'vitest';
import { routeLoop, type LoopDeps } from '../../src/background/loopRoutes';
import { deriveOps } from '../../src/research/loop/opsView';
import type { LoopProjectDetail } from '../../src/research/loop/types';
import { emptySchedulerState } from '../../src/research/orchestration/scheduler';
import { T0, fixtureProject } from '../orchestrationFixtures';
import type { UiRequest, UiResponseMap } from '../../src/shared/types/messages';

/** routeLoop, typed by request. */
const call = <K extends UiRequest['type'] & `loop${string}`>(req: Extract<UiRequest, { type: K }>, d: LoopDeps) => routeLoop(req as never, d) as Promise<UiResponseMap[K]>;

// Synthetic fixtures only.
const pool = fixtureProject({ id: 'prj-rt', tag: 'rt', perplexity: 1, gemini: 1 });
const detail: LoopProjectDetail = {
  project: {
    id: 'loop-rt',
    config: { projectName: 'Synthetic route study', coordinatorUrl: pool.coordinator.active.conversationUrl, agents: { perplexity: { role: 'r', enabled: true }, gemini: { role: 'r', enabled: true } }, verification: { mode: 'metadata', minChars: 1, publicationTimeoutMs: 1 }, researchTimeoutMs: 1, coordinatorTimeoutMs: 1 },
    status: 'running',
    phase: 'researching',
    sessionChecks: {},
    tabs: {},
    corrections: 0,
    autoContinue: false,
    orchestration: { registryProjectId: pool.id, linkedAt: T0 },
    createdAt: T0,
    updatedAt: T0,
  },
  rounds: [],
  assignments: [],
  turns: [],
  events: [],
};

function deps(over: Partial<LoopDeps> = {}): LoopDeps & { calls: string[] } {
  const calls: string[] = [];
  const engine = {
    list: async () => [detail.project],
    view: async () => ({ ...detail, nextAction: '', ops: { ...deriveOps(detail, T0), coordinatorGeneration: 2 }, drive: { expected: 0, verified: 0, missing: [], verifiedTotal: 0 } }),
    pause: async (id: string) => {
      calls.push(`pause:${id}`);
      return detail.project;
    },
  } as unknown as LoopDeps['engine'];
  return { engine, google: {} as LoopDeps['google'], now: () => T0 + 1, calls, ...over };
}

describe('loopOverview route', () => {
  it('adds pool names, live leases and scheduler cooldowns, read-only', async () => {
    const [r1, r2] = pool.researchers;
    const d = deps({
      overview: {
        registry: { get: async (id: string) => (id === pool.id ? pool : undefined) },
        leases: { live: async () => [{ conversationKey: 'k', holder: 'h', projectId: pool.id, agentId: r1!.id, fencingToken: 1, acquiredAt: T0, expiresAt: T0 + 5_000 }] },
        scheduler: { store: { load: async () => ({ ...emptySchedulerState(), blockedAgents: [{ projectId: pool.id, agentId: r2!.id, reason: 'Signed out of https://gemini.google.com/app/fixture-x' }] }) } },
      },
    });
    const o = await call({ type: 'loopOverview' }, d);
    const row = o.projects[0]!;
    expect(row.coordinator.generation).toBe(2);
    expect(row.researchers.map((r) => [r.label, r.status, r.leaseExpiresAt ?? null, r.problem ?? null])).toEqual([
      [r1!.label, 'idle', T0 + 5_000, null],
      [r2!.label, 'blocked', null, 'Signed out of [link]'],
    ]);
    expect(o.blocked.map((b) => b.label)).toEqual([r2!.label]);
  });

  it('shows durable state when live reads fail', async () => {
    const d = deps({ overview: { registry: { get: async () => Promise.reject(new Error('x')) }, leases: { live: async () => Promise.reject(new Error('db')) }, scheduler: { store: { load: async () => Promise.reject(new Error('db')) } } } });
    const o = await call({ type: 'loopOverview' }, d);
    expect(o.projects[0]!.researchers).toEqual([]);
    expect(o.projects[0]!.name).toBe('Synthetic route study');
  });

  it('pause all pauses running loops only and reports failures', async () => {
    const d = deps();
    expect(await call({ type: 'loopPauseAll' }, d)).toEqual({ paused: ['loop-rt'], failed: [] });
    expect(d.calls).toEqual(['pause:loop-rt']);
    const failing = deps({ engine: { list: async () => [detail.project], pause: async () => Promise.reject(new Error('busy')) } as unknown as LoopDeps['engine'] });
    expect(await call({ type: 'loopPauseAll' }, failing)).toEqual({ paused: [], failed: [{ id: 'loop-rt', error: 'busy' }] });
  });

  it('alert preferences need the alerts port', async () => {
    expect(await call({ type: 'loopAlertPrefs' }, deps())).toEqual({ notifyWithName: [] });
    await expect(call({ type: 'loopSetAlertPrefs', projectId: 'loop-rt', notifyWithName: true }, deps())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});
