import { describe, expect, it } from 'vitest';
import { routeLoop, type LoopDeps } from '../../src/background/loopRoutes';
import { OwnerAlertPrefsStore, OwnerAlerts } from '../../src/research/loop/ownerAlerts';
import type { LoopProject } from '../../src/research/loop/types';
import { COORD, FOLDER, GEM, PPLX } from './loopFakes';
import { setup, until } from './loopHarness';
import type { UiRequest, UiResponseMap } from '../../src/shared/types/messages';

/** routeLoop, typed by request. */
const call = <K extends UiRequest['type'] & `loop${string}`>(req: Extract<UiRequest, { type: K }>, d: LoopDeps) => routeLoop(req as never, d) as Promise<UiResponseMap[K]>;

// Control centre (workstream H) through the background routes, on the fake chat world and Drive. Synthetic data only.
function memoryArea() {
  const m: Record<string, unknown> = {};
  return { get: async (k: string) => (k in m ? { [k]: structuredClone(m[k]) } : {}), set: async (o: Record<string, unknown>) => void Object.assign(m, structuredClone(o)) };
}

function harness() {
  const shown: { title: string; message: string }[] = [];
  let clockNow = () => 0;
  const prefs = new OwnerAlertPrefsStore(memoryArea());
  const alerts = new OwnerAlerts({ now: () => clockNow(), prefs: () => prefs.get(), notifications: { create: async (_id, o) => void shown.push(o) } });
  const s = setup({ userUrls: true, slow: { perplexity: 50, gemini: 50 }, deps: { emit: (p: LoopProject) => void alerts.observe(p) } });
  clockNow = s.clock.now;
  const deps: LoopDeps = { engine: s.engine, google: { status: async () => ({ configured: false, connected: false, scopes: [] }) as never, getToken: async () => '' }, alerts: { prefs, onEmergencyStop: (r) => void alerts.emergencyStop(r) }, now: s.clock.now };
  return { s, deps, shown, alerts };
}

describe('research control centre routes', () => {
  it('lists every loop, pauses all running loops, then stops everything from one request', async () => {
    const { s, deps, shown } = harness();
    const a = await s.create();
    const b = await s.engine.create({ projectName: 'Second synthetic study', coordinatorUrl: 'https://chatgpt.com/c/second-0000-1111' });
    await s.engine.initialize(a.id);
    await until(s, a.id, (x) => x.phase === 'researching');

    const o = await call({ type: 'loopOverview' }, deps);
    expect(o.projects.map((p) => [p.name, p.status])).toEqual([
      ['DeFi Scoring', 'running'],
      ['Second synthetic study', 'draft'],
    ]);
    expect(o.projects[0]!.researchers.map((r) => [r.id, r.status])).toEqual([
      ['perplexity', 'writing'],
      ['gemini', 'writing'],
    ]);
    const json = JSON.stringify(o);
    for (const secret of [COORD, PPLX, GEM, FOLDER, 'Research the DeFi risk market.']) expect(json).not.toContain(secret);
    expect(json).not.toMatch(/https?:\/\//);

    // One project only, and an unknown one is refused.
    expect((await call({ type: 'loopOverview', projectId: b.id }, deps)).projects.map((p) => p.id)).toEqual([b.id]);
    await expect(call({ type: 'loopOverview', projectId: 'nope' }, deps)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call({ type: 'loopOverview', projectId: 'bad id/x' }, deps)).rejects.toMatchObject({ code: 'INVALID_ACTION' });

    // Pause all: only running loops; each stays resumable.
    expect(await call({ type: 'loopPauseAll' }, deps)).toEqual({ paused: [a.id], failed: [] });
    expect((await s.repo.getProject(a.id))!.status).toBe('paused');
    expect((await s.repo.getProject(b.id))!.status).toBe('draft');
    expect((await call({ type: 'loopCommand', command: { projectId: a.id, action: 'resume', expectedStatus: 'paused' } }, deps)).after).toBe('running');

    // Emergency stop from the page: every unfinished loop, and one generic alert.
    const before = s.world.calls.length;
    const res = await call({ type: 'loopEmergencyStop' }, deps);
    expect(res.stopped.sort()).toEqual([a.id, b.id].sort());
    for (const id of [a.id, b.id]) expect((await s.repo.getProject(id))!.status).toBe('stopped');
    await s.run(a.id, 5);
    expect(s.world.calls.slice(before).filter((c) => c.op === 'insert' || c.op === 'submit')).toEqual([]);
    await Promise.resolve();
    expect(shown.map((x) => x.title)).toContain('Emergency stop done');
    expect(JSON.stringify(shown)).not.toMatch(/DeFi|https?:/);
  });

  it('alerts the owner when a loop starts waiting, naming it only after the opt-in', async () => {
    const { s, deps, shown } = harness();
    const a = await s.create();
    await s.engine.command({ projectId: a.id, action: 'one_wave' });
    await s.engine.initialize(a.id);
    await until(s, a.id, (x) => x.status === 'awaiting_user' && x.phase === 'ready', 200);
    await Promise.resolve();
    expect(shown.filter((x) => x.title === 'A research loop needs you')).toEqual([{ title: 'A research loop needs you', message: 'Open the Loop page in the side panel to see what it waits for.' }]);
    expect(await call({ type: 'loopAlertPrefs' }, deps)).toEqual({ notifyWithName: [] });
    expect(await call({ type: 'loopSetAlertPrefs', projectId: a.id, notifyWithName: true }, deps)).toEqual({ notifyWithName: [a.id] });
    expect((await call({ type: 'loopOverview' }, deps)).projects[0]!.notifyWithName).toBe(true);
    await expect(call({ type: 'loopSetAlertPrefs', projectId: 'missing', notifyWithName: true }, deps)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
