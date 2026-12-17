import { STORES, requestToPromise, transactionDone } from '../storage/indexeddb/db';
import type { JobRecord } from './types';

export interface JobRepository {
  get(id: string): Promise<JobRecord | undefined>;
  put(job: JobRecord): Promise<void>;
  list(limit?: number): Promise<JobRecord[]>;
  delete(id: string): Promise<void>;
}

const MAX_JOB_LOG = 400;
const compact = (j: JobRecord): JobRecord => (j.log.length > MAX_JOB_LOG ? { ...j, log: j.log.slice(-MAX_JOB_LOG) } : j);

export class IndexedDbJobRepository implements JobRepository {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}
  async get(id: string) {
    const db = await this.getDb();
    return (await requestToPromise(db.transaction(STORES.jobs, 'readonly').objectStore(STORES.jobs).get(id))) as JobRecord | undefined;
  }
  async put(job: JobRecord) {
    const db = await this.getDb();
    const tx = db.transaction(STORES.jobs, 'readwrite');
    tx.objectStore(STORES.jobs).put(structuredClone(compact(job)));
    await transactionDone(tx);
  }
  async list(limit = 30) {
    const db = await this.getDb();
    const all = (await requestToPromise(db.transaction(STORES.jobs, 'readonly').objectStore(STORES.jobs).getAll())) as JobRecord[];
    return all.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }
  async delete(id: string) {
    const db = await this.getDb();
    const tx = db.transaction(STORES.jobs, 'readwrite');
    tx.objectStore(STORES.jobs).delete(id);
    await transactionDone(tx);
  }
}

export class MemoryJobRepository implements JobRepository {
  readonly jobs = new Map<string, JobRecord>();
  async get(id: string) {
    const j = this.jobs.get(id);
    return j ? structuredClone(j) : undefined;
  }
  async put(job: JobRecord) {
    this.jobs.set(job.id, structuredClone(compact(job)));
  }
  async list(limit = 30) {
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map((j) => structuredClone(j));
  }
  async delete(id: string) {
    this.jobs.delete(id);
  }
}
