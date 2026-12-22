/**
 * Project admission (audit item 62): fair FIFO admission with round-robin at
 * wave boundaries, persistence across a worker restart, release on pause or
 * hold, emergency-stop clear, and the limit under 16 projects. Synthetic IDs.
 */
import { describe, expect, it } from 'vitest';
import { PROJECT_ADMISSION_KEY, ProjectAdmission, emptyAdmission, planAdmission, type AdmissionCandidate } from '../../src/research/loop/projectAdmission';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';

const memoryArea = () => {
  const data: Record<string, unknown> = {};
  const area: KeyValueArea & { data: Record<string, unknown>; writes: number } = {
    data,
    writes: 0,
    get: async (k) => (k in data ? { [k]: structuredClone(data[k]) } : {}),
    set: async (items) => {
      area.writes++;
      Object.assign(data, structuredClone(items));
    },
  };
  return area;
};

const proj = (id: string, over: Partial<AdmissionCandidate> = {}): AdmissionCandidate => ({ id, status: 'running', createdAt: 1, currentRoundId: `${id}-r1`, ...over });
const names = (n: number) => Array.from({ length: n }, (_, i) => `Project ${String.fromCharCode(65 + i)}`);

describe('planAdmission (pure)', () => {
  it('admits up to the limit, queues the rest FIFO by start time, ties by creation', () => {
    let s = emptyAdmission();
    const ps = names(6).map((id, i) => proj(id, { createdAt: 10 + i }));
    const r = planAdmission(s, ps, 3, 1_000);
    s = r.state;
    expect(s.active.map((e) => e.projectId)).toEqual(['Project A', 'Project B', 'Project C']);
    expect(s.queue.map((e) => e.projectId)).toEqual(['Project D', 'Project E', 'Project F']);
    expect(r.admitted.map((a) => a.waitedMs)).toEqual([0, 0, 0]);
    // A later starter waits behind the earlier ones.
    const later = planAdmission(s, [...ps, proj('Project G', { createdAt: 0 })], 3, 2_000).state;
    expect(later.queue.map((e) => e.projectId)).toEqual(['Project D', 'Project E', 'Project F', 'Project G']);
  });

  it('a paused, held or stopped project releases its slot; the head of the queue is admitted with its wait', () => {
    const ps = names(4).map((id) => proj(id));
    let s = planAdmission(emptyAdmission(), ps, 3, 1_000).state;
    for (const status of ['paused', 'awaiting_user', 'stopped'] as const) {
      const r = planAdmission(s, ps.map((p) => (p.id === s.active[0]!.projectId ? { ...p, status } : p)), 3, 5_000);
      expect(r.state.active).toHaveLength(3);
      expect(r.state.active.map((e) => e.projectId)).not.toContain(s.active[0]!.projectId);
      expect(r.admitted).toEqual([{ projectId: 'Project D', waitedMs: 4_000 }]);
    }
    // Deleted projects leave every list.
    s = planAdmission(s, ps.slice(1), 3, 6_000).state;
    expect([...s.active, ...s.queue].map((e) => e.projectId)).not.toContain('Project A');
  });

  it('a loop that only waits for the owner yields to loops that can work, no more of them than needed, and gets free slots back', () => {
    const wait = new Set(['Project A', 'Project B', 'Project C']);
    const ps = (n: number) => names(n).map((id, i) => proj(id, { createdAt: i, waitsForOwner: wait.has(id) }));
    const ids = (e: { projectId: string }[]) => e.map((x) => x.projectId.slice(-1)).join('');
    let s = planAdmission(emptyAdmission(), names(3).map((id, i) => proj(id, { createdAt: i })), 3, 0).state;
    // Nobody else runs: they keep their slots.
    expect(planAdmission(s, ps(3), 3, 1)).toMatchObject({ yielded: [], admitted: [] });
    // One can work: exactly one yields.
    const one = planAdmission(s, ps(4), 3, 1);
    expect([ids(one.state.active), ids(one.state.queue)]).toEqual(['BCD', 'A']);
    // Stable: the next pass changes nothing.
    expect(planAdmission(one.state, ps(4), 3, 2)).toMatchObject({ yielded: [], admitted: [] });
    s = planAdmission(s, ps(6), 3, 1).state;
    expect([ids(s.active), ids(s.queue)]).toEqual(['DEF', 'ABC']);
    // A working loop that starts later still goes before the waiting ones.
    expect(ids(planAdmission(s, ps(7), 3, 2).state.queue)).toBe('GABC');
    // The owner fixed B: it queues before A and C; a freed slot is its.
    wait.delete('Project B');
    const fixed = planAdmission(s, ps(6).map((p) => (p.id === 'Project D' ? { ...p, status: 'awaiting_user' as const } : p)), 3, 3);
    expect([ids(fixed.state.active), ids(fixed.state.queue)]).toEqual(['EFB', 'AC']);
    // Two more slots free: the waiting ones step again.
    const free = planAdmission(fixed.state, ps(6).filter((p) => !['Project D', 'Project E', 'Project F'].includes(p.id)), 3, 4).state;
    expect([ids(free.active), ids(free.queue)]).toEqual(['BAC', '']);
  });

  it('rotates round-robin at wave boundaries only while others wait, never mid-wave', () => {
    let ps = names(4).map((id) => proj(id));
    let s = planAdmission(emptyAdmission(), ps, 3, 0).state;
    // Same rounds: nobody yields although Project D waits.
    s = planAdmission(s, ps, 3, 1).state;
    expect(s.queue.map((e) => e.projectId)).toEqual(['Project D']);
    // Project B finishes its wave (new round): it yields to D and goes to the back.
    ps = ps.map((p) => (p.id === 'Project B' ? { ...p, currentRoundId: 'Project B-r2' } : p));
    const r = planAdmission(s, ps, 3, 2);
    expect(r.yielded).toEqual(['Project B']);
    expect(r.state.active.map((e) => e.projectId)).toEqual(['Project A', 'Project C', 'Project D']);
    expect(r.state.queue.map((e) => e.projectId)).toEqual(['Project B']);
    // With nobody waiting a new round keeps the slot.
    const alone = planAdmission(emptyAdmission(), [proj('Project A')], 3, 0).state;
    const next = planAdmission(alone, [proj('Project A', { currentRoundId: 'x' })], 3, 1);
    expect(next.yielded).toEqual([]);
    expect(next.state.active.map((e) => e.projectId)).toEqual(['Project A']);
  });

  it('a lowered limit never interrupts a wave: the surplus leaves at its next boundary', () => {
    const ps = names(3).map((id) => proj(id));
    let s = planAdmission(emptyAdmission(), ps, 3, 0).state;
    s = planAdmission(s, ps, 1, 1).state;
    expect(s.active).toHaveLength(3);
    s = planAdmission(s, ps.map((p) => (p.id === 'Project A' ? { ...p, currentRoundId: 'a2' } : p)), 1, 2).state;
    expect(s.active.map((e) => e.projectId)).toEqual(['Project B', 'Project C']);
    expect(s.queue.map((e) => e.projectId)).toEqual(['Project A']);
  });

  it('16 projects with limit 3: never more than 3 active, everyone served, served order fair', () => {
    const ids = names(16);
    let ps = ids.map((id, i) => proj(id, { createdAt: i }));
    let s = emptyAdmission();
    const served: string[] = [];
    for (let t = 0; t < 200; t++) {
      const r = planAdmission(s, ps, 3, t);
      s = r.state;
      served.push(...r.admitted.map((a) => a.projectId));
      expect(s.active.length).toBeLessThanOrEqual(3);
      // Every active project finishes its wave each pass.
      ps = ps.map((p) => (s.active.some((e) => e.projectId === p.id) ? { ...p, currentRoundId: `${p.id}-t${t}` } : p));
    }
    // Round-robin: the first 16 admissions are the 16 projects in start order, then the cycle repeats.
    expect(served.slice(0, 16)).toEqual(ids);
    expect(served.slice(16, 32)).toEqual(ids);
    const counts = ids.map((id) => served.filter((x) => x === id).length);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
  });
});

describe('ProjectAdmission (stored)', () => {
  it('keeps the active set and the queue order across a worker restart', async () => {
    const area = memoryArea();
    const ps = names(5).map((id, i) => proj(id, { createdAt: i }));
    const a = new ProjectAdmission({ area, maxActive: () => 2 });
    await a.sync(ps, 100);
    const before = await a.view();
    const restarted = new ProjectAdmission({ area, maxActive: () => 2 });
    expect(await restarted.view()).toEqual(before);
    expect(before.queue.map((q) => [q.projectId, q.position])).toEqual([
      ['Project C', 1],
      ['Project D', 2],
      ['Project E', 3],
    ]);
    // After the restart the queue continues in order.
    await restarted.sync(ps.map((p) => (p.id === 'Project A' ? { ...p, status: 'paused' as const } : p)), 200);
    expect((await restarted.view()).active.map((e) => e.projectId)).toEqual(['Project B', 'Project C']);
    expect(Object.keys(area.data)).toEqual([PROJECT_ADMISSION_KEY]);
    expect(JSON.stringify(area.data)).not.toMatch(/https?:/);
  });

  it('mayStep: a project started between ticks queues behind waiting ones and is admitted only with a free slot', async () => {
    const onAdmit: [string, number][] = [];
    const a = new ProjectAdmission({ maxActive: () => 1, onAdmit: (id, ms) => onAdmit.push([id, ms]) });
    expect(await a.mayStep(proj('Project A'), 10)).toBe(true);
    expect(await a.mayStep(proj('Project B'), 20)).toBe(false);
    expect(await a.mayStep(proj('Project A'), 21)).toBe(true);
    expect((await a.view()).queue.map((q) => q.projectId)).toEqual(['Project B']);
    expect(await a.mayStep(proj('Project C', { status: 'paused' }), 22)).toBe(false);
    await a.sync([proj('Project A', { status: 'paused' }), proj('Project B')], 50);
    expect(await a.mayStep(proj('Project B'), 51)).toBe(true);
    expect(onAdmit).toEqual([
      ['Project A', 0],
      ['Project B', 30],
    ]);
  });

  it('clear (emergency stop) empties every slot and the queue; the limit follows the setting', async () => {
    const area = memoryArea();
    let max = 2;
    const a = new ProjectAdmission({ area, maxActive: () => max });
    const ps = names(4).map((id) => proj(id));
    await a.sync(ps, 1);
    expect((await a.view()).active).toHaveLength(2);
    max = 4;
    await a.sync(ps, 2);
    expect((await a.view()).active).toHaveLength(4);
    await a.clear();
    expect(await a.view()).toMatchObject({ active: [], queue: [] });
    await expect(new ProjectAdmission({ area, maxActive: () => 4 }).view()).resolves.toMatchObject({ active: [], queue: [] });
  });

  it('a storage failure never stops admission', async () => {
    const area: KeyValueArea = { get: async () => Promise.reject(new Error('quota')), set: async () => Promise.reject(new Error('quota')) };
    const a = new ProjectAdmission({ area, maxActive: () => 1 });
    expect(await a.mayStep(proj('Project A'), 1)).toBe(true);
    expect(await a.mayStep(proj('Project B'), 1)).toBe(false);
  });

  it('ignores a corrupt stored value', async () => {
    const area = memoryArea();
    area.data[PROJECT_ADMISSION_KEY] = { version: 1, active: 'nope' };
    const a = new ProjectAdmission({ area, maxActive: () => 3 });
    expect(await a.view()).toMatchObject({ active: [], queue: [], max: 3 });
  });
});
