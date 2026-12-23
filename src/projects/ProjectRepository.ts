/**
 * Storage of project profiles and run plans (#344): its own database, like
 * project memory (#10), so the main schema does not change.
 */
import { requestToPromise, transactionDone } from '../storage/indexeddb/db';
import { AgentError } from '../shared/types/results';
import { PROJECT_SCHEMA_VERSION, type ProjectProfile, type RunPlan } from './types';

export const PROJECTS_DB_NAME = 'browser-intelligence-agent-projects';
export const PROJECTS_DB_VERSION = 1;
const PROFILES = 'profiles';
const PLANS = 'plans';
const META = 'meta';

export interface ProjectRepository {
  listProfiles(): Promise<ProjectProfile[]>;
  /** Writes only if the stored revision is `expected` (undefined: there is no such profile yet). */
  saveProfile(profile: ProjectProfile, expected: number | undefined): Promise<void>;
  /** Deletes the profile and its plans together. */
  deleteProfile(id: string): Promise<void>;
  listPlans(projectId?: string): Promise<RunPlan[]>;
  getPlan(id: string): Promise<RunPlan | undefined>;
  /** Writes and deletes together, or not at all. */
  savePlans(put: readonly RunPlan[], remove?: readonly string[]): Promise<void>;
  /** The project shown in the panel. A display choice only: it never decides scope. */
  getSelected(): Promise<string | undefined>;
  setSelected(id: string | undefined): Promise<void>;
}

const conflict = () => new AgentError('INVALID_STATE', 'This project was changed or deleted meanwhile. Reload it and try again.', false);

function readable<T extends { schemaVersion: number }>(rows: T[]): T[] {
  // A record this build cannot read may claim a site too: refuse everything rather than decide without it.
  if (rows.some((r) => !(r.schemaVersion <= PROJECT_SCHEMA_VERSION))) throw new AgentError('INVALID_STATE', 'Projects were saved by a newer version of the extension. Update it to use them.', false);
  return rows;
}

export function openProjectsDatabase(name = PROJECTS_DB_NAME, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, PROJECTS_DB_VERSION);
    req.onupgradeneeded = (e) => {
      if (e.oldVersion < 1) {
        req.result.createObjectStore(PROFILES, { keyPath: 'id' });
        req.result.createObjectStore(PLANS, { keyPath: 'id' }).createIndex('projectId', 'projectId');
        req.result.createObjectStore(META, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open the projects database'));
    req.onblocked = () => reject(new Error('Projects database open blocked by another connection'));
  });
}

export class IndexedDbProjectRepository implements ProjectRepository {
  private db: Promise<IDBDatabase> | undefined;
  constructor(private readonly open: () => Promise<IDBDatabase> = openProjectsDatabase) {}

  private async tx(stores: string[], mode: IDBTransactionMode): Promise<IDBTransaction> {
    this.db ??= this.open().catch((e: unknown) => {
      this.db = undefined;
      throw e;
    });
    return (await this.db).transaction(stores, mode);
  }

  private async read<T>(store: string, query: (s: IDBObjectStore) => IDBRequest): Promise<T> {
    return (await requestToPromise(query((await this.tx([store], 'readonly')).objectStore(store)))) as T;
  }

  async listProfiles(): Promise<ProjectProfile[]> {
    return readable(await this.read<ProjectProfile[]>(PROFILES, (s) => s.getAll())).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async saveProfile(profile: ProjectProfile, expected: number | undefined): Promise<void> {
    const tx = await this.tx([PROFILES], 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore(PROFILES);
    let stale = false;
    const req = store.get(profile.id);
    req.onsuccess = () => {
      if ((req.result as ProjectProfile | undefined)?.revision !== expected) {
        stale = true;
        tx.abort();
      } else store.put(profile);
    };
    await done.catch((e: unknown) => Promise.reject(stale ? conflict() : e));
  }

  async deleteProfile(id: string): Promise<void> {
    const tx = await this.tx([PROFILES, PLANS], 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(PROFILES).delete(id);
    const cursor = tx.objectStore(PLANS).index('projectId').openKeyCursor(id);
    cursor.onsuccess = () => {
      const c = cursor.result;
      if (!c) return;
      tx.objectStore(PLANS).delete(c.primaryKey);
      c.continue();
    };
    await done;
  }

  async listPlans(projectId?: string): Promise<RunPlan[]> {
    return readable(await this.read<RunPlan[]>(PLANS, (s) => (projectId === undefined ? s.getAll() : s.index('projectId').getAll(projectId)))).sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  }

  async getPlan(id: string): Promise<RunPlan | undefined> {
    const plan = await this.read<RunPlan | undefined>(PLANS, (s) => s.get(id));
    return plan && readable([plan])[0];
  }

  async savePlans(put: readonly RunPlan[], remove: readonly string[] = []): Promise<void> {
    const tx = await this.tx([PLANS], 'readwrite');
    const done = transactionDone(tx);
    for (const p of put) tx.objectStore(PLANS).put(p);
    for (const id of remove) tx.objectStore(PLANS).delete(id);
    await done;
  }

  async getSelected(): Promise<string | undefined> {
    return (await this.read<{ value?: string } | undefined>(META, (s) => s.get('selected')))?.value;
  }

  async setSelected(id: string | undefined): Promise<void> {
    const tx = await this.tx([META], 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(META).put({ key: 'selected', value: id });
    await done;
  }
}

/** For tests and callers without IndexedDB. Copies in and out, like the real one. */
export class InMemoryProjectRepository implements ProjectRepository {
  private profiles = new Map<string, ProjectProfile>();
  private plans = new Map<string, RunPlan>();
  private selected: string | undefined;

  async listProfiles() {
    return structuredClone([...this.profiles.values()]);
  }
  async saveProfile(profile: ProjectProfile, expected: number | undefined) {
    if (this.profiles.get(profile.id)?.revision !== expected) throw conflict();
    this.profiles.set(profile.id, structuredClone(profile));
  }
  async deleteProfile(id: string) {
    this.profiles.delete(id);
    for (const p of [...this.plans.values()]) if (p.projectId === id) this.plans.delete(p.id);
  }
  async listPlans(projectId?: string) {
    return structuredClone([...this.plans.values()].filter((p) => projectId === undefined || p.projectId === projectId).reverse());
  }
  async getPlan(id: string) {
    return structuredClone(this.plans.get(id));
  }
  async savePlans(put: readonly RunPlan[], remove: readonly string[] = []) {
    for (const p of put) this.plans.set(p.id, structuredClone(p));
    for (const id of remove) this.plans.delete(id);
  }
  async getSelected() {
    return this.selected;
  }
  async setSelected(id: string | undefined) {
    this.selected = id;
  }
}
