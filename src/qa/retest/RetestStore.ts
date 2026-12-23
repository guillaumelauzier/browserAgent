/**
 * Retests on this device (#357), in their own small database: what the owner
 * set up, the runs, and the results. A result is added and never changed. The
 * saved QA runs are never written from here.
 */
import { AgentError } from '../../shared/types/results';
import { requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import { newestFirst, type HistoryEntry } from './history';
import type { RunConditions } from './pins';
import { sameBuild } from './pins';
import type { RetestProject } from './project';
import type { ReplayItem } from './runner';

export const QA_RETESTS_DB_NAME = 'browser-intelligence-agent-qa-retests';
const PROJECTS = 'projects';
const CONDITIONS = 'conditions';
const RUNS = 'runs';
const HISTORY = 'history';
const STATE = 'state';
const STOP = 'stop';
const DAY_MS = 86_400_000;

export type Trigger = 'manual' | 'schedule' | 'build';
export interface RetestRun {
  id: string;
  projectKey: string;
  trigger: Trigger;
  /** Digest of project, environment, address, checks and test version. With the build it says what this run is. */
  key: string;
  build: string;
  environment: string;
  testVersion: string;
  /** Raised when the owner deliberately repeats the same run. Always 0 for the other triggers. */
  round: number;
  /** The saved run whose findings are replayed. */
  baselineRunId: string;
  items: readonly ReplayItem[];
  /** Conditions of the chosen finding that did not fit, by fingerprint. */
  cut: Readonly<Record<string, number>>;
  status: 'running' | 'finished' | 'interrupted';
  startedAt: number;
  endedAt?: number;
  /** The results are on the notes of the findings too. */
  noted: boolean;
}

export type Claim = { status: 'claimed' } | { status: 'duplicate'; id: string };

export function openQaRetestsDatabase(name: string = QA_RETESTS_DB_NAME, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(PROJECTS, { keyPath: 'projectKey' });
      req.result.createObjectStore(CONDITIONS, { keyPath: 'runId' });
      req.result.createObjectStore(RUNS, { keyPath: 'id' }).createIndex('projectKey', 'projectKey');
      req.result.createObjectStore(HISTORY, { keyPath: 'id' }).createIndex('projectKey', 'projectKey');
      req.result.createObjectStore(STATE, { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open the QA retests database'));
    req.onblocked = () => reject(new Error('QA retests database open blocked by another connection'));
  });
}

export class RetestStore {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}

  private async read<T>(store: string, query: (s: IDBObjectStore) => IDBRequest): Promise<T> {
    return (await requestToPromise(query((await this.getDb()).transaction(store).objectStore(store)))) as T;
  }

  /** On disk when it returns. */
  private async write<T>(stores: string[], work: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    const tx = (await this.getDb()).transaction(stores, 'readwrite', { durability: 'strict' });
    const done = transactionDone(tx);
    done.catch(() => undefined);
    try {
      const out = await work(tx);
      await done;
      return out;
    } catch (e) {
      try {
        tx.abort();
      } catch {
        /* already finished */
      }
      throw e;
    }
  }

  project = (projectKey: string) => this.read<RetestProject | undefined>(PROJECTS, (s) => s.get(projectKey));
  projects = () => this.read<RetestProject[]>(PROJECTS, (s) => s.getAll());
  saveProject = (p: RetestProject) => this.write([PROJECTS], async (tx) => void tx.objectStore(PROJECTS).put(p));

  async conditions(runId: string): Promise<RunConditions | undefined> {
    return (await this.read<{ conditions: RunConditions } | undefined>(CONDITIONS, (s) => s.get(runId)))?.conditions;
  }
  saveConditions = (runId: string, conditions: RunConditions) => this.write([CONDITIONS], async (tx) => void tx.objectStore(CONDITIONS).put({ runId, conditions }));

  async history(projectKey: string, fingerprint?: string): Promise<HistoryEntry[]> {
    const all = await this.read<HistoryEntry[]>(HISTORY, (s) => s.index('projectKey').getAll(projectKey));
    return all.filter((e) => fingerprint === undefined || e.fingerprint === fingerprint).sort(newestFirst);
  }
  /** Adds the results that are not there yet and says which. */
  addHistory = (entries: readonly HistoryEntry[]): Promise<string[]> => this.write([HISTORY], (tx) => this.append(tx, entries));

  private async append(tx: IDBTransaction, entries: readonly HistoryEntry[]): Promise<string[]> {
    const store = tx.objectStore(HISTORY);
    const added: string[] = [];
    for (const e of entries) {
      if (await requestToPromise(store.count(e.id))) continue;
      store.add(e);
      added.push(e.id);
    }
    return added;
  }

  runs = () => this.read<RetestRun[]>(RUNS, (s) => s.getAll());

  async stopped(): Promise<boolean> {
    return (await this.read<unknown>(STATE, (s) => s.get(STOP))) !== undefined;
  }
  setStopped = (stopped: boolean, at: number) =>
    this.write([STATE], async (tx) => void (stopped ? tx.objectStore(STATE).put({ id: STOP, at }) : tx.objectStore(STATE).delete(STOP)));

  /** Marks that a project is being looked at now, unless that is not due or everything is stopped. */
  takeLook = (projectKey: string, everyMs: number, now: number): Promise<boolean> =>
    this.write([STATE], async (tx) => {
      const store = tx.objectStore(STATE);
      if (await requestToPromise(store.get(STOP))) return false;
      const last = (await requestToPromise(store.get(`look:${projectKey}`))) as { at: number } | undefined;
      // A clock that went back must not stop the looks for good.
      if (last && now >= last.at && now - last.at < everyMs) return false;
      store.put({ id: `look:${projectKey}`, at: now });
      return true;
    });

  /** Saves a run before it starts, or says why it may not. Everything is decided in one transaction. `busy`: this worker still works on a website. */
  claim = (run: RetestRun, runsPerDay: number, busy: () => boolean): Promise<Claim> =>
    this.write([RUNS, STATE], async (tx) => {
      const refuse = (message: string): never => {
        throw new AgentError('INVALID_STATE', message, false);
      };
      if (await requestToPromise(tx.objectStore(STATE).get(STOP))) refuse('Retests are stopped. Allow them again first.');
      const runs = (await requestToPromise(tx.objectStore(RUNS).getAll())) as RetestRun[];
      const automatic = run.trigger !== 'manual';
      const twin = runs.find(
        (r) =>
          sameBuild(r.build, run.build) &&
          ((r.key === run.key && r.round >= run.round) ||
            // The checks of an automatic run can change with a newly saved report. The build has still been tested.
            (automatic && r.trigger !== 'manual' && r.projectKey === run.projectKey && r.environment === run.environment && r.testVersion === run.testVersion)),
      );
      if (twin) return { status: 'duplicate', id: twin.id };
      if (busy() || runs.some((r) => r.status === 'running')) refuse('Another retest is running.');
      if (runs.filter((r) => r.projectKey === run.projectKey && r.startedAt > run.startedAt - DAY_MS).length >= runsPerDay) refuse('The limit of runs in 24 hours is reached for this project.');
      tx.objectStore(RUNS).add(run);
      return { status: 'claimed' };
    });

  /** Closes a running run together with its results. False when it was closed already; nothing is changed then. */
  close = (id: string, status: 'finished' | 'interrupted', at: number, results: readonly HistoryEntry[]): Promise<boolean> =>
    this.write([RUNS, HISTORY], async (tx) => {
      const run = (await requestToPromise(tx.objectStore(RUNS).get(id))) as RetestRun | undefined;
      if (run?.status !== 'running') return false;
      tx.objectStore(RUNS).put({ ...run, status, endedAt: at });
      await this.append(tx, results);
      return true;
    });

  markNoted = (id: string) =>
    this.write([RUNS], async (tx) => {
      const run = (await requestToPromise(tx.objectStore(RUNS).get(id))) as RetestRun | undefined;
      if (run) tx.objectStore(RUNS).put({ ...run, noted: true });
    });
}
