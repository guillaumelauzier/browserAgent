import { DB_NAME, DB_VERSION } from '../../shared/constants';

/**
 * Minimal promise wrapper around IndexedDB (no dependency). Schema migrations
 * are declared here so every context opens the same schema.
 */
export const STORES = {
  audit: 'audit',
  tasks: 'tasks',
  checkpoints: 'checkpoints',
  workflows: 'workflows',
  jobs: 'jobs',
  tables: 'tables',
  researchProjects: 'researchProjects',
  researchRuns: 'researchRuns',
  researchAssignments: 'researchAssignments',
  researchResponses: 'researchResponses',
  researchArtifacts: 'researchArtifacts',
  loopProjects: 'loopProjects',
  loopRounds: 'loopRounds',
  loopAssignments: 'loopAssignments',
  loopTurns: 'loopTurns',
  loopEvents: 'loopEvents',
  orchestrationRegistry: 'orchestrationRegistry',
  orchestrationPrompts: 'orchestrationPrompts',
  orchestrationState: 'orchestrationState',
} as const;

export type StoreName = (typeof STORES)[keyof typeof STORES];

function migrate(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) {
    const audit = db.createObjectStore(STORES.audit, { keyPath: 'id', autoIncrement: true });
    audit.createIndex('timestamp', 'timestamp');
    audit.createIndex('executionId', 'executionId');
    db.createObjectStore(STORES.tasks, { keyPath: 'id' });
    const cp = db.createObjectStore(STORES.checkpoints, { keyPath: 'id' });
    cp.createIndex('taskId', 'taskId');
    db.createObjectStore(STORES.workflows, { keyPath: 'id' });
  }
  if (oldVersion < 2) {
    // Milestone 3: row-by-row jobs over tables, and locally stored (CSV) tables.
    db.createObjectStore(STORES.jobs, { keyPath: 'id' });
    db.createObjectStore(STORES.tables, { keyPath: 'id' });
  }
  if (oldVersion < 3) {
    // Milestone 6: multi-model research. Every child record carries projectId for cascade deletes.
    db.createObjectStore(STORES.researchProjects, { keyPath: 'id' });
    for (const name of [STORES.researchRuns, STORES.researchAssignments, STORES.researchResponses, STORES.researchArtifacts]) {
      db.createObjectStore(name, { keyPath: 'id' }).createIndex('projectId', 'projectId');
    }
  }
  if (oldVersion < 4) {
    // Milestone 7: the continuous research loop. Child records carry projectId, like M6.
    db.createObjectStore(STORES.loopProjects, { keyPath: 'id' });
    for (const name of [STORES.loopRounds, STORES.loopAssignments, STORES.loopTurns, STORES.loopEvents]) {
      db.createObjectStore(name, { keyPath: 'id' }).createIndex('projectId', 'projectId');
    }
  }
  if (oldVersion < 5) {
    // Expanded orchestration (#28/#30/#31/#36): the local-only project registry,
    // immutable master prompt versions, and durable orchestration state (leases,
    // rollover intents, receipts). Private owner data: never synced (#44).
    db.createObjectStore(STORES.orchestrationRegistry, { keyPath: 'id' });
    db.createObjectStore(STORES.orchestrationPrompts, { keyPath: 'id' }).createIndex('scope', 'scope');
    db.createObjectStore(STORES.orchestrationState, { keyPath: 'id' }).createIndex('kind', 'kind');
  }
}

export function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

export function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function openDatabase(name: string = DB_NAME, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, DB_VERSION);
    req.onupgradeneeded = (e) => migrate(req.result, e.oldVersion);
    req.onsuccess = () => {
      const db = req.result;
      // Another context upgraded the schema: close so it can proceed.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
    req.onblocked = () => reject(new Error('IndexedDB open blocked by another connection'));
  });
}
