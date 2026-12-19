import { STORES, requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import { RegistryError, assertValid, validateRegistry, type RegistryProject } from './registry';

/**
 * Local-only persistence for the project registry (#28, #44). Saves are
 * compare-and-set on `revision`: a save based on an older revision is refused,
 * so two editors (or a rollover racing the editor) cannot overwrite each
 * other. Every save checks cross-project conversation uniqueness against the
 * other stored projects inside the same transaction.
 */
export interface RegistryStore {
  get(id: string): Promise<RegistryProject | undefined>;
  list(): Promise<RegistryProject[]>;
  /**
   * Writes `next` when the stored revision equals `expectedRevision` (or the
   * project does not exist and `expectedRevision` is null). The stored
   * revision becomes `expectedRevision + 1`. Returns the stored project.
   */
  save(next: RegistryProject, expectedRevision: number | null): Promise<RegistryProject>;
  delete(id: string, expectedRevision: number): Promise<void>;
  /**
   * Backup restore (#44 G6): writes every project in one step, each
   * compare-and-set on its own expected revision, and checks the whole
   * resulting registry. Either all are written or none. Optional so that
   * narrow test doubles need not implement it.
   */
  saveMany?(writes: readonly RegistryWrite[]): Promise<RegistryProject[]>;
}

export interface RegistryWrite {
  project: RegistryProject;
  expectedRevision: number | null;
}

/** Prepares every write against the stored projects as they will be after the earlier writes. */
function prepareMany(writes: readonly RegistryWrite[], all: RegistryProject[]): RegistryProject[] {
  const ids = writes.map((w) => w.project.id);
  if (new Set(ids).size !== ids.length) throw new RegistryError('The same project appears twice in one restore.', 'invalid');
  const current = new Map(all.map((p) => [p.id, p]));
  const stored = writes.map((w) => prepare(w.project, current.get(w.project.id), w.expectedRevision, []));
  const written = new Set(ids);
  const problems = validateRegistry([...all.filter((p) => !written.has(p.id)), ...stored]);
  if (problems.length) throw new RegistryError(problems[0]!, 'invalid', problems);
  return stored;
}

function prepare(next: RegistryProject, current: RegistryProject | undefined, expectedRevision: number | null, others: RegistryProject[]): RegistryProject {
  if (expectedRevision === null ? current !== undefined : current?.revision !== expectedRevision) {
    throw new RegistryError(
      current ? `The project was changed elsewhere (revision ${current.revision}, expected ${String(expectedRevision)}). Reload it and apply your change again.` : 'The project no longer exists.',
      'conflict',
    );
  }
  const stored: RegistryProject = { ...structuredClone(next), revision: expectedRevision === null ? 0 : expectedRevision + 1 };
  assertValid(stored);
  const problems = validateRegistry([...others.filter((o) => o.id !== stored.id), stored]);
  if (problems.length) throw new RegistryError(problems[0]!, 'invalid', problems);
  return stored;
}

export class MemoryRegistryStore implements RegistryStore {
  readonly projects = new Map<string, RegistryProject>();

  async get(id: string) {
    const p = this.projects.get(id);
    return p ? structuredClone(p) : undefined;
  }
  async list() {
    return [...this.projects.values()].map((p) => structuredClone(p)).sort((a, b) => a.createdAt - b.createdAt);
  }
  async save(next: RegistryProject, expectedRevision: number | null) {
    const stored = prepare(next, this.projects.get(next.id), expectedRevision, [...this.projects.values()]);
    this.projects.set(stored.id, structuredClone(stored));
    return structuredClone(stored);
  }
  async delete(id: string, expectedRevision: number) {
    const cur = this.projects.get(id);
    if (!cur) return;
    if (cur.revision !== expectedRevision) throw new RegistryError('The project was changed elsewhere; reload before deleting.', 'conflict');
    this.projects.delete(id);
  }
  async saveMany(writes: readonly RegistryWrite[]) {
    const stored = prepareMany(writes, [...this.projects.values()]);
    for (const p of stored) this.projects.set(p.id, structuredClone(p));
    return stored.map((p) => structuredClone(p));
  }
}

export class IndexedDbRegistryStore implements RegistryStore {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}

  async get(id: string) {
    const db = await this.getDb();
    return (await requestToPromise(db.transaction(STORES.orchestrationRegistry, 'readonly').objectStore(STORES.orchestrationRegistry).get(id))) as RegistryProject | undefined;
  }
  async list() {
    const db = await this.getDb();
    const all = (await requestToPromise(db.transaction(STORES.orchestrationRegistry, 'readonly').objectStore(STORES.orchestrationRegistry).getAll())) as RegistryProject[];
    return all.sort((a, b) => a.createdAt - b.createdAt);
  }
  async save(next: RegistryProject, expectedRevision: number | null) {
    const db = await this.getDb();
    const tx = db.transaction(STORES.orchestrationRegistry, 'readwrite');
    const store = tx.objectStore(STORES.orchestrationRegistry);
    // Read and write in one transaction: IndexedDB serialises readwrite transactions on a store.
    const all = (await requestToPromise(store.getAll())) as RegistryProject[];
    let stored: RegistryProject;
    try {
      stored = prepare(next, all.find((p) => p.id === next.id), expectedRevision, all);
    } catch (e) {
      tx.abort();
      await transactionDone(tx).catch(() => undefined);
      throw e;
    }
    store.put(stored);
    await transactionDone(tx);
    return stored;
  }
  async delete(id: string, expectedRevision: number) {
    const db = await this.getDb();
    const tx = db.transaction(STORES.orchestrationRegistry, 'readwrite');
    const store = tx.objectStore(STORES.orchestrationRegistry);
    const cur = (await requestToPromise(store.get(id))) as RegistryProject | undefined;
    if (cur && cur.revision !== expectedRevision) {
      tx.abort();
      await transactionDone(tx).catch(() => undefined);
      throw new RegistryError('The project was changed elsewhere; reload before deleting.', 'conflict');
    }
    if (cur) store.delete(id);
    await transactionDone(tx);
  }
  async saveMany(writes: readonly RegistryWrite[]) {
    const db = await this.getDb();
    const tx = db.transaction(STORES.orchestrationRegistry, 'readwrite');
    const store = tx.objectStore(STORES.orchestrationRegistry);
    const all = (await requestToPromise(store.getAll())) as RegistryProject[];
    let stored: RegistryProject[];
    try {
      stored = prepareMany(writes, all);
    } catch (e) {
      tx.abort();
      await transactionDone(tx).catch(() => undefined);
      throw e;
    }
    for (const p of stored) store.put(p);
    await transactionDone(tx);
    return stored;
  }
}
