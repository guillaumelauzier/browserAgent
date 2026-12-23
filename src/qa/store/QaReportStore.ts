/**
 * Local storage of test runs and the owner's notes on findings (#355). It has
 * its own small database, so its versions never mix with the main one.
 *
 * For other modules:
 * - `saveRun` stores a finished run. A run never changes afterwards.
 * - `runsWith(fingerprint)` lists the reports that hold a finding (#356).
 * - `annotate(fingerprint, { retest })` records a retest result (#357).
 */
import { AgentError } from '../../shared/types/results';
import { requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import { annotate, restoreAnnotation, type Annotation, type AnnotationPatch } from '../report/annotations';
import { readRunRecord, runRecord } from '../report/json';
import type { QaRun } from '../report/run';
import { buildReport } from '../report/view';

export const QA_DB_NAME = 'browser-intelligence-agent-qa';
const QA_DB_VERSION = 1;
/** Saving one more removes the run that was saved first. */
export const MAX_RUNS = 20;

const RUNS = 'runs';
const RECORDS = 'records';
const ANNOTATIONS = 'annotations';
const ALL = [RUNS, RECORDS, ANNOTATIONS];

export interface RunSummary {
  id: string;
  savedAt: number;
  startedAt: number;
  endedAt?: number;
  complete: boolean;
  findings: number;
}
/** `fingerprints` is indexed: it answers which reports hold a finding. */
type StoredSummary = RunSummary & { fingerprints: string[] };

export interface SaveResult {
  /** False when this very run was already saved. */
  added: boolean;
  /** Runs removed to stay within {@link MAX_RUNS}. */
  removed: string[];
  /** Notes taken over. A note that is already here is kept instead. */
  notesAdded: number;
}

export function openQaDatabase(name: string = QA_DB_NAME, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, QA_DB_VERSION);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(RUNS, { keyPath: 'id' }).createIndex('fingerprints', 'fingerprints', { multiEntry: true });
      req.result.createObjectStore(RECORDS, { keyPath: 'id' });
      req.result.createObjectStore(ANNOTATIONS, { keyPath: 'fingerprint' });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open the QA database'));
    req.onblocked = () => reject(new Error('QA database open blocked by another connection'));
  });
}

const publicSummary = ({ fingerprints: _, ...s }: StoredSummary): RunSummary => s;
const newestFirst = (a: RunSummary, b: RunSummary) => b.savedAt - a.savedAt;

/** Removes a run, and the notes on findings that no other run has. */
async function remove(tx: IDBTransaction, run: StoredSummary): Promise<void> {
  tx.objectStore(RUNS).delete(run.id);
  tx.objectStore(RECORDS).delete(run.id);
  for (const f of run.fingerprints) if (!(await requestToPromise(tx.objectStore(RUNS).index('fingerprints').count(f)))) tx.objectStore(ANNOTATIONS).delete(f);
}

export class QaReportStore {
  /** The run read last: checking a large one again takes noticeable time, and it cannot have changed. */
  private last: { json: string; run: QaRun } | undefined;

  constructor(private readonly deps: { getDb: () => Promise<IDBDatabase>; now?: () => number }) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async write<T>(work: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    const tx = (await this.deps.getDb()).transaction(ALL, 'readwrite');
    const done = transactionDone(tx);
    // Handled below; without this a failure inside `work` would also surface as an unhandled rejection.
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

  private async read<T>(store: string, query: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return requestToPromise(query((await this.deps.getDb()).transaction(store).objectStore(store)));
  }

  /** `notes` come with an imported report. */
  async saveRun(run: QaRun, notes: readonly Annotation[] = []): Promise<SaveResult> {
    const report = buildReport(run);
    const json = JSON.stringify(runRecord(run));
    const { id, startedAt, endedAt } = run.facts;
    return this.write(async (tx) => {
      const saved = (await requestToPromise(tx.objectStore(RECORDS).get(id))) as { json: string } | undefined;
      if (saved && saved.json !== json) throw new AgentError('INVALID_STATE', 'A different run with the same ID is already saved. Delete that one first.', false);
      const removed: string[] = [];
      if (!saved) {
        const others = ((await requestToPromise(tx.objectStore(RUNS).getAll())) as StoredSummary[]).sort(newestFirst);
        const summary: StoredSummary = {
          id,
          // Later than every other run even when the clock went back, so this one is never the one removed.
          savedAt: Math.max(this.now(), (others[0]?.savedAt ?? 0) + 1),
          startedAt,
          ...(endedAt !== undefined ? { endedAt } : {}),
          complete: report.complete,
          findings: report.totals.findings,
          fingerprints: report.findings.map((f) => f.fingerprint),
        };
        tx.objectStore(RUNS).add(summary);
        tx.objectStore(RECORDS).add({ id, json });
        for (const old of others.slice(MAX_RUNS - 1)) {
          await remove(tx, old);
          removed.push(old.id);
        }
      }
      let notesAdded = 0;
      for (const note of notes) {
        if (await requestToPromise(tx.objectStore(ANNOTATIONS).count(note.fingerprint))) continue;
        tx.objectStore(ANNOTATIONS).add(note);
        notesAdded++;
      }
      return { added: !saved, removed, notesAdded };
    });
  }

  /** Last saved first. */
  async listRuns(): Promise<RunSummary[]> {
    return ((await this.read(RUNS, (s) => s.getAll())) as StoredSummary[]).sort(newestFirst).map(publicSummary);
  }

  /** The reports that hold a finding, last saved first. */
  async runsWith(fingerprint: string): Promise<RunSummary[]> {
    return ((await this.read(RUNS, (s) => s.index('fingerprints').getAll(fingerprint))) as StoredSummary[]).sort(newestFirst).map(publicSummary);
  }

  /** The run after the privacy check, with the notes on its findings. */
  async getRun(id: string): Promise<{ run: QaRun; annotations: Annotation[] }> {
    const saved = (await this.read(RECORDS, (s) => s.get(id))) as { json: string } | undefined;
    if (!saved) throw new AgentError('NOT_FOUND', 'This run is not saved here any more.', false);
    if (this.last?.json !== saved.json) {
      const read = await readRunRecord(JSON.parse(saved.json));
      if (!read.ok) throw new AgentError('DATA_SOURCE_ERROR', `This run could not be read. ${read.reason}`, false);
      this.last = { json: saved.json, run: read.run };
    }
    const { run } = this.last!;
    const { defects, hypotheses, untested } = run.snapshot;
    const known = new Set([...defects, ...hypotheses, ...untested].map((f) => f.fingerprint));
    const annotations = ((await this.read(ANNOTATIONS, (s) => s.getAll())) as Annotation[]).flatMap((a) => {
      const r = known.has(a.fingerprint) ? restoreAnnotation(a, this.now()) : undefined;
      return r?.ok ? [r.value] : [];
    });
    return { run, annotations };
  }

  /** Changes the given parts of a note. The finding must be in a saved run. */
  async annotate(fingerprint: string, patch: AnnotationPatch): Promise<Annotation> {
    return this.write(async (tx) => {
      if (!(await requestToPromise(tx.objectStore(RUNS).index('fingerprints').count(fingerprint)))) throw new AgentError('NOT_FOUND', 'No saved run has this finding.', false);
      const current = (await requestToPromise(tx.objectStore(ANNOTATIONS).get(fingerprint))) as Annotation | undefined;
      const next = annotate(fingerprint, current, patch, this.now());
      if (!next.ok) throw new AgentError('INVALID_ACTION', next.reason, false);
      tx.objectStore(ANNOTATIONS).put(next.value);
      return next.value;
    });
  }

  async deleteRun(id: string): Promise<void> {
    await this.write(async (tx) => {
      const run = (await requestToPromise(tx.objectStore(RUNS).get(id))) as StoredSummary | undefined;
      if (run) await remove(tx, run);
    });
    this.last = undefined;
  }
}
