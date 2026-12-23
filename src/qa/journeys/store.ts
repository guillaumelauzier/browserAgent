/** Journey runs in their own small database, so the main schema does not change. The unit tests use the in-memory store. */
import { requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import type { JourneyRecord } from './types';

export const JOURNEY_DB_NAME = 'browser-intelligence-agent-qa-journeys';
export const JOURNEY_DB_VERSION = 1;
const RUNS = 'runs';

export interface JourneyStore {
  get(id: string): Promise<JourneyRecord | undefined>;
  list(): Promise<JourneyRecord[]>;
  put(record: JourneyRecord): Promise<void>;
  delete(id: string): Promise<void>;
}

function migrate(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) db.createObjectStore(RUNS, { keyPath: 'id' });
}

export function openJourneyDatabase(name: string = JOURNEY_DB_NAME, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, JOURNEY_DB_VERSION);
    req.onupgradeneeded = (e) => migrate(req.result, e.oldVersion);
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open the QA journey database'));
    req.onblocked = () => reject(new Error('QA journey database open blocked by another connection'));
  });
}

const isRecord = (v: unknown): v is JourneyRecord => typeof v === 'object' && v !== null && (v as JourneyRecord).schemaVersion === 1 && typeof (v as JourneyRecord).id === 'string';

export class IndexedDbJourneyStore implements JourneyStore {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}
  private async runs(mode: IDBTransactionMode): Promise<{ store: IDBObjectStore; tx: IDBTransaction }> {
    const tx = (await this.getDb()).transaction(RUNS, mode);
    return { store: tx.objectStore(RUNS), tx };
  }
  async get(id: string): Promise<JourneyRecord | undefined> {
    const r = await requestToPromise((await this.runs('readonly')).store.get(id));
    return isRecord(r) ? r : undefined;
  }
  async list(): Promise<JourneyRecord[]> {
    const rows = (await requestToPromise((await this.runs('readonly')).store.getAll())) as unknown[];
    return rows.filter(isRecord).sort((a, b) => b.startedAt - a.startedAt);
  }
  async put(record: JourneyRecord): Promise<void> {
    const { store, tx } = await this.runs('readwrite');
    store.put(structuredClone(record));
    await transactionDone(tx);
  }
  async delete(id: string): Promise<void> {
    const { store, tx } = await this.runs('readwrite');
    store.delete(id);
    await transactionDone(tx);
  }
}

export class MemoryJourneyStore implements JourneyStore {
  readonly rows = new Map<string, JourneyRecord>();
  async get(id: string) {
    return structuredClone(this.rows.get(id));
  }
  async list() {
    return [...this.rows.values()].map((r) => structuredClone(r)).sort((a, b) => b.startedAt - a.startedAt);
  }
  async put(record: JourneyRecord) {
    this.rows.set(record.id, structuredClone(record));
  }
  async delete(id: string) {
    this.rows.delete(id);
  }
}
