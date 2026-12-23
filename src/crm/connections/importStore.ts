/**
 * Local storage of an approved connections import (#358).
 *
 * Its own IndexedDB database, not the `crm` key of chrome.storage.local: that
 * key is rewritten as a whole on every change and shares a 10 MB quota, which
 * thousands of staged rows and their sync jobs would exhaust. Nothing is
 * written here before the owner approves the preview, and a row is deleted as
 * soon as its outcome is known.
 *
 * - `imports`: the one current import (progress and totals, no contact data);
 * - `rows`: rows still to write, and questions waiting for the owner;
 * - `jobs`: the verified-sync job being worked on, with its write intents;
 * - `written`: which columns earlier imports filled, under a keyed hash of
 *   the contact's identity (see suppression.ts), so a cell the owner emptied
 *   or a row they removed is not filled or added again.
 */
import { requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import type { LawfulBasis } from '../capture';
import { hasOpenIntent, scrubJobs } from '../store';
import type { CrmJobRepo, RowResultKind, SyncJob } from '../sync';
import type { CrmColumnKey } from '../types';
import type { ImportSummary, StagedRow, WrittenBefore } from './reconcile';

export const CONNECTIONS_DB_NAME = 'browser-intelligence-agent-connections';
export const CONNECTIONS_DB_VERSION = 1;
const DAY_MS = 86_400_000;

export type ImportStatus = 'running' | 'paused' | 'blocked' | 'needs_reconciliation' | 'completed' | 'cancelled';
export type RowOutcome = 'written' | Exclude<RowResultKind, 'verified'>;

export interface SourceDate {
  /** YYYY-MM-DD */
  date: string;
  /** Typed by the owner, or the file's own last-modified date. */
  origin: 'owner' | 'file';
}

export interface ImportRecord {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: ImportStatus;
  /** Worksheet and column mapping the owner approved the preview for. */
  sheetKey: string;
  schema: string;
  /** Data rows the sync engine reads for this import. */
  windowRows: number;
  sourceDate: SourceDate;
  basis: LawfulBasis;
  summary: Omit<ImportSummary, 'samples'>;
  /** Rows approved for writing, and what became of them. */
  approved: number;
  results: Partial<Record<RowOutcome, number>>;
  /** Rows that were not written, by line of the file. */
  notWritten: { line: number; result: RowOutcome; detail?: string }[];
  /** Lines handed to the current sync job. */
  chunk: number[];
  blockedReason?: string;
}

type StoredRow = StagedRow & { state: 'todo' | 'question' };
interface WrittenRecord extends WrittenBefore {
  id: string;
  hash: string;
  sheetKey: string;
}

const STORES = ['imports', 'rows', 'jobs', 'written'] as const;

function open(name: string, factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, CONNECTIONS_DB_VERSION);
    req.onupgradeneeded = (e) => {
      if (e.oldVersion >= 1) return;
      req.result.createObjectStore('imports', { keyPath: 'id' });
      req.result.createObjectStore('rows', { keyPath: 'line' }).createIndex('state', 'state');
      req.result.createObjectStore('jobs', { keyPath: 'id' });
      const written = req.result.createObjectStore('written', { keyPath: 'id' });
      written.createIndex('hash', 'hash');
      written.createIndex('sheetKey', 'sheetKey');
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open the connections import database'));
    req.onblocked = () => reject(new Error('Connections import database open blocked by another connection'));
  });
}

export class ConnectionsStore implements CrmJobRepo {
  private db?: Promise<IDBDatabase>;
  /** Changes when stored CRM data is deleted: a preview made before that is no longer valid. */
  generation = 0;

  constructor(private readonly o: { name?: string; factory?: IDBFactory } = {}) {}

  private getDb(): Promise<IDBDatabase> {
    return (this.db ??= open(this.o.name ?? CONNECTIONS_DB_NAME, this.o.factory ?? indexedDB).catch((e: unknown) => {
      delete this.db;
      throw e;
    }));
  }

  private async write(fn: (store: (name: (typeof STORES)[number]) => IDBObjectStore) => void | Promise<void>): Promise<void> {
    const tx = (await this.getDb()).transaction(STORES, 'readwrite');
    const done = transactionDone(tx);
    try {
      await fn((name) => tx.objectStore(name));
    } catch (e) {
      try {
        tx.abort();
      } catch {
        /* a failed request already aborted it */
      }
      await done.catch(() => undefined);
      throw e;
    }
    await done;
  }

  private async read<T>(name: (typeof STORES)[number], fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return requestToPromise(fn((await this.getDb()).transaction(name).objectStore(name)));
  }

  async current(): Promise<ImportRecord | undefined> {
    return (await this.read('imports', (s) => s.getAll() as IDBRequest<ImportRecord[]>))[0];
  }

  async save(record: ImportRecord): Promise<void> {
    await this.write((s) => void s('imports').put(record));
  }

  /** Replaces the previous import with an approved one, in one transaction. */
  async stage(record: ImportRecord, rows: readonly StagedRow[]): Promise<void> {
    await this.write((s) => {
      for (const name of ['imports', 'rows', 'jobs'] as const) s(name).clear();
      s('imports').put(record);
      for (const r of rows) s('rows').put({ ...r, state: r.disposition === 'ambiguous' ? 'question' : 'todo' } satisfies StoredRow);
    });
  }

  async next(limit: number): Promise<StagedRow[]> {
    return this.read('rows', (s) => s.index('state').getAll('todo', limit) as IDBRequest<StoredRow[]>);
  }

  async questions(limit: number): Promise<{ rows: StagedRow[]; total: number }> {
    const rows = await this.read('rows', (s) => s.index('state').getAll('question', limit) as IDBRequest<StoredRow[]>);
    return { rows, total: await this.read('rows', (s) => s.index('state').count('question')) };
  }

  /** The owner's answer to a question: add the row as a new contact, or leave it out. */
  async answer(line: number, add: boolean, record: ImportRecord): Promise<void> {
    await this.write(async (s) => {
      const row = (await requestToPromise(s('rows').get(line))) as StoredRow | undefined;
      if (!row || row.state !== 'question' || (add && !row.canAdd)) throw new Error('This question was already answered.');
      if (add) s('rows').put({ ...row, disposition: 'new', state: 'todo' } satisfies StoredRow);
      else s('rows').delete(line);
      s('imports').put(record);
    });
  }

  async rowsAt(lines: readonly number[]): Promise<StagedRow[]> {
    const store = (await this.getDb()).transaction('rows').objectStore('rows');
    return (await Promise.all(lines.map((l) => requestToPromise(store.get(l) as IDBRequest<StoredRow | undefined>)))).filter((r): r is StoredRow => !!r);
  }

  /** Records the outcome of a job's rows, forgets the rows and the job, and remembers what was written: all or nothing. */
  async settle(record: ImportRecord, lines: readonly number[], jobId: string, written: readonly { hash: string; fields: CrmColumnKey[] }[]): Promise<void> {
    await this.write(async (s) => {
      for (const l of lines) s('rows').delete(l);
      s('jobs').delete(jobId);
      s('imports').put(record);
      for (const w of written) {
        const id = `${record.sheetKey}:${w.hash}`;
        const prev = (await requestToPromise(s('written').get(id))) as WrittenRecord | undefined;
        s('written').put({ id, hash: w.hash, sheetKey: record.sheetKey, fields: [...new Set([...(prev?.fields ?? []), ...w.fields])] } satisfies WrittenRecord);
      }
    });
  }

  /** Columns filled by earlier imports into this worksheet, by hashed identity key. */
  async writtenBefore(sheetKey: string): Promise<Map<string, WrittenBefore>> {
    const all = await this.read('written', (s) => s.index('sheetKey').getAll(sheetKey) as IDBRequest<WrittenRecord[]>);
    return new Map(all.map((w) => [w.hash, { fields: w.fields }]));
  }

  /** The import's sync job, if one is under way. There is never more than one. */
  async openJob(): Promise<SyncJob | undefined> {
    return (await this.read('jobs', (s) => s.getAll() as IDBRequest<SyncJob[]>))[0];
  }

  async deleteJob(id: string): Promise<void> {
    await this.write((s) => void s('jobs').delete(id));
  }

  // The sync engine's own storage. An import never colours a cell, so it neither sees nor changes colour records.
  async getJob(id: string): Promise<SyncJob | undefined> {
    return this.read('jobs', (s) => s.get(id) as IDBRequest<SyncJob | undefined>);
  }
  async putJob(job: SyncJob): Promise<void> {
    await this.write((s) => void s('jobs').put(job));
  }
  async getOwned(): Promise<[]> {
    return [];
  }
  async putOwned(): Promise<void> {}

  /** A write of the import may still be in flight: it must be checked against its own worksheet first. */
  async hasOpenWrite(): Promise<boolean> {
    const job = await this.openJob();
    return !!job && hasOpenIntent(job);
  }

  /** Drops staged rows and jobs; the totals and what was written are kept. */
  async discard(now: number): Promise<void> {
    const record = await this.current();
    await this.write((s) => {
      s('rows').clear();
      s('jobs').clear();
      if (record && record.status !== 'completed') s('imports').put({ ...record, status: 'cancelled', updatedAt: now } satisfies ImportRecord);
    });
    this.generation++;
  }

  /** Deletes everything held about one contact (owner request). */
  async forget(keys: readonly string[], hashes: readonly string[]): Promise<void> {
    this.generation++;
    const rows = (await this.read('rows', (s) => s.getAll() as IDBRequest<StoredRow[]>)).filter((r) => r.keys.some((k) => keys.includes(k)));
    const ids = new Set([...keys, ...rows.map((r) => r.contactId)]);
    const job = await this.openJob();
    await this.write(async (s) => {
      for (const r of rows) s('rows').delete(r.line);
      if (job) s('jobs').put(scrubJobs([job], ids)[0]);
      for (const h of hashes) for (const id of await requestToPromise(s('written').index('hash').getAllKeys(h))) s('written').delete(id);
    });
  }

  /** Retention: an import untouched for `days` is dropped, unless a write is still unconfirmed. */
  async expire(now: number, days: number): Promise<void> {
    const record = await this.current();
    if (!record || record.updatedAt + days * DAY_MS > now || (await this.hasOpenWrite())) return;
    await this.write((s) => {
      for (const name of ['imports', 'rows', 'jobs'] as const) s(name).clear();
    });
  }

  async wipe(): Promise<void> {
    this.generation++;
    await this.write((s) => {
      for (const name of STORES) s(name).clear();
    });
  }
}
