import { describe, expect, it } from 'vitest';
import { openDatabase, requestToPromise, STORES } from '../../src/storage/indexeddb/db';
import { IndexedDbWorkflowDefinitionRepository, MemoryWorkflowDefinitionRepository, type WorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { sampleWorkflow } from '../workflowFixtures';

let dbCounter = 0;
const repos: [string, () => Promise<{ repo: WorkflowDefinitionRepository; db?: IDBDatabase }>][] = [
  ['memory', async () => ({ repo: new MemoryWorkflowDefinitionRepository(() => 42) })],
  [
    'indexeddb',
    async () => {
      const db = await openDatabase(`wf-defs-${++dbCounter}`);
      return { repo: new IndexedDbWorkflowDefinitionRepository(async () => db, () => 42), db };
    },
  ],
];

describe.each(repos)('workflow definition repository (%s)', (_name, make) => {
  it('publishes versions, returns the latest or a pinned one, and is idempotent for identical content', async () => {
    const { repo } = await make();
    expect((await repo.publish(sampleWorkflow())).kind).toBe('insert');
    // Same content, different key order: unchanged.
    const reordered = JSON.parse(JSON.stringify(sampleWorkflow())) as Record<string, unknown>;
    const { id, ...rest } = reordered;
    expect((await repo.publish({ ...rest, id })).kind).toBe('unchanged');
    expect((await repo.publish(sampleWorkflow({ version: 3, name: 'v3' }))).kind).toBe('insert');
    expect(await repo.versions('lookup-orders')).toEqual([1, 3]);
    expect((await repo.get('lookup-orders'))?.name).toBe('v3');
    expect((await repo.get('lookup-orders', 1))?.name).toBe('Look up orders');
    expect(await repo.get('lookup-orders', 2)).toBeUndefined();
    expect(await repo.get('other')).toBeUndefined();
  });

  it('never overwrites a published version and refuses going backwards', async () => {
    const { repo } = await make();
    await repo.publish(sampleWorkflow({ version: 2 }));
    await expect(repo.publish(sampleWorkflow({ version: 2, name: 'changed' }))).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(repo.publish(sampleWorkflow({ version: 1 }))).rejects.toMatchObject({ code: 'INVALID_STATE', details: { latest: 2 } });
    expect((await repo.get('lookup-orders'))?.name).toBe('Look up orders');
    expect(await repo.versions('lookup-orders')).toEqual([2]);
  });

  it('refuses invalid definitions without storing anything', async () => {
    const { repo } = await make();
    await expect(repo.publish(sampleWorkflow({ steps: [] }))).rejects.toMatchObject({ code: 'INVALID_ACTION', details: { errors: [{ path: 'steps' }] } });
    await expect(repo.publish('not a workflow')).rejects.toMatchObject({ code: 'INVALID_ACTION' });
    expect(await repo.versions('lookup-orders')).toEqual([]);
  });
});

describe('IndexedDB workflow definitions', () => {
  it('refuses a tampered stored record when read back', async () => {
    const db = await openDatabase(`wf-defs-${++dbCounter}`);
    const repo = new IndexedDbWorkflowDefinitionRepository(async () => db);
    await repo.publish(sampleWorkflow());
    const tx = db.transaction(STORES.workflows, 'readwrite');
    const store = tx.objectStore(STORES.workflows);
    const rec = (await requestToPromise(store.get('lookup-orders@1'))) as { definition: { steps: unknown[] } };
    rec.definition.steps.push({ id: 'evil', type: 'action', action: { type: 'navigate', url: 'https://evil.invalid/' }, idempotent: true });
    store.put(rec);
    await new Promise((r) => (tx.oncomplete = r));
    await expect(repo.get('lookup-orders')).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('serialises concurrent publishes of the same version', async () => {
    const db = await openDatabase(`wf-defs-${++dbCounter}`);
    const repo = new IndexedDbWorkflowDefinitionRepository(async () => db);
    const results = await Promise.allSettled([repo.publish(sampleWorkflow({ name: 'A' })), repo.publish(sampleWorkflow({ name: 'B' }))]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await repo.versions('lookup-orders')).toEqual([1]);
  });
});
