/**
 * Durable delegation records (M10 rollout gate 2, issue #11): the
 * simulation's write-ahead command log persisted in IndexedDB, and a thin
 * wrapper that persists each intent before applying it and its outcome
 * after, then reconciles on reopen (./reconcile.ts).
 *
 * Storage follows the memory store's pattern (src/storage/memory): its own
 * database with its own schema version, so nothing in the main task/research
 * schema changes. Entries are added (never overwritten); an outcome can be
 * written only onto an entry that has none, in the same transaction that
 * checks it. Not wired into the extension runtime (gates 4–5).
 */
import { requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import { reconcileLog, type ReconcileResult } from './reconcile';
import { MultiAgentSimulation, type LogEntry, type SimCommand, type SimulationOptions } from './simulation';
import type { AgentRole, Outcome } from './types';

export const DELEGATION_DB_NAME = 'browser-intelligence-agent-delegation';
export const DELEGATION_DB_VERSION = 1;
export const DELEGATION_RECORD_VERSION = 1;
const ENTRIES = 'entries';

function migrateDb(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) {
    db.createObjectStore(ENTRIES, { keyPath: 'key' }).createIndex('logId', 'logId');
  }
}

export function openDelegationDatabase(name: string = DELEGATION_DB_NAME, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, DELEGATION_DB_VERSION);
    req.onupgradeneeded = (e) => migrateDb(req.result, e.oldVersion);
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open delegation database'));
    req.onblocked = () => reject(new Error('Delegation database open blocked by another connection'));
  });
}

/** One persisted log entry. `logId` is one delegation tree's log (e.g. the root task id). */
export interface StoredLogEntry extends LogEntry {
  key: string;
  logId: string;
  schemaVersion: number;
}

const LOG_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const entryKey = (logId: string, seq: number): string => `${logId}:${String(seq).padStart(8, '0')}`;

export interface LogCommit {
  /** New entries (intents, or settled entries appended by reconciliation). Must not exist yet. */
  append?: readonly LogEntry[];
  /** Outcomes for existing entries that have none. */
  settle?: ReadonlyArray<Pick<LogEntry, 'seq' | 'outcome' | 'refusal'>>;
}

export interface DelegationLogStore {
  /** Entries of a log, ascending by seq. */
  load(logId: string): Promise<LogEntry[]>;
  /** Applies appends and outcomes atomically; any conflict aborts all of it. */
  commit(logId: string, changes: LogCommit): Promise<void>;
  delete(logId: string): Promise<void>;
}

function isStored(v: unknown): v is StoredLogEntry {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as StoredLogEntry;
  return typeof e.key === 'string' && typeof e.logId === 'string' && Number.isInteger(e.seq) && typeof e.command === 'object' && e.command !== null;
}

const toEntry = ({ key: _key, logId: _logId, schemaVersion: _v, ...entry }: StoredLogEntry): LogEntry => entry;

export class IndexedDbDelegationLogStore implements DelegationLogStore {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}

  async load(logId: string): Promise<LogEntry[]> {
    const db = await this.getDb();
    const rows = (await requestToPromise(db.transaction(ENTRIES, 'readonly').objectStore(ENTRIES).index('logId').getAll(logId))) as unknown[];
    const entries = rows.filter(isStored);
    const newer = entries.find((e) => e.schemaVersion > DELEGATION_RECORD_VERSION);
    if (newer) throw new Error(`Delegation log ${logId} was written by a newer version (record schema ${newer.schemaVersion}).`);
    return entries.map(toEntry).sort((a, b) => a.seq - b.seq);
  }

  async commit(logId: string, changes: LogCommit): Promise<void> {
    if (!LOG_ID.test(logId)) throw new Error(`Invalid delegation log id "${logId}".`);
    const db = await this.getDb();
    const tx = db.transaction(ENTRIES, 'readwrite');
    const store = tx.objectStore(ENTRIES);
    const done = transactionDone(tx);
    let failure: Error | undefined;
    const fail = (message: string) => {
      failure ??= new Error(message);
      tx.abort();
    };
    for (const entry of changes.append ?? []) {
      // add: an existing key aborts the whole transaction.
      store.add(structuredClone({ ...entry, key: entryKey(logId, entry.seq), logId, schemaVersion: DELEGATION_RECORD_VERSION }));
    }
    for (const s of changes.settle ?? []) {
      const req = store.get(entryKey(logId, s.seq));
      req.onsuccess = () => {
        const cur = req.result as unknown;
        if (!isStored(cur)) return fail(`Delegation log ${logId} has no entry ${s.seq}.`);
        if (cur.outcome !== undefined) return fail(`Entry ${s.seq} of ${logId} already has outcome ${cur.outcome}.`);
        const next: StoredLogEntry = { ...cur, outcome: s.outcome };
        if (s.refusal !== undefined) next.refusal = s.refusal;
        store.put(next);
      };
    }
    try {
      await done;
    } catch (e) {
      throw failure ?? e;
    }
  }

  async delete(logId: string): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(ENTRIES, 'readwrite');
    const store = tx.objectStore(ENTRIES);
    const keys = await requestToPromise(store.index('logId').getAllKeys(logId));
    for (const k of keys) store.delete(k);
    await transactionDone(tx);
  }
}

/**
 * A simulation whose every command is durably logged: intent before the
 * command is applied, outcome after. One command at a time. If saving the
 * outcome fails, this instance refuses further commands; reopening
 * reconciles the log (the interrupted command becomes uncertain).
 */
export class DurableDelegation {
  private busy = false;
  private broken = false;

  private constructor(
    private readonly store: DelegationLogStore,
    readonly logId: string,
    readonly sim: MultiAgentSimulation,
  ) {}

  /** Loads, reconciles and persists the reconciliation before returning. */
  static async open(store: DelegationLogStore, logId: string, roles: readonly AgentRole[], options: SimulationOptions = {}): Promise<{ delegation: DurableDelegation; report: ReconcileResult }> {
    const entries = await store.load(logId);
    const report = reconcileLog(roles, entries, options);
    if (report.changed) await store.commit(logId, { settle: report.settled, append: report.appended });
    return { delegation: new DurableDelegation(store, logId, report.sim), report };
  }

  async dispatch(command: SimCommand): Promise<Outcome<unknown>> {
    if (this.broken) throw new Error('A command outcome was not saved; reopen the delegation log to reconcile it.');
    if (this.busy) throw new Error('Another delegation command is in progress.');
    this.busy = true;
    try {
      const intent: LogEntry = { seq: this.sim.log.length + 1, at: this.sim.now, command: structuredClone(command) };
      await this.store.commit(this.logId, { append: [intent] });
      const res = this.sim.dispatch(command);
      const entry = this.sim.log[intent.seq - 1]!;
      try {
        await this.store.commit(this.logId, { settle: [{ seq: entry.seq, outcome: entry.outcome, ...(entry.refusal !== undefined && { refusal: entry.refusal }) }] });
      } catch (e) {
        this.broken = true;
        throw e;
      }
      return res;
    } finally {
      this.busy = false;
    }
  }
}
