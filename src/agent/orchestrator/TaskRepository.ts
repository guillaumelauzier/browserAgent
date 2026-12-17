import { STORES, requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import type { TaskRecord } from '../types';

/** Persistence for tasks. A task record is its own checkpoint: it is saved before and after every action. */
export interface TaskRepository {
  get(id: string): Promise<TaskRecord | undefined>;
  put(task: TaskRecord): Promise<void>;
  list(limit?: number): Promise<TaskRecord[]>;
  delete(id: string): Promise<void>;
}

export const MAX_LOG_ENTRIES = 300;

function compact(task: TaskRecord): TaskRecord {
  if (task.log.length <= MAX_LOG_ENTRIES) return task;
  return { ...task, log: task.log.slice(-MAX_LOG_ENTRIES) };
}

export class IndexedDbTaskRepository implements TaskRepository {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}

  async get(id: string): Promise<TaskRecord | undefined> {
    const db = await this.getDb();
    return (await requestToPromise(db.transaction(STORES.tasks, 'readonly').objectStore(STORES.tasks).get(id))) as TaskRecord | undefined;
  }

  async put(task: TaskRecord): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(STORES.tasks, 'readwrite');
    // structuredClone strips anything non-serialisable early, with a clear error.
    tx.objectStore(STORES.tasks).put(structuredClone(compact(task)));
    await transactionDone(tx);
  }

  async list(limit = 50): Promise<TaskRecord[]> {
    const db = await this.getDb();
    const all = (await requestToPromise(db.transaction(STORES.tasks, 'readonly').objectStore(STORES.tasks).getAll())) as TaskRecord[];
    return all.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }

  async delete(id: string): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(STORES.tasks, 'readwrite');
    tx.objectStore(STORES.tasks).delete(id);
    await transactionDone(tx);
  }
}

export class MemoryTaskRepository implements TaskRepository {
  readonly tasks = new Map<string, TaskRecord>();
  async get(id: string) {
    const t = this.tasks.get(id);
    return t ? structuredClone(t) : undefined;
  }
  async put(task: TaskRecord) {
    this.tasks.set(task.id, structuredClone(compact(task)));
  }
  async list(limit = 50) {
    return [...this.tasks.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit).map((t) => structuredClone(t));
  }
  async delete(id: string) {
    this.tasks.delete(id);
  }
}
