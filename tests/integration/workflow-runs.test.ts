import { describe, expect, it } from 'vitest';
import { openDatabase, requestToPromise, STORES } from '../../src/storage/indexeddb/db';
import { IndexedDbWorkflowRunRepository, MemoryWorkflowRunRepository, WorkflowRunLedger, type WorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import type { WorkflowRun } from '../../src/workflows/types';

let n = 0;
const run = (id: string, over: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id,
  workflowId: 'lookup-orders',
  workflowVersion: 1,
  inputs: {},
  status: 'running',
  cursor: { stepPath: [] },
  startedAt: 1,
  updatedAt: 1,
  log: [],
  ...over,
});

const makers: [string, () => Promise<{ repo: WorkflowRunRepository; reopen: () => Promise<WorkflowRunRepository> }>][] = [
  [
    'memory',
    async () => {
      const repo = new MemoryWorkflowRunRepository();
      return { repo, reopen: async () => repo };
    },
  ],
  [
    'indexeddb',
    async () => {
      // Reopening the database by name simulates a service-worker restart.
      const name = `wf-runs-${++n}`;
      const db = await openDatabase(name);
      return {
        repo: new IndexedDbWorkflowRunRepository(async () => db),
        reopen: async () => {
          db.close();
          const db2 = await openDatabase(name);
          return new IndexedDbWorkflowRunRepository(async () => db2);
        },
      };
    },
  ],
];

describe.each(makers)('workflow run persistence (%s)', (_name, make) => {
  it('survives a restart: completed steps stay settled, the interrupted side effect needs a person', async () => {
    const { repo, reopen } = await make();
    let t = 100;
    const ledger = new WorkflowRunLedger(repo, () => ++t);
    await ledger.create(run('r1'));
    await ledger.begin('r1', { stepPath: ['open'], idempotent: true });
    await ledger.finish('r1', { stepPath: ['open'] }, { ok: true, output: { rows: 2 } });
    await ledger.begin('r1', { stepPath: ['each', 'submit'], iterations: [0], idempotent: false });
    // Worker dies here: the intent is persisted, the outcome never is.

    const repo2 = await reopen();
    const after = new WorkflowRunLedger(repo2, () => ++t);
    expect(await after.reconcileAll()).toEqual(['r1']);
    const r1 = (await repo2.getRun('r1'))!;
    expect(r1.status).toBe('paused');
    expect(r1.pending).toMatchObject({ stepPath: ['each', 'submit'], iterations: [0] });
    expect(r1.cursor).toEqual({ stepPath: ['each', 'submit'], iterations: [0] });
    expect((await repo2.checkpoints('r1')).map((c) => c.state)).toEqual(['intent', 'completed', 'intent', 'uncertain']);
    await expect(after.resume('r1')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    // A second start-up reconciliation is a no-op.
    expect(await after.reconcileAll()).toEqual([]);

    await after.resolve('r1', 'mark_done');
    expect((await after.resume('r1')).status).toBe('running');
    await expect(after.begin('r1', { stepPath: ['each', 'submit'], iterations: [0], idempotent: false })).rejects.toThrow(/never repeated/);
    await expect(after.begin('r1', { stepPath: ['open'], idempotent: true })).rejects.toThrow(/never repeated/);
    await after.begin('r1', { stepPath: ['each', 'submit'], iterations: [1], idempotent: false });
  });

  it('does not touch finished runs and reconciles several runs independently', async () => {
    const { repo } = await make();
    const ledger = new WorkflowRunLedger(repo, () => 50);
    await ledger.create(run('done', { status: 'completed' }));
    await ledger.create(run('paused', { status: 'paused' }));
    await ledger.create(run('busy'));
    await ledger.begin('busy', { stepPath: ['reload'], idempotent: true });
    expect((await ledger.reconcileAll()).sort()).toEqual(['busy']);
    expect((await repo.getRun('busy'))!.pending).toBeUndefined();
    expect((await repo.checkpoints('busy')).at(-1)!.state).toBe('abandoned');
    expect((await repo.getRun('done'))!.status).toBe('completed');
    await expect(ledger.create(run('busy'))).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(ledger.begin('missing', { stepPath: ['x'], idempotent: true })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('commits atomically: a conflicting checkpoint leaves the run unchanged', async () => {
    const { repo } = await make();
    const ledger = new WorkflowRunLedger(repo, () => 7);
    await ledger.create(run('r'));
    await ledger.begin('r', { stepPath: ['a'], idempotent: true });
    const [cp] = await repo.checkpoints('r');
    const before = await repo.getRun('r');
    await expect(repo.commit({ run: { ...before!, status: 'failed' }, checkpoints: [cp!] })).rejects.toBeDefined();
    expect((await repo.getRun('r'))!.status).toBe('running');
    await expect(repo.commit({ run: run('r'), checkpoints: [{ ...cp!, id: 'other:1', runId: 'other', taskId: 'other' }] })).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('deletes a run with all its checkpoints and nothing else', async () => {
    const { repo } = await make();
    const ledger = new WorkflowRunLedger(repo, () => 7);
    await ledger.create(run('a'));
    await ledger.create(run('b'));
    await ledger.begin('a', { stepPath: ['s'], idempotent: true });
    await ledger.begin('b', { stepPath: ['s'], idempotent: true });
    await repo.deleteRun('a');
    expect(await repo.getRun('a')).toBeUndefined();
    expect(await repo.checkpoints('a')).toEqual([]);
    expect(await repo.checkpoints('b')).toHaveLength(1);
  });
});

describe('IndexedDB workflow runs', () => {
  it('uses the existing checkpoints store and taskId index without a schema change', async () => {
    const db = await openDatabase(`wf-runs-${++n}`);
    const repo = new IndexedDbWorkflowRunRepository(async () => db);
    const ledger = new WorkflowRunLedger(repo, () => 1);
    await ledger.create(run('x'));
    await ledger.begin('x', { stepPath: ['s'], idempotent: false });
    const keys = await requestToPromise(db.transaction(STORES.checkpoints, 'readonly').objectStore(STORES.checkpoints).index('taskId').getAllKeys('x'));
    expect(keys.sort()).toEqual(['run:x', 'x:00000001']);
  });

  it('two contexts racing to begin a step: exactly one commit wins', async () => {
    const db = await openDatabase(`wf-runs-${++n}`);
    const a = new WorkflowRunLedger(new IndexedDbWorkflowRunRepository(async () => db), () => 1);
    const b = new WorkflowRunLedger(new IndexedDbWorkflowRunRepository(async () => db), () => 1);
    await a.create(run('race'));
    const res = await Promise.allSettled([a.begin('race', { stepPath: ['s1'], idempotent: false }), b.begin('race', { stepPath: ['s2'], idempotent: false })]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await new IndexedDbWorkflowRunRepository(async () => db).checkpoints('race')).filter((c) => c.state === 'intent')).toHaveLength(1);
  });
});
