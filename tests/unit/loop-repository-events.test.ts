import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { EVENT_PRUNE_SLACK, IndexedDbLoopRepository, MAX_EVENTS_PER_PROJECT } from '../../src/research/loop/LoopRepository';
import type { LoopEvent, LoopProject } from '../../src/research/loop/types';

const project = (id: string) => ({ id, createdAt: 1 }) as unknown as LoopProject;
const ev = (projectId: string, k: number): LoopEvent => ({ id: `${projectId}-ev-${k}`, projectId, at: 1_900_000_000_000 + k, level: 'info', message: `Synthetic event ${k}.` });

async function repoWithSpy() {
  const db = await openDatabase(`loop-events-${Math.random()}`, new IDBFactory());
  const index = db.transaction('loopEvents', 'readonly').objectStore('loopEvents').index('projectId');
  const proto = Object.getPrototypeOf(index) as { getAll: (...a: unknown[]) => unknown };
  const original = proto.getAll;
  let fullReads = 0;
  proto.getAll = function (this: unknown, ...a: unknown[]) {
    fullReads++;
    return original.apply(this, a);
  };
  return { db, repo: new IndexedDbLoopRepository(() => Promise.resolve(db)), reads: () => fullReads, restore: () => (proto.getAll = original) };
}

describe('IndexedDbLoopRepository.addEvent (amortized cap)', { timeout: 30_000 }, () => {
  it('appends without reading the project history until the prune threshold', async () => {
    const { db, repo, reads, restore } = await repoWithSpy();
    try {
      await repo.putProject(project('p-a'));
      for (let k = 0; k < MAX_EVENTS_PER_PROJECT + EVENT_PRUNE_SLACK; k++) await repo.addEvent(ev('p-a', k));
      expect(reads()).toBe(0);
      await repo.addEvent(ev('p-a', MAX_EVENTS_PER_PROJECT + EVENT_PRUNE_SLACK));
      expect(reads()).toBe(1);
      const stored = await new Promise<number>((res) => {
        const r = db.transaction('loopEvents', 'readonly').objectStore('loopEvents').index('projectId').count('p-a');
        r.onsuccess = () => res(r.result);
      });
      expect(stored).toBe(MAX_EVENTS_PER_PROJECT);
    } finally {
      restore();
      db.close();
    }
  });

  it('detail() never shows more than the cap and keeps the newest events; other projects are untouched', async () => {
    const { db, repo, restore } = await repoWithSpy();
    try {
      await repo.putProject(project('p-a'));
      await repo.putProject(project('p-b'));
      const extra = 50;
      for (let k = 0; k < MAX_EVENTS_PER_PROJECT + extra; k++) await repo.addEvent(ev('p-a', k));
      for (let k = 0; k < 3; k++) await repo.addEvent(ev('p-b', k));
      const a = (await repo.detail('p-a', 10_000))!;
      expect(a.events).toHaveLength(MAX_EVENTS_PER_PROJECT);
      expect(a.events[0]!.id).toBe(`p-a-ev-${extra}`);
      expect(a.events.at(-1)!.id).toBe(`p-a-ev-${MAX_EVENTS_PER_PROJECT + extra - 1}`);
      expect((await repo.detail('p-b'))!.events).toHaveLength(3);
      expect((await repo.detail('p-a'))!.events).toHaveLength(300);
    } finally {
      restore();
      db.close();
    }
  });
});
