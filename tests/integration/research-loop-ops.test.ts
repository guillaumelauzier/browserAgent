import { describe, expect, it } from 'vitest';
import { setup, until } from './loopHarness';
import { COORD, delegationJson, isNext } from './loopFakes';

const nexts = (s: ReturnType<typeof setup>) => s.world.userTexts(COORD).filter(isNext).length;
const rounds = (n: number) => Array.from({ length: n }, (_, i) => delegationJson(`DFS-00${i + 1}`, i + 1, [{ agent: 'perplexity', prompt: `P${i}` }, { agent: 'gemini', prompt: `G${i}` }]));

describe('operations commands (#40)', () => {
  it('commands are acknowledged with before/after status and refused on a stale view', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    const ack = await s.engine.command({ projectId: p0.id, action: 'pause', expectedStatus: 'running' });
    expect(ack).toMatchObject({ action: 'pause', before: 'running', after: 'paused' });
    // A second click from the old view (still showing "running") is refused, nothing changes.
    await expect(s.engine.command({ projectId: p0.id, action: 'pause', expectedStatus: 'running' })).rejects.toMatchObject({ code: 'INVALID_STATE', details: { status: 'paused' } });
    await expect(s.engine.command({ projectId: p0.id, action: 'stop', expectedStatus: 'running' })).rejects.toThrow(/Refresh/);
    expect((await s.repo.getProject(p0.id))!.status).toBe('paused');
    const resumed = await s.engine.command({ projectId: p0.id, action: 'resume', expectedStatus: 'paused' });
    expect(resumed.after).toBe('running');
    await expect(s.engine.command({ projectId: p0.id, action: 'continuous', limit: 0 })).rejects.toMatchObject({ code: 'INVALID_ACTION' });
    await expect(s.engine.command({ projectId: p0.id, action: 'dance' as never })).rejects.toMatchObject({ code: 'INVALID_ACTION' });
  });

  it('bounded continuous mode starts at most N rounds automatically, then waits for the owner', async () => {
    const s = setup({ userUrls: true, coordinator: undefined });
    s.coordinatorReplies.splice(1, s.coordinatorReplies.length, ...rounds(5));
    const p0 = await s.create();
    await s.engine.command({ projectId: p0.id, action: 'continuous', limit: 2 });
    await s.engine.initialize(p0.id);
    // Round 1 starts after setup; rounds 2 and 3 start automatically; then the loop waits.
    const p = await until(s, p0.id, (x) => x.status === 'awaiting_user' && x.phase === 'ready', 120);
    expect(nexts(s)).toBe(3);
    expect(p.blockedReason).toMatch(/limit of 2 automatic round/);
    let v = await s.engine.view(p0.id);
    expect(v.ops.mode).toEqual({ kind: 'continuous', limit: 2, started: 2 });
    // The owner asks for more: the budget restarts.
    await s.engine.requestNext(p0.id);
    await until(s, p0.id, () => nexts(s) === 5, 120);
    v = await s.engine.view(p0.id);
    expect(v.ops.mode.started).toBe(1);
  });

  it('one-wave mode waits after every round', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    await s.engine.command({ projectId: p0.id, action: 'one_wave' });
    const p = await until(s, p0.id, (x) => x.status === 'awaiting_user' && x.phase === 'ready', 80);
    expect(p.autoContinue).toBe(false);
    expect(nexts(s)).toBe(1);
  });

  it('emergency stop halts every unfinished project; two projects are independent until then', async () => {
    const s = setup({ userUrls: true, slow: { perplexity: 50, gemini: 50 } });
    const a = await s.create();
    const b = await s.engine.create({ projectName: 'Second', coordinatorUrl: 'https://chatgpt.com/c/second-0000-1111' });
    await s.engine.initialize(a.id);
    await until(s, a.id, (x) => x.phase === 'researching');
    // Pausing one project does not touch the other.
    await s.engine.command({ projectId: a.id, action: 'pause' });
    expect((await s.repo.getProject(b.id))!.status).toBe('draft');
    await s.engine.command({ projectId: a.id, action: 'resume' });
    const before = s.world.calls.length;
    const res = await s.engine.emergencyStopAll();
    expect(res.stopped.sort()).toEqual([a.id, b.id].sort());
    expect(res.failed).toEqual([]);
    for (const id of [a.id, b.id]) expect((await s.repo.getProject(id))!.status).toBe('stopped');
    await s.run(a.id, 5);
    expect(s.world.calls.slice(before).filter((c) => c.op === 'insert' || c.op === 'submit')).toEqual([]);
    expect((await s.engine.view(a.id)).events.some((e) => /Emergency stop/.test(e.message))).toBe(true);
    // Nothing left to stop.
    expect(await s.engine.emergencyStopAll()).toEqual({ stopped: [], stopping: [], failed: [] });
  });
});
