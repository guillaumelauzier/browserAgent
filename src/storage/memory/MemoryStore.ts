import { requestToPromise, transactionDone } from '../indexeddb/db';
import { createRecord, idOf, isExpired, isTrusted, parseStoredRecord, rejectRecord, retentionOf, reviseRecord, verifyRecord } from './records';
import { MemoryError, type MemoryQuery, type MemoryRecord, type MemoryRevision, type NewMemoryRecord, type VerificationEvidenceInput } from './types';

/**
 * Memory lives in its own IndexedDB database, separate from the task/research
 * database: it has its own lifecycle (the user can wipe all memory without
 * touching tasks) and its own schema version, so memory migrations never
 * interleave with the main schema's.
 */
export const MEMORY_DB_NAME = 'browser-intelligence-agent-memory';
export const MEMORY_DB_VERSION = 1;
const RECORDS = 'records';

function migrateDb(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) {
    db.createObjectStore(RECORDS, { keyPath: 'key' }).createIndex('projectId', 'projectId');
  }
}

export function openMemoryDatabase(name: string = MEMORY_DB_NAME, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, MEMORY_DB_VERSION);
    req.onupgradeneeded = (e) => migrateDb(req.result, e.oldVersion);
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open memory database'));
    req.onblocked = () => reject(new Error('Memory database open blocked by another connection'));
  });
}

/**
 * Records are keyed by project and id together, so the same id in two
 * projects are two records and no lookup can cross a project boundary.
 */
const keyOf = (projectId: string, id: string) => `${projectId}\u0000${id}`;
type Stored = MemoryRecord & { key: string };

export interface MemoryStoreDeps {
  getDb: () => Promise<IDBDatabase>;
  now?: () => number;
  newId?: () => string;
}

/** Local persistence and the only write path for memory records. */
export class MemoryStore {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly d: MemoryStoreDeps) {
    this.now = d.now ?? Date.now;
    this.newId = d.newId ?? (() => crypto.randomUUID());
  }

  /** Saves a new record; always a hypothesis until `verify`. */
  async create(input: NewMemoryRecord): Promise<MemoryRecord> {
    return (await this.createAll([input]))[0]!;
  }

  /** Saves new records together, in one transaction: if any is invalid or cannot be stored, none is. */
  async createAll(inputs: readonly NewMemoryRecord[]): Promise<MemoryRecord[]> {
    const now = this.now();
    const records = inputs.map((input) => createRecord(input, this.newId(), now));
    if (!records.length) return records;
    const db = await this.d.getDb();
    const tx = db.transaction(RECORDS, 'readwrite');
    const store = tx.objectStore(RECORDS);
    const done = transactionDone(tx);
    try {
      // add, not put: an id collision fails (and aborts the transaction) instead of overwriting.
      for (const record of records) store.add({ ...structuredClone(record), key: keyOf(record.projectId, record.id) } satisfies Stored);
    } catch (e) {
      // A throw from add() does not abort by itself: the records queued before it would still be committed.
      done.catch(() => undefined);
      tx.abort();
      throw e;
    }
    await done;
    return records;
  }

  /** A record in this project, or undefined (also when expired or unreadable). */
  async get(projectId: string, id: string): Promise<MemoryRecord | undefined> {
    const db = await this.d.getDb();
    const raw = await requestToPromise(db.transaction(RECORDS, 'readonly').objectStore(RECORDS).get(keyOf(idOf('projectId', projectId), idOf('id', id))));
    if (raw === undefined) return undefined;
    const parsed = parseStoredRecord(stripKey(raw));
    return parsed.ok && !isExpired(parsed.record, this.now()) ? parsed.record : undefined;
  }

  /** Changes content; with `expectedRevision`, refuses (`conflict`) when the record changed since the caller read it. */
  revise(projectId: string, id: string, patch: MemoryRevision, expectedRevision?: number): Promise<MemoryRecord> {
    return this.update(projectId, id, (r, now) => {
      if (expectedRevision !== undefined && r.revision !== expectedRevision) throw new MemoryError('conflict', `record is at revision ${r.revision}, the edit was made on revision ${expectedRevision}`);
      return reviseRecord(r, patch, now);
    });
  }

  /** Marks the record verified with evidence gathered for `expectedRevision`. */
  verify(projectId: string, id: string, evidence: readonly VerificationEvidenceInput[], expectedRevision: number): Promise<MemoryRecord> {
    return this.update(projectId, id, (r, now) => verifyRecord(r, evidence, expectedRevision, now));
  }

  reject(projectId: string, id: string, reason: string): Promise<MemoryRecord> {
    return this.update(projectId, id, (r, now) => rejectRecord(r, reason, now));
  }

  setRetention(projectId: string, id: string, retention: MemoryRecord['retention']): Promise<MemoryRecord> {
    return this.update(projectId, id, (r, now) => ({ ...r, retention: retentionOf(retention, now), updatedAt: now }));
  }

  /** Records of one project only, newest first; expired and unreadable records are never returned. */
  async query(q: MemoryQuery): Promise<MemoryRecord[]> {
    const projectId = idOf('projectId', q.projectId);
    const now = this.now();
    const db = await this.d.getDb();
    const raw = await requestToPromise(db.transaction(RECORDS, 'readonly').objectStore(RECORDS).index('projectId').getAll(projectId));
    const out: MemoryRecord[] = [];
    for (const value of raw) {
      const parsed = parseStoredRecord(stripKey(value));
      if (!parsed.ok) continue;
      const r = parsed.record;
      if (r.projectId !== projectId || isExpired(r, now)) continue;
      if (q.trustedOnly && !isTrusted(r, now)) continue;
      if (q.kinds && !q.kinds.includes(r.kind)) continue;
      if (q.tags && !q.tags.every((t) => r.tags.includes(t.toLowerCase()))) continue;
      out.push(r);
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return q.limit !== undefined ? out.slice(0, Math.max(0, q.limit)) : out;
  }

  /** Ids of every project that has at least one stored record (readable or not), sorted. */
  async listProjects(): Promise<string[]> {
    const db = await this.d.getDb();
    const index = db.transaction(RECORDS, 'readonly').objectStore(RECORDS).index('projectId');
    return new Promise((resolve, reject) => {
      const out: string[] = [];
      const req = index.openKeyCursor(null, 'nextunique');
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return resolve(out);
        if (typeof c.key === 'string') out.push(c.key);
        c.continue();
      };
      req.onerror = () => reject(req.error ?? new Error('Failed to list memory projects'));
    });
  }

  /** Deletes one record (whatever its schema version). Returns whether it existed. */
  async delete(projectId: string, id: string): Promise<boolean> {
    const db = await this.d.getDb();
    const tx = db.transaction(RECORDS, 'readwrite');
    const store = tx.objectStore(RECORDS);
    const key = keyOf(idOf('projectId', projectId), idOf('id', id));
    const existed = (await requestToPromise(store.count(key))) > 0;
    store.delete(key);
    await transactionDone(tx);
    return existed;
  }

  /** Deletes every record of a project, including unreadable or newer-schema ones. Returns the count. */
  async deleteProject(projectId: string): Promise<number> {
    const db = await this.d.getDb();
    const tx = db.transaction(RECORDS, 'readwrite');
    const store = tx.objectStore(RECORDS);
    const keys = await requestToPromise(store.index('projectId').getAllKeys(idOf('projectId', projectId)));
    for (const k of keys) store.delete(k);
    await transactionDone(tx);
    return keys.length;
  }

  /** Removes records whose retention has expired. Returns the count. */
  async purgeExpired(): Promise<number> {
    const now = this.now();
    const db = await this.d.getDb();
    const tx = db.transaction(RECORDS, 'readwrite');
    const store = tx.objectStore(RECORDS);
    const all = (await requestToPromise(store.getAll())) as unknown[];
    let removed = 0;
    for (const value of all) {
      const v = value as Partial<Stored>;
      const r = v.retention;
      if (typeof v.key === 'string' && r && r.kind === 'ttl' && typeof r.expiresAt === 'number' && r.expiresAt <= now) {
        store.delete(v.key);
        removed++;
      }
    }
    await transactionDone(tx);
    return removed;
  }

  /** Deletes all memory, in every project. */
  async clear(): Promise<void> {
    const db = await this.d.getDb();
    const tx = db.transaction(RECORDS, 'readwrite');
    tx.objectStore(RECORDS).clear();
    await transactionDone(tx);
  }

  /** Read-modify-write in one transaction, so concurrent updates cannot interleave. */
  private async update(projectId: string, id: string, change: (r: MemoryRecord, now: number) => MemoryRecord): Promise<MemoryRecord> {
    const key = keyOf(idOf('projectId', projectId), idOf('id', id));
    const now = this.now();
    const db = await this.d.getDb();
    const tx = db.transaction(RECORDS, 'readwrite');
    const store = tx.objectStore(RECORDS);
    const raw = await requestToPromise(store.get(key));
    try {
      if (raw === undefined) throw new MemoryError('not_found', 'no such memory record in this project');
      const parsed = parseStoredRecord(stripKey(raw));
      if (!parsed.ok) throw new MemoryError(parsed.unsupportedVersion ? 'unsupported_version' : 'invalid', `stored record cannot be changed: ${parsed.reason}`);
      if (isExpired(parsed.record, now)) throw new MemoryError('not_found', 'memory record has expired');
      const next = change(parsed.record, now);
      if (next !== parsed.record || parsed.migrated) store.put({ ...structuredClone(next), key } satisfies Stored);
      await transactionDone(tx);
      return next;
    } catch (e) {
      try {
        tx.abort();
      } catch {
        // already finished
      }
      throw e;
    }
  }
}

function stripKey(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const { key: _k, ...rest } = value as Record<string, unknown>;
  return rest;
}
