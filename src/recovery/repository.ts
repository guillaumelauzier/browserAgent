/**
 * Persistence of item runs (issue #345), in a database of its own. Every
 * commit checks and renews the worker's lease in the same transaction that
 * writes, so a worker that lost the run cannot change its records. Lease
 * rules are the fenced ones of src/research/orchestration/leases.ts.
 */
import { decideRenew, type LeaseRecord } from '../research/orchestration/leases';
import { requestToPromise, transactionDone } from '../storage/indexeddb/db';
import { RunLeaseLost } from './rules';
import type { ItemRecord, RunRecord } from './types';

export const RECOVERY_DB_NAME = 'browser-intelligence-agent-item-runs';
export const RECOVERY_DB_VERSION = 1;
const RUNS = 'runs';
const ITEMS = 'items';
const LEASES = 'leases';

export const itemKey = (runId: string, itemId: string): string => JSON.stringify([runId, itemId]);

export interface CommitRequest {
  runId: string;
  holder: string;
  fencingToken: number;
  now: number;
  ttlMs: number;
  run?: RunRecord;
  items?: readonly ItemRecord[];
}

export interface RecoveryRepository {
  /** Reads, decides and writes the run's lease atomically. */
  lease<R>(runId: string, decide: (rec: LeaseRecord | undefined) => { next?: LeaseRecord; result: R }): Promise<R>;
  load(runId: string): Promise<{ run: RunRecord; items: ItemRecord[] } | undefined>;
  /** Every stored run, newest first: how unfinished runs are found when the worker starts. */
  list(): Promise<RunRecord[]>;
  /** Writes all of it or nothing, and renews the lease. Throws RunLeaseLost unless the lease is still held. */
  commit(req: CommitRequest): Promise<void>;
  /** Deletes a run. False while a worker holds it. */
  delete(runId: string, now: number): Promise<boolean>;
}

const renew = (rec: LeaseRecord | undefined, q: CommitRequest): LeaseRecord => {
  const { next, result } = decideRenew(rec, { conversationKey: q.runId, holder: q.holder, fencingToken: q.fencingToken, now: q.now, ttlMs: q.ttlMs });
  if (!result.ok || !next) throw new RunLeaseLost(result.ok ? 'unknown' : result.reason);
  return next;
};
const byIndex = (a: ItemRecord, b: ItemRecord) => a.index - b.index;
const newestFirst = (a: RunRecord, b: RunRecord) => b.updatedAt - a.updatedAt;
const heldNow = (rec: LeaseRecord | undefined, now: number) => !!rec?.lease && rec.lease.expiresAt > now;

function migrate(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) {
    db.createObjectStore(RUNS, { keyPath: 'id' });
    db.createObjectStore(ITEMS, { keyPath: 'key' }).createIndex('runId', 'runId');
    db.createObjectStore(LEASES, { keyPath: 'conversationKey' });
  }
}

export function openRecoveryDatabase(name: string = RECOVERY_DB_NAME, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, RECOVERY_DB_VERSION);
    req.onupgradeneeded = (e) => migrate(req.result, e.oldVersion);
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open the item run database'));
    req.onblocked = () => reject(new Error('Item run database open blocked by another connection'));
  });
}

export class IndexedDbRecoveryRepository implements RecoveryRepository {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}

  async lease<R>(runId: string, decide: (rec: LeaseRecord | undefined) => { next?: LeaseRecord; result: R }): Promise<R> {
    const tx = (await this.getDb()).transaction(LEASES, 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore(LEASES);
    const { next, result } = decide((await requestToPromise(store.get(runId))) as LeaseRecord | undefined);
    if (next) store.put(next);
    await done;
    return result;
  }

  async load(runId: string) {
    const tx = (await this.getDb()).transaction([RUNS, ITEMS], 'readonly');
    const [run, items] = await Promise.all([requestToPromise(tx.objectStore(RUNS).get(runId)), requestToPromise(tx.objectStore(ITEMS).index('runId').getAll(runId))]);
    return run ? { run: run as RunRecord, items: (items as ItemRecord[]).sort(byIndex) } : undefined;
  }

  async list() {
    return ((await requestToPromise((await this.getDb()).transaction(RUNS, 'readonly').objectStore(RUNS).getAll())) as RunRecord[]).sort(newestFirst);
  }

  async commit(req: CommitRequest) {
    const tx = (await this.getDb()).transaction([RUNS, ITEMS, LEASES], 'readwrite');
    const done = transactionDone(tx);
    let failure: unknown;
    const leases = tx.objectStore(LEASES);
    const get = leases.get(req.runId);
    get.onsuccess = () => {
      try {
        leases.put(renew(get.result as LeaseRecord | undefined, req));
        if (req.run) tx.objectStore(RUNS).put(req.run);
        for (const i of req.items ?? []) tx.objectStore(ITEMS).put(i);
      } catch (e) {
        failure = e;
        tx.abort();
      }
    };
    try {
      await done;
    } catch (e) {
      throw failure ?? e;
    }
  }

  async delete(runId: string, now: number) {
    const tx = (await this.getDb()).transaction([RUNS, ITEMS, LEASES], 'readwrite');
    const done = transactionDone(tx);
    const free = !heldNow((await requestToPromise(tx.objectStore(LEASES).get(runId))) as LeaseRecord | undefined, now);
    if (free) {
      const items = tx.objectStore(ITEMS);
      for (const k of await requestToPromise(items.index('runId').getAllKeys(runId))) items.delete(k);
      tx.objectStore(RUNS).delete(runId);
      tx.objectStore(LEASES).delete(runId);
    }
    await done;
    return free;
  }
}

export class MemoryRecoveryRepository implements RecoveryRepository {
  readonly runs = new Map<string, RunRecord>();
  readonly items = new Map<string, ItemRecord>();
  readonly leases = new Map<string, LeaseRecord>();

  async lease<R>(runId: string, decide: (rec: LeaseRecord | undefined) => { next?: LeaseRecord; result: R }): Promise<R> {
    const { next, result } = decide(structuredClone(this.leases.get(runId)));
    if (next) this.leases.set(runId, structuredClone(next));
    return result;
  }
  async load(runId: string) {
    const run = this.runs.get(runId);
    return run ? structuredClone({ run, items: [...this.items.values()].filter((i) => i.runId === runId).sort(byIndex) }) : undefined;
  }
  async list() {
    return structuredClone([...this.runs.values()].sort(newestFirst));
  }
  async commit(req: CommitRequest) {
    const copy = structuredClone(req); // before any write: a value that cannot be stored changes nothing
    this.leases.set(req.runId, renew(this.leases.get(req.runId), copy));
    if (copy.run) this.runs.set(copy.run.id, copy.run);
    for (const i of copy.items ?? []) this.items.set(i.key, i);
  }
  async delete(runId: string, now: number) {
    if (heldNow(this.leases.get(runId), now)) return false;
    for (const [k, i] of this.items) if (i.runId === runId) this.items.delete(k);
    this.runs.delete(runId);
    this.leases.delete(runId);
    return true;
  }
}
