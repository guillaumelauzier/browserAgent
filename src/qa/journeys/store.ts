/** Journey runs and the owner's definitions in their own small database, so the main schema does not change. The unit tests use the in-memory store. */
import { requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import type { JourneyDefinition, JourneyRecord } from './types';

export const JOURNEY_DB_NAME = 'browser-intelligence-agent-qa-journeys';
export const JOURNEY_DB_VERSION = 2;
const RUNS = 'runs';
const DEFINITIONS = 'definitions';

export interface JourneyStore {
  get(id: string): Promise<JourneyRecord | undefined>;
  list(): Promise<JourneyRecord[]>;
  put(record: JourneyRecord): Promise<void>;
  delete(id: string): Promise<void>;
}

function migrate(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) db.createObjectStore(RUNS, { keyPath: 'id' });
  if (oldVersion < 2) db.createObjectStore(DEFINITIONS, { keyPath: 'key' });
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

/** A definition the owner saved for one project. A version is never changed: other content needs a higher version. */
export interface StoredJourney {
  key: string;
  projectId: string;
  digest: string;
  savedAt: number;
  definition: JourneyDefinition;
}

export interface JourneyLibrary {
  list(): Promise<StoredJourney[]>;
  get(key: string): Promise<StoredJourney | undefined>;
  put(entry: StoredJourney): Promise<void>;
  delete(key: string): Promise<void>;
}

export class IndexedDbJourneyLibrary implements JourneyLibrary {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}
  private async open(mode: IDBTransactionMode): Promise<{ store: IDBObjectStore; tx: IDBTransaction }> {
    const tx = (await this.getDb()).transaction(DEFINITIONS, mode);
    return { store: tx.objectStore(DEFINITIONS), tx };
  }
  async list(): Promise<StoredJourney[]> {
    const rows = (await requestToPromise((await this.open('readonly')).store.getAll())) as StoredJourney[];
    return rows.sort((a, b) => a.definition.name.localeCompare(b.definition.name) || b.definition.version - a.definition.version);
  }
  async get(key: string): Promise<StoredJourney | undefined> {
    return (await requestToPromise((await this.open('readonly')).store.get(key))) as StoredJourney | undefined;
  }
  async put(entry: StoredJourney): Promise<void> {
    const { store, tx } = await this.open('readwrite');
    store.put(structuredClone(entry));
    await transactionDone(tx);
  }
  async delete(key: string): Promise<void> {
    const { store, tx } = await this.open('readwrite');
    store.delete(key);
    await transactionDone(tx);
  }
}
