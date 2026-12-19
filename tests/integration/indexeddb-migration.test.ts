/**
 * IndexedDB migration compatibility (#5, audit item 90; prep for 103 "update
 * without config loss").
 *
 * For every historical schema version 1..DB_VERSION-1 the database is created
 * exactly as that version's build created it (the frozen migration steps
 * below are copied from the git history of src/storage/indexeddb/db.ts, not
 * imported, so a later edit of the live migration cannot silently change the
 * "old" fixture), seeded with synthetic records in every store that existed
 * then, and opened with the current `openDatabase`. Every record must survive
 * unchanged, readable through the current repositories and indexes, and the
 * upgraded schema must equal a fresh install's. chrome.storage.local shapes
 * are covered in settings-migration.test.ts.
 *
 * Synthetic data only; fake-indexeddb, no browser and no network.
 */
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { IndexedDbTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { IndexedDbLocalTables } from '../../src/integrations/table/LocalTableStore';
import { IndexedDbJobRepository } from '../../src/jobs/JobRepository';
import { IndexedDbResearchRepository } from '../../src/research/ResearchRepository';
import { IndexedDbLoopRepository } from '../../src/research/loop/LoopRepository';
import { IndexedDbAuditLog } from '../../src/security/audit/AuditLog';
import { DB_VERSION } from '../../src/shared/constants';
import { STORES, openDatabase, requestToPromise, transactionDone } from '../../src/storage/indexeddb/db';

// ---------------------------------------------------------------------------
// Frozen historical IndexedDB schemas
// ---------------------------------------------------------------------------

/**
 * The migration step each schema version added, as committed (commit in the
 * comment). Version N's build ran steps 1..N on a fresh install.
 */
const HISTORICAL_STEPS: Record<number, (db: IDBDatabase) => void> = {
  // 59fcecb Milestones 0 and 1 (DB_VERSION = 1)
  1: (db) => {
    const audit = db.createObjectStore('audit', { keyPath: 'id', autoIncrement: true });
    audit.createIndex('timestamp', 'timestamp');
    audit.createIndex('executionId', 'executionId');
    db.createObjectStore('tasks', { keyPath: 'id' });
    const cp = db.createObjectStore('checkpoints', { keyPath: 'id' });
    cp.createIndex('taskId', 'taskId');
    db.createObjectStore('workflows', { keyPath: 'id' });
  },
  // 991f294 Milestone 3 (DB_VERSION = 2)
  2: (db) => {
    db.createObjectStore('jobs', { keyPath: 'id' });
    db.createObjectStore('tables', { keyPath: 'id' });
  },
  // 0772046 Milestone 6 phase 6.2 (DB_VERSION = 3)
  3: (db) => {
    db.createObjectStore('researchProjects', { keyPath: 'id' });
    for (const name of ['researchRuns', 'researchAssignments', 'researchResponses', 'researchArtifacts']) {
      db.createObjectStore(name, { keyPath: 'id' }).createIndex('projectId', 'projectId');
    }
  },
  // f985b15 Milestone 7 phases 7.1-7.6 (DB_VERSION = 4)
  4: (db) => {
    db.createObjectStore('loopProjects', { keyPath: 'id' });
    for (const name of ['loopRounds', 'loopAssignments', 'loopTurns', 'loopEvents']) {
      db.createObjectStore(name, { keyPath: 'id' }).createIndex('projectId', 'projectId');
    }
  },
  // 737ccb1 #28 (DB_VERSION = 5)
  5: (db) => {
    db.createObjectStore('orchestrationRegistry', { keyPath: 'id' });
    db.createObjectStore('orchestrationPrompts', { keyPath: 'id' }).createIndex('scope', 'scope');
    db.createObjectStore('orchestrationState', { keyPath: 'id' }).createIndex('kind', 'kind');
  },
};

/** Stores each historical version had (the stores its steps created). */
const STORES_AT: Record<number, string[]> = {
  1: ['audit', 'tasks', 'checkpoints', 'workflows'],
  2: ['jobs', 'tables'],
  3: ['researchProjects', 'researchRuns', 'researchAssignments', 'researchResponses', 'researchArtifacts'],
  4: ['loopProjects', 'loopRounds', 'loopAssignments', 'loopTurns', 'loopEvents'],
  5: ['orchestrationRegistry', 'orchestrationPrompts', 'orchestrationState'],
};
const storesUpTo = (v: number): string[] => Object.entries(STORES_AT).flatMap(([k, names]) => (Number(k) <= v ? names : []));

const HISTORICAL_VERSIONS = Array.from({ length: DB_VERSION - 1 }, (_, i) => i + 1);

/** Opens `name` at `version` running the frozen steps, as that version's build did. */
function openHistorical(factory: IDBFactory, name: string, version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, version);
    req.onupgradeneeded = (e) => {
      for (let step = e.oldVersion + 1; step <= version; step++) {
        const run = HISTORICAL_STEPS[step];
        if (!run) throw new Error(`no frozen schema for version ${step}`);
        run(req.result);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('open failed'));
  });
}

interface StoreShape {
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: Record<string, { keyPath: string | string[]; unique: boolean; multiEntry: boolean }>;
}

function schemaOf(db: IDBDatabase): Record<string, StoreShape> {
  const names = [...db.objectStoreNames];
  const out: Record<string, StoreShape> = {};
  if (!names.length) return out;
  const tx = db.transaction(names, 'readonly');
  for (const n of names) {
    const s = tx.objectStore(n);
    const indexes: StoreShape['indexes'] = {};
    for (const i of [...s.indexNames]) {
      const idx = s.index(i);
      indexes[i] = { keyPath: idx.keyPath, unique: idx.unique, multiEntry: idx.multiEntry };
    }
    out[n] = { keyPath: s.keyPath, autoIncrement: s.autoIncrement, indexes };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Synthetic records (shapes as stored by the builds of each era; no real data)
// ---------------------------------------------------------------------------

const P = 'synthetic-project-0000';
const T0 = 1_700_000_000_000;

type Rec = Record<string, unknown> & { id: string };

/** Records per store (audit is separate: its keys are generated). */
const SEED: Record<string, Rec[]> = {
  tasks: [
    {
      id: 'task-synthetic-1',
      goal: 'Read the heading of example.com',
      status: 'completed',
      createdAt: T0,
      updatedAt: T0 + 10,
      log: [{ at: T0 + 1, kind: 'note', text: 'Synthetic step' }],
      nested: { deep: [1, 2, { three: 'Example' }] },
    },
    { id: 'task-synthetic-2', goal: 'Synthetic paused task', status: 'paused', createdAt: T0 + 5, updatedAt: T0 + 20, log: [] },
  ],
  checkpoints: [
    { id: 'cp-synthetic-1', taskId: 'task-synthetic-1', at: T0 + 2, state: { step: 1 } },
    { id: 'cp-synthetic-2', taskId: 'task-synthetic-1', at: T0 + 3, state: { step: 2 } },
    { id: 'cp-synthetic-3', taskId: 'task-synthetic-2', at: T0 + 6, state: { step: 0 } },
  ],
  workflows: [{ id: 'wf-synthetic-1', name: 'Synthetic workflow', version: 1, steps: [{ kind: 'read', target: 'Example' }], createdAt: T0 }],
  jobs: [
    { id: 'job-synthetic-1', status: 'completed', createdAt: T0 + 30, updatedAt: T0 + 40, log: [{ at: T0 + 31, text: 'row 2 done' }], source: { kind: 'local', tableId: 'tbl-synthetic-1' } },
    { id: 'job-synthetic-2', status: 'paused', createdAt: T0 + 50, updatedAt: T0 + 60, log: [], source: { kind: 'local', tableId: 'tbl-synthetic-1' } },
  ],
  tables: [{ id: 'tbl-synthetic-1', name: 'Synthetic table', rows: [['Name', 'Company'], ['Example Person', 'Example Co']], createdAt: T0 + 25, updatedAt: T0 + 26 }],
  researchProjects: [
    { id: P, title: 'Synthetic research', status: 'running', coordinatorId: 'sess-synthetic-c', researcherIds: ['sess-synthetic-r1'], createdAt: T0 + 100 },
    { id: 'synthetic-project-0001', title: 'Other synthetic research', status: 'completed', coordinatorId: 'sess-synthetic-c', researcherIds: [], createdAt: T0 + 90 },
  ],
  researchRuns: [
    { id: 'run-synthetic-2', projectId: P, round: 2 },
    { id: 'run-synthetic-1', projectId: P, round: 1 },
    { id: 'run-synthetic-x', projectId: 'synthetic-project-0001', round: 1 },
  ],
  researchAssignments: [{ id: 'asg-synthetic-1', projectId: P, state: 'waiting', updatedAt: T0 + 110 }],
  researchResponses: [{ id: 'rsp-synthetic-1', projectId: P, receivedAt: T0 + 120, text: 'Synthetic answer' }],
  researchArtifacts: [{ id: 'art-synthetic-1', projectId: P, createdAt: T0 + 130, markdown: '# Synthetic report' }],
  loopProjects: [{ id: P, title: 'Synthetic loop', createdAt: T0 + 200, status: 'paused' }],
  loopRounds: [
    { id: 'rnd-synthetic-2', projectId: P, seq: 2 },
    { id: 'rnd-synthetic-1', projectId: P, seq: 1 },
  ],
  loopAssignments: [{ id: 'lasg-synthetic-1', projectId: P, createdAt: T0 + 210, order: 0 }],
  loopTurns: [{ id: 'turn-synthetic-1', projectId: P, createdAt: T0 + 220, state: 'sent' }],
  loopEvents: [
    { id: 'evt-synthetic-2', projectId: P, at: T0 + 240, kind: 'note' },
    { id: 'evt-synthetic-1', projectId: P, at: T0 + 230, kind: 'note' },
  ],
};

const AUDIT_SEED = [
  { timestamp: T0 + 1, executionId: 'exec-synthetic-1', kind: 'action', outcome: 'success', detail: { url: 'https://example.com/' } },
  { timestamp: T0 + 2, executionId: 'exec-synthetic-1', kind: 'action', outcome: 'success' },
  { timestamp: T0 + 3, executionId: 'exec-synthetic-2', kind: 'approval', outcome: 'rejected' },
];

/** Seeds every store `version` had; returns the generated audit keys. */
async function seed(db: IDBDatabase, version: number): Promise<number[]> {
  const names = storesUpTo(version);
  const tx = db.transaction(names, 'readwrite');
  const auditKeys: Promise<IDBValidKey>[] = AUDIT_SEED.map((e) => requestToPromise(tx.objectStore('audit').add(structuredClone(e))));
  for (const name of names) for (const r of SEED[name] ?? []) tx.objectStore(name).put(structuredClone(r));
  const keys = (await Promise.all(auditKeys)) as number[];
  await transactionDone(tx);
  return keys;
}

async function getAll(db: IDBDatabase, store: string): Promise<unknown[]> {
  return requestToPromise(db.transaction(store, 'readonly').objectStore(store).getAll());
}

let seq = 0;
const freshName = () => `migration-test-${++seq}`;

// ---------------------------------------------------------------------------
// IndexedDB
// ---------------------------------------------------------------------------

describe('IndexedDB main database: upgrade from every historical schema version', () => {
  it('the frozen history ends at the current DB_VERSION and matches a fresh install', async () => {
    // A new schema version needs a frozen step here (and its store list) before these tests pass.
    expect(Object.keys(HISTORICAL_STEPS).map(Number)).toEqual(Array.from({ length: DB_VERSION }, (_, i) => i + 1));
    expect(storesUpTo(DB_VERSION).sort()).toEqual(Object.values(STORES).sort());
    const factory = new IDBFactory();
    const fresh = await openDatabase(freshName(), factory);
    const frozen = await openHistorical(factory, freshName(), DB_VERSION);
    expect(schemaOf(fresh)).toEqual(schemaOf(frozen));
    fresh.close();
    frozen.close();
  });

  it.each(HISTORICAL_VERSIONS)('v%i database with data opens with the current code without losing a record', async (version) => {
    const factory = new IDBFactory();
    const name = freshName();

    const old = await openHistorical(factory, name, version);
    expect([...old.objectStoreNames].sort()).toEqual(storesUpTo(version).sort());
    const auditKeys = await seed(old, version);
    const before: Record<string, unknown[]> = {};
    for (const s of storesUpTo(version)) before[s] = await getAll(old, s);
    old.close();

    const db = await openDatabase(name, factory);
    expect(db.version).toBe(DB_VERSION);

    // Same schema as a fresh install: every new store and index exists.
    const fresh = await openDatabase(freshName(), factory);
    expect(schemaOf(db)).toEqual(schemaOf(fresh));
    fresh.close();

    // Every record that existed survives, byte for byte.
    for (const s of storesUpTo(version)) expect(await getAll(db, s), s).toEqual(before[s]);
    // Stores added after `version` exist and are empty.
    for (const s of storesUpTo(DB_VERSION).filter((x) => !storesUpTo(version).includes(x))) expect(await getAll(db, s), s).toEqual([]);

    // Read through the current repositories and indexes.
    const getDb = async () => db;
    const audit = new IndexedDbAuditLog(getDb);
    const recent = await audit.recent();
    expect(recent.map((e) => (e as unknown as { id: number }).id)).toEqual([...auditKeys].reverse());
    expect(await requestToPromise(db.transaction('audit').objectStore('audit').index('executionId').count('exec-synthetic-1'))).toBe(2);
    expect(await requestToPromise(db.transaction('audit').objectStore('audit').index('timestamp').getAllKeys(IDBKeyRange.lowerBound(T0 + 2)))).toEqual(auditKeys.slice(1));
    // The key generator survives: a new entry gets a key after the old ones, none is reused.
    await audit.append({ timestamp: T0 + 9, executionId: 'exec-synthetic-3', kind: 'action', outcome: 'success' } as never);
    const keysAfter = (await requestToPromise(db.transaction('audit').objectStore('audit').getAllKeys())) as number[];
    expect(keysAfter).toHaveLength(auditKeys.length + 1);
    expect(keysAfter.at(-1)!).toBeGreaterThan(Math.max(...auditKeys));

    const tasks = new IndexedDbTaskRepository(getDb);
    expect(await tasks.get('task-synthetic-1')).toEqual(SEED.tasks![0]);
    expect((await tasks.list()).map((t) => t.id)).toEqual(['task-synthetic-2', 'task-synthetic-1']);
    expect(await requestToPromise(db.transaction('checkpoints').objectStore('checkpoints').index('taskId').getAllKeys('task-synthetic-1'))).toEqual(['cp-synthetic-1', 'cp-synthetic-2']);
    expect(await getAll(db, 'workflows')).toEqual(SEED.workflows);

    if (version >= 2) {
      const jobs = new IndexedDbJobRepository(getDb);
      expect((await jobs.list()).map((j) => j.id)).toEqual(['job-synthetic-2', 'job-synthetic-1']);
      expect(await jobs.get('job-synthetic-1')).toEqual(SEED.jobs![0]);
      expect(await new IndexedDbLocalTables(getDb).get('tbl-synthetic-1')).toEqual(SEED.tables![0]);
    }
    if (version >= 3) {
      const research = new IndexedDbResearchRepository(getDb);
      const d = await research.detail(P);
      expect(d?.project).toEqual(SEED.researchProjects![0]);
      expect(d?.runs.map((r) => r.id)).toEqual(['run-synthetic-1', 'run-synthetic-2']);
      expect(d?.assignments).toEqual(SEED.researchAssignments);
      expect(d?.responses).toEqual(SEED.researchResponses);
      expect(d?.artifacts).toEqual(SEED.researchArtifacts);
      expect(await research.sessionInUse('sess-synthetic-r1')).toBe(true);
    }
    if (version >= 4) {
      const d = await new IndexedDbLoopRepository(getDb).detail(P);
      expect(d?.project).toEqual(SEED.loopProjects![0]);
      expect(d?.rounds.map((r) => r.id)).toEqual(['rnd-synthetic-1', 'rnd-synthetic-2']);
      expect(d?.turns).toEqual(SEED.loopTurns);
      expect(d?.events.map((e) => e.id)).toEqual(['evt-synthetic-1', 'evt-synthetic-2']);
    }

    // New stores and their indexes are usable right after the upgrade.
    const tx = db.transaction(['orchestrationPrompts', 'orchestrationState'], 'readwrite');
    tx.objectStore('orchestrationPrompts').put({ id: 'prompt-synthetic-1', scope: 'coordinator' });
    tx.objectStore('orchestrationState').put({ id: 'state-synthetic-1', kind: 'lease' });
    await transactionDone(tx);
    expect(await requestToPromise(db.transaction('orchestrationState').objectStore('orchestrationState').index('kind').getAllKeys('lease'))).toEqual(['state-synthetic-1']);
    db.close();

    // Reopening after the upgrade is a plain open: nothing changes again.
    const again = await openDatabase(name, factory);
    expect(again.version).toBe(DB_VERSION);
    for (const s of storesUpTo(version).filter((x) => x !== 'audit')) expect(await getAll(again, s), s).toEqual(before[s]);
    again.close();
  });

  it('an upgrade that steps through every intermediate version keeps the data too', async () => {
    // An owner who updated at each milestone: v1 -> v2 -> ... -> DB_VERSION-1 by the old builds, then the current one.
    const factory = new IDBFactory();
    const name = freshName();
    let db = await openHistorical(factory, name, 1);
    await seed(db, 1);
    db.close();
    for (const v of HISTORICAL_VERSIONS.slice(1)) {
      db = await openHistorical(factory, name, v);
      const tx = db.transaction(STORES_AT[v]!, 'readwrite');
      for (const s of STORES_AT[v]!) for (const r of SEED[s] ?? []) tx.objectStore(s).put(structuredClone(r));
      await transactionDone(tx);
      db.close();
    }
    db = await openDatabase(name, factory);
    for (const s of storesUpTo(DB_VERSION - 1).filter((x) => x !== 'audit')) expect(await getAll(db, s), s).toEqual(SEED[s] ? [...SEED[s]!].sort((a, b) => (a.id < b.id ? -1 : 1)) : []);
    expect(await getAll(db, 'audit')).toHaveLength(AUDIT_SEED.length);
    db.close();
  });

  it('a database from a newer build is refused, not downgraded (rollback guard in docs/UPDATING.md)', async () => {
    const factory = new IDBFactory();
    const name = freshName();
    const newer = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(name, DB_VERSION + 1);
      req.onupgradeneeded = () => req.result.createObjectStore('futureStore', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    newer.close();
    await expect(openDatabase(name, factory)).rejects.toMatchObject({ name: 'VersionError' });
    // The newer database is untouched.
    const check = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    expect(check.version).toBe(DB_VERSION + 1);
    expect([...check.objectStoreNames]).toEqual(['futureStore']);
    check.close();
  });
});
