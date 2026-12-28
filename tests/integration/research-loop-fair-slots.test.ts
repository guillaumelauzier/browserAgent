/**
 * Fair use of scarce provider slots across projects (#36): a project that is
 * not being stepped never stalls another, and exact-mode projects take turns.
 * Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { conversationKeyOf } from '../../src/research/orchestration/registry';
import { DEFAULT_SCHEDULER_CONFIG, emptySchedulerState, planDispatch, planningView, type SchedulerConfig, type SchedulerState, type WorkItem } from '../../src/research/orchestration/scheduler';
import { exactLoops, waveReply } from './exactHarness';
import { pool } from './poolHarness';

function slots(n: number): SchedulerConfig {
  const c = structuredClone(DEFAULT_SCHEDULER_CONFIG);
  for (const p of ['perplexity', 'gemini'] as const) c.budgets[p] = { ...c.budgets[p], maxConcurrent: n, maxPerWindow: 200 };
  return c;
}

describe('exact-mode projects take turns for slots', () => {
  it.each([1, 2])('three projects, %i slot(s) per provider: no project gets ahead, every prompt is sent once', async (n) => {
    const h = await exactLoops(['Project A', 'Project B', 'Project C'], { waves: 1, reply: (_p, w) => waveReply(w) }, { config: slots(n) });
    for (const p of h.projects) await h.engine.start(p.id);
    await h.untilAll(() => h.sends.filter((s) => s.text === 'Next').length === 3);
    const owner = new Map(h.projects.flatMap((p, k) => p.rp.researchers.map((r) => [h.world.conv(r.conversationUrl!).url, { k, provider: r.provider }] as const)));
    const perplexity = h.sends.flatMap((s) => (owner.get(s.url)?.provider === 'perplexity' ? [owner.get(s.url)!.k] : []));
    expect(perplexity).toHaveLength(12);
    // Every project had its first turn before any had a third, and none is ever more than two prompts ahead.
    const count = [0, 0, 0];
    for (const k of perplexity) {
      count[k]!++;
      if (Math.max(...count) >= 3) expect(Math.min(...count)).toBeGreaterThanOrEqual(1);
      expect(Math.max(...count) - Math.min(...count)).toBeLessThanOrEqual(2);
    }
    for (const p of h.projects) for (const r of p.rp.researchers) expect(h.world.submissions(r.conversationUrl!)).toHaveLength(1);
  });
});

describe('a project that is not stepped does not stall another', () => {
  async function two(n: number) {
    const a = await pool({ tag: 'pa' });
    const b = await pool({ tag: 'pb', shared: a.shared, folderId: 'fixtureFolderB', registerRange: 'RegisterB!A1:H' });
    for (const x of [a, b]) {
      x.deps.orchestration!.scheduler.config = slots(n);
      await x.engine.linkRegistry(x.id, x.rp.id);
      await x.engine.start(x.id);
    }
    return { a, b };
  }
  const sent = (x: Awaited<ReturnType<typeof pool>>) => x.rp.researchers.map((r) => x.world.submissions(r.conversationUrl!).length);

  it('a paused pool project: its queued work gives way, its unfinished research keeps its slot until the lease ends, and it resumes', async () => {
    const { a, b } = await two(1);
    await a.until((p) => p.phase === 'researching');
    await a.step(1);
    expect(sent(a).reduce((x, y) => x + y)).toBe(2);
    await a.engine.pause(a.id);
    await b.until((p) => p.phase === 'researching');
    await b.step(20);
    // Research already sent may still be running at the provider: the cap holds.
    expect(sent(b)).toEqual([0, 0, 0, 0]);
    for (const r of a.rp.researchers) {
      const l = await a.leases.current(conversationKeyOf(r.conversationUrl)!, a.clock.now());
      if (l) a.clock.tick(l.expiresAt - a.clock.now() + 1);
    }
    await b.until((p) => p.phase === 'ready', 400);
    expect(sent(b)).toEqual([1, 1, 1, 1]);
    // The paused project kept its place and its records.
    expect((await a.schedulerStore.load())!.queue.map((i) => i.projectId)).toEqual(['prj-pa', 'prj-pa']);
    await a.engine.resume(a.id);
    // Its research passed the time limit while paused: the owner keeps waiting (nothing is sent again).
    await a.step(1);
    const timedOut = (await a.engine.view(a.id)).assignments.filter(x => x.status === 'timed_out');
    expect(timedOut).toHaveLength(2);
    for (const assignment of timedOut) await a.engine.retryAgent(a.id, assignment.agent, { assignmentId: assignment.id, turnId: assignment.turnIds.at(-1) });
    for (let k = 0; k < 100; k++) await a.step();
    expect((await a.engine.view(a.id)).assignments.map((x) => x.status)).toEqual(Array(4).fill('completed'));
    expect(sent(a)).toEqual([1, 1, 1, 1]);
  });
});

describe('finished research frees its slot at once', () => {
  it('a project that stops right after a researcher finished does not keep that slot', async () => {
    const a = await pool({ tag: 'pa' });
    const b = await pool({ tag: 'pb', shared: a.shared, folderId: 'fixtureFolderB', registerRange: 'RegisterB!A1:H' });
    for (const x of [a, b]) {
      x.deps.orchestration!.scheduler.config = slots(1);
      await x.engine.linkRegistry(x.id, x.rp.id);
      await x.engine.start(x.id);
    }
    const done = async () => (await a.engine.view(a.id)).assignments.filter((x) => x.status === 'completed');
    for (let i = 0; i < 200 && !(await done()).length; i++) await a.step();
    const finished = await done();
    expect(finished.length).toBeGreaterThan(0);
    await a.engine.pause(a.id);
    const running = (await a.schedulerStore.load())!.running.map((r) => r.item.id);
    for (const x of finished) {
      expect(running).not.toContain(x.v2!.workItemId);
      expect(await a.leases.current(x.v2!.conversationKey, a.clock.now())).toBeUndefined();
    }
    // No lease has to run out first: the other project uses the freed provider now.
    const provider = finished[0]!.agent;
    const theirs = b.rp.researchers.filter((r) => r.provider === provider);
    for (let i = 0; i < 40; i++) await b.step();
    expect(theirs.some((r) => b.world.submissions(r.conversationUrl!).length === 1)).toBe(true);
  });
});

describe('planningView', () => {
  const NOW = 1_000_000;
  const item = (p: string, n: number): WorkItem => ({ id: `${p}/w/${n}`, projectId: p, waveId: 'w', assignmentId: String(n), agentId: `px-${n}`, provider: 'perplexity', conversationKey: `perplexity:${p}-${n}`, priority: 50, enqueuedAt: n });
  const state: SchedulerState = { ...emptySchedulerState(), queue: [item('a', 2), item('b', 1)], running: [{ item: item('a', 1), startedAt: 1 }] };
  const onlyB = (p: string) => p === 'b';
  const lease = (expiresAt: number, projectId = 'a') => [{ conversationKey: 'perplexity:a-1', projectId, expiresAt }];

  it('leaves out queued items of a project that cannot start, and its running items without a live lease', () => {
    const before = structuredClone(state);
    expect(planDispatch(state, slots(1), NOW).start).toEqual([]);
    expect(planDispatch(planningView(state, onlyB, [], NOW), slots(1), NOW).start.map((i) => i.id)).toEqual(['b/w/1']);
    expect(planDispatch(planningView(state, onlyB, lease(NOW), NOW), slots(1), NOW).start).toHaveLength(1);
    expect(state).toEqual(before);
  });

  it('keeps the slot of research whose lease is live, and changes nothing for projects that can start', () => {
    expect(planDispatch(planningView(state, onlyB, lease(NOW + 1), NOW), slots(1), NOW).start).toEqual([]);
    expect(planningView(state, onlyB, lease(NOW + 1, 'b'), NOW).running).toEqual([]);
    expect(planningView(state, () => true, [], NOW)).toEqual(state);
  });
});
