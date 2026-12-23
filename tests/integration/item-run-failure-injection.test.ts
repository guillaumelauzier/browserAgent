// Failure injection around every external action of an item run (issue #345).
import { describe, expect, it } from 'vitest';
import { dyingDeps, Harness, issue, job, page, plan, ports, sheetRow, STOP_POINTS, type Item } from '../itemRunFixtures';

const items = (): Item[] => [page(1), sheetRow('row-7'), issue('issue-a'), job('posting-3'), page(2)];
const TARGETS = [['Sheet write', 'row-7'], ['issue creation', 'issue-a'], ['job submission', 'posting-3']] as const;
const settle = 60_000;

async function crashAt(h: Harness, id: string, point: (typeof STOP_POINTS)[number]) {
  const { deps, died } = dyingDeps(h, id, point);
  const first = await h.open(plan(items()), deps);
  void first.drive();
  await died;
  h.clock.t += settle;
}

describe.each(TARGETS)('worker stopped around a %s', (_name, id) => {
  it.each(STOP_POINTS)('%s: every action happens exactly once when it can be looked up', async (point) => {
    const h = new Harness();
    await crashAt(h, id, point);
    const before = h.world.effects.length;

    const run = await h.open(plan(items()));
    expect(run.status).toBe('paused');
    expect(h.world.effects).toHaveLength(before); // opening a run sends nothing
    await run.resume();
    const report = await run.drive();

    expect(report.status).toBe('completed');
    expect(report.unresolved).toEqual([]);
    for (const w of ['row-7', 'issue-a', 'posting-3']) expect(h.world.effects.filter((e) => e.destination.endsWith(`/${w}`))).toHaveLength(1);
    expect(h.world.reads).toEqual(['page-1', 'page-2']);
    // Nothing the first worker confirmed is done again, and the report tells the two apart.
    expect(report.skippedAlreadyDone + report.completedNow).toBe(5);
    expect(report.skippedAlreadyDone).toBeGreaterThanOrEqual(1);
    expect(report.restart).toMatchObject({ count: 1, interrupted: ['before intent stored', 'after outcome stored'].includes(point) ? 0 : 1 });
  });

  it.each(STOP_POINTS)('%s: an outcome that cannot be looked up is held, never repeated', async (point) => {
    const h = new Harness();
    h.world.searchable = false;
    await crashAt(h, id, point);
    const sent = h.world.effects.filter((e) => e.destination.endsWith(`/${id}`)).length;

    const run = await h.open(plan(items()));
    await run.resume();
    const report = await run.drive();
    const after = h.world.effects.filter((e) => e.destination.endsWith(`/${id}`)).length;
    expect(after).toBeLessThanOrEqual(1);

    const ambiguous = !['before intent stored', 'after outcome stored'].includes(point);
    if (!ambiguous) {
      expect(report.status).toBe('completed');
      expect(after).toBe(1);
      return;
    }
    expect(after).toBe(sent);
    expect(report).toMatchObject({ status: 'paused', pauseReason: 'needs_person', counts: { held: 1, confirmed: 4 } });
    expect(report.unresolved).toMatchObject([{ itemId: id, state: 'held', why: 'outcome_unknown' }]);

    // Held survives another restart and another resume.
    const again = await h.open(plan(items()));
    await again.resume();
    expect((await again.drive()).counts.held).toBe(1);
    expect(h.world.effects.filter((e) => e.destination.endsWith(`/${id}`))).toHaveLength(sent);

    // The person's answer settles it; the same click twice does nothing more.
    const { attempt } = again.item(id)!;
    await again.resolve(id, attempt, sent ? 'done' : 'send');
    await expect(again.resolve(id, attempt, 'send')).rejects.toThrow(/not waiting/);
    await again.resume();
    expect((await again.drive()).status).toBe('completed');
    expect(h.world.effects.filter((e) => e.destination.endsWith(`/${id}`))).toHaveLength(1);
  });

  it.each(['before', 'after'] as const)('the action fails immediately %s it lands, without a restart: it happens once', async (when) => {
    for (const searchable of [true, false]) {
      const h = new Harness();
      h.world.searchable = searchable;
      let failed = false;
      const write = ports(h.world, {
        write: async (i, ctx) => {
          await ctx.submit(async (key) => {
            const inject = i.id === id && !failed;
            if (inject) failed = true;
            if (inject && when === 'before') throw new TypeError('Failed to fetch');
            const receipt = h.world.apply(i, key);
            if (inject) throw new TypeError('Failed to fetch');
            return receipt;
          });
        },
      });
      const run = await h.open(plan(items()), { ports: write });
      const report = await run.drive();
      const n = h.world.effects.filter((e) => e.destination.endsWith(`/${id}`)).length;
      if (searchable) {
        expect(report.status).toBe('completed');
        expect(n).toBe(1);
      } else {
        expect(report.unresolved).toMatchObject([{ itemId: id, why: 'outcome_unknown' }]);
        expect(n).toBe(when === 'before' ? 0 : 1);
      }
    }
  });

  it.each(['intent', 'outcome'] as const)('storage refuses the %s: this worker stops and the next one reconciles', async (what) => {
    const h = new Harness();
    const repo = h.repo();
    const commit = repo.commit.bind(repo);
    let armed = true;
    repo.commit = async (q) => {
      const s = q.items?.find((i) => i.itemId === id)?.state;
      if (armed && s === (what === 'intent' ? 'submitting' : 'confirmed')) {
        armed = false;
        throw new Error('QuotaExceededError');
      }
      return commit(q);
    };
    const first = await h.open(plan(items()), { repo });
    await expect(first.drive()).rejects.toThrow(/Quota/);
    expect(h.world.effects.filter((e) => e.destination.endsWith(`/${id}`))).toHaveLength(what === 'intent' ? 0 : 1);
    await expect(first.drive()).rejects.toThrow(/Quota/);

    h.clock.t += settle;
    const run = await h.open(plan(items()));
    await run.resume();
    expect((await run.drive()).status).toBe('completed');
    expect(h.world.effects).toHaveLength(3);
  });
});

it('a restart while reconciling, and repeated restarts, never add an action', async () => {
  const h = new Harness();
  await crashAt(h, 'issue-a', 'after action');
  for (let i = 1; i <= 3; i++) {
    const run = await h.open(plan(items()), { ports: ports(h.world, { reconcile: async () => { throw new TypeError('offline'); } }), retry: { maxAttempts: 9 } });
    expect(run.report()).toMatchObject({ status: 'paused', restart: { count: i }, unresolved: [{ itemId: 'issue-a', why: 'uncertain' }] });
    h.clock.t += 120_000;
  }
  const run = await h.open(plan(items()));
  expect(run.item('issue-a')).toMatchObject({ state: 'confirmed', settledBy: 'reconciliation', receipt: { destination: 'issue:example/issue-a' } });
  expect(h.world.count('issue:example/issue-a')).toBe(1);
});
