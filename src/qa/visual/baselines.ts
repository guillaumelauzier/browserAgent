/**
 * Approved reference pictures, kept on this computer in their own database.
 * A run only ever adds candidates. `approve` is the single way to set or
 * replace a baseline, and it names both digests, so a person decides on
 * exactly the two pictures they saw.
 */
import { requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import type { BaselineKey, ElementFact, MaskRegion, Rect } from './types';

export interface StoredShot {
  /** `keyId(key)`. */
  id: string;
  key: BaselineKey;
  digest: string;
  /** Redacted PNG data URL. */
  image: string;
  masks: MaskRegion[];
  /** Hidden areas in image pixels. */
  painted: Rect[];
  /** What was on screen, to name a changed area and to notice a control that is gone. */
  elements: Pick<ElementFact, 'selector' | 'kind' | 'role' | 'name' | 'rect'>[];
  /** Defects already present, so that only new ones are called new. */
  defects: string[];
  capturedAt: number;
}

export interface Baseline extends StoredShot {
  approvedAt: number;
  /** Earlier approvals, newest last. */
  history: { from: string | null; to: string; at: number }[];
}

export interface Approval {
  key: BaselineKey;
  /** Digest of the baseline being replaced; null when there is none yet. */
  oldDigest: string | null;
  newDigest: string;
}

export type ApprovalResult = { ok: true; baseline: Baseline; evicted: BaselineKey[] } | { ok: false; code: 'UNKNOWN_CANDIDATE' | 'BASELINE_CHANGED'; reason: string };

export interface Retention {
  baselines: number;
  baselineMs: number;
  candidates: number;
  candidateMs: number;
}

const DAY = 86_400_000;
export const RETENTION: Retention = { baselines: 100, baselineMs: 180 * DAY, candidates: 20, candidateMs: 7 * DAY };

export interface BaselineRepository {
  load(key: BaselineKey): Promise<Baseline | undefined>;
  /** Keys of all approved baselines, to explain why none matches. */
  keys(): Promise<BaselineKey[]>;
  saveCandidate(shot: StoredShot, now: number): Promise<void>;
  approve(approval: Approval, now: number): Promise<ApprovalResult>;
  /** Deletes what is past its limit. */
  prune(now: number): Promise<BaselineKey[]>;
  /** Deletes every picture. */
  clear(): Promise<void>;
}

/** What the owner's page needs beyond a run. */
export interface PictureRepository extends BaselineRepository {
  all(): Promise<{ baselines: Baseline[]; candidates: StoredShot[] }>;
  /** Deletes the candidates of one key. */
  discard(id: string): Promise<void>;
  /** Deletes one approved picture. */
  remove(id: string): Promise<void>;
  /** Deletes every picture whose key matches. */
  forget(which: (k: BaselineKey) => boolean): Promise<void>;
}

const PARTS = ['environment', 'page', 'revision', 'state', 'width', 'height', 'dpr', 'browser', 'colorScheme', 'reducedMotion', 'locale', 'longStrings'] as const satisfies readonly (keyof BaselineKey)[];

export const keyId = (k: BaselineKey): string => JSON.stringify(PARTS.map((p) => k[p]));

/** Why no baseline fits: the parts in which the closest one for the same page and state differs. */
export function explainMissing(want: BaselineKey, have: readonly BaselineKey[]): string {
  const near = have
    .filter((k) => k.page === want.page && k.state === want.state)
    .map((k) => PARTS.filter((p) => k[p] !== want[p]).map((p) => (p === 'environment' ? 'another environment' : p === 'revision' ? `version ${k[p]} instead of ${want[p]}` : `${p} ${String(k[p])} instead of ${String(want[p])}`)))
    .sort((a, b) => a.length - b.length)[0];
  return near ? `The closest approved one has ${near.join(', ')}.` : 'None is approved for this page and state.';
}

/** The decision itself, shared by every repository. */
export function decideApproval(a: Approval, current: Baseline | undefined, candidate: StoredShot | undefined, now: number): { ok: true; baseline: Baseline } | Extract<ApprovalResult, { ok: false }> {
  if ((current?.digest ?? null) !== a.oldDigest) return { ok: false, code: 'BASELINE_CHANGED', reason: 'The baseline is not the one that was shown for this decision. Compare again before approving.' };
  if (!candidate || candidate.digest !== a.newDigest) return { ok: false, code: 'UNKNOWN_CANDIDATE', reason: 'The new picture is no longer stored. Run the check again.' };
  return { ok: true, baseline: { ...candidate, approvedAt: now, history: [...(current?.history ?? []), { from: a.oldDigest, to: a.newDigest, at: now }].slice(-20) } };
}

/** Oldest first beyond the count, and everything past the age. */
export function expired<T extends { id: string }>(items: readonly T[], at: (t: T) => number, max: number, maxAge: number, now: number): T[] {
  const sorted = [...items].sort((a, b) => at(b) - at(a));
  return sorted.filter((t, i) => i >= max || now - at(t) > maxAge);
}

const DB = 'bia-qa-visual';
const VERSION = 1;
const BASELINES = 'baselines';
const CANDIDATES = 'candidates';

type StoredCandidate = StoredShot & { slot: string };
const slotOf = (id: string, digest: string) => `${id}|${digest}`;

function migrate(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) {
    db.createObjectStore(BASELINES, { keyPath: 'id' });
    db.createObjectStore(CANDIDATES, { keyPath: 'slot' });
  }
}

export class IndexedDbBaselines implements PictureRepository {
  private db?: Promise<IDBDatabase>;

  constructor(private readonly limits: Retention = RETENTION, private readonly name = DB, private readonly factory: IDBFactory = indexedDB) {}

  private open(): Promise<IDBDatabase> {
    return (this.db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = this.factory.open(this.name, VERSION);
      req.onupgradeneeded = (e) => migrate(req.result, e.oldVersion);
      req.onsuccess = () => {
        const db = req.result;
        const forget = () => { delete this.db; };
        db.onversionchange = () => { db.close(); forget(); };
        db.onclose = forget;
        resolve(db);
      };
      req.onerror = () => reject(req.error ?? new Error('The baseline database could not be opened.'));
      req.onblocked = () => reject(new Error('The baseline database is in use by another version.'));
    }).catch((e: unknown) => { delete this.db; throw e; }));
  }

  private async tx<T>(mode: IDBTransactionMode, work: (baselines: IDBObjectStore, candidates: IDBObjectStore) => Promise<T>): Promise<T> {
    const tx = (await this.open()).transaction([BASELINES, CANDIDATES], mode);
    const done = transactionDone(tx);
    done.catch(() => undefined);
    const out = await work(tx.objectStore(BASELINES), tx.objectStore(CANDIDATES));
    await done;
    return out;
  }

  load(key: BaselineKey): Promise<Baseline | undefined> {
    return this.tx('readonly', (b) => requestToPromise(b.get(keyId(key)) as IDBRequest<Baseline | undefined>));
  }

  keys(): Promise<BaselineKey[]> {
    return this.tx('readonly', async (b) => (await requestToPromise(b.getAll() as IDBRequest<Baseline[]>)).map((x) => x.key));
  }

  saveCandidate(shot: StoredShot, now: number): Promise<void> {
    return this.tx('readwrite', async (b, c) => {
      await requestToPromise(c.put({ ...shot, slot: slotOf(shot.id, shot.digest) } satisfies StoredCandidate));
      await this.pruneIn(b, c, now);
    });
  }

  approve(a: Approval, now: number): Promise<ApprovalResult> {
    const id = keyId(a.key);
    // One transaction: two approvals of the same baseline cannot both win.
    return this.tx('readwrite', async (b, c): Promise<ApprovalResult> => {
      const current = await requestToPromise(b.get(id) as IDBRequest<Baseline | undefined>);
      const stored = await requestToPromise(c.get(slotOf(id, a.newDigest)) as IDBRequest<StoredCandidate | undefined>);
      const { slot: _slot, ...candidate } = stored ?? { slot: '' };
      const d = decideApproval(a, current, stored && (candidate as StoredShot), now);
      if (!d.ok) return d;
      await requestToPromise(b.put(d.baseline));
      await requestToPromise(c.delete(slotOf(id, a.newDigest)));
      return { ...d, evicted: await this.pruneIn(b, c, now) };
    });
  }

  prune(now: number): Promise<BaselineKey[]> {
    return this.tx('readwrite', (b, c) => this.pruneIn(b, c, now));
  }

  clear(): Promise<void> {
    return this.tx('readwrite', async (b, c) => {
      await requestToPromise(b.clear());
      await requestToPromise(c.clear());
    });
  }

  all(): Promise<{ baselines: Baseline[]; candidates: StoredShot[] }> {
    return this.tx('readonly', async (b, c) => ({
      baselines: await requestToPromise(b.getAll() as IDBRequest<Baseline[]>),
      candidates: (await requestToPromise(c.getAll() as IDBRequest<StoredCandidate[]>)).map(({ slot: _slot, ...shot }) => shot),
    }));
  }

  discard(id: string): Promise<void> {
    return this.tx('readwrite', async (_b, c) => {
      for (const x of await requestToPromise(c.getAll() as IDBRequest<StoredCandidate[]>)) if (x.id === id) await requestToPromise(c.delete(x.slot));
    });
  }

  remove(id: string): Promise<void> {
    return this.tx('readwrite', async (b) => void (await requestToPromise(b.delete(id))));
  }

  forget(which: (k: BaselineKey) => boolean): Promise<void> {
    return this.tx('readwrite', async (b, c) => {
      for (const x of await requestToPromise(b.getAll() as IDBRequest<Baseline[]>)) if (which(x.key)) await requestToPromise(b.delete(x.id));
      for (const x of await requestToPromise(c.getAll() as IDBRequest<StoredCandidate[]>)) if (which(x.key)) await requestToPromise(c.delete(x.slot));
    });
  }

  private async pruneIn(b: IDBObjectStore, c: IDBObjectStore, now: number): Promise<BaselineKey[]> {
    const oldBaselines = expired(await requestToPromise(b.getAll() as IDBRequest<Baseline[]>), (x) => x.approvedAt, this.limits.baselines, this.limits.baselineMs, now);
    const oldCandidates = expired(await requestToPromise(c.getAll() as IDBRequest<StoredCandidate[]>), (x) => x.capturedAt, this.limits.candidates, this.limits.candidateMs, now);
    for (const x of oldBaselines) await requestToPromise(b.delete(x.id));
    for (const x of oldCandidates) await requestToPromise(c.delete(x.slot));
    return oldBaselines.map((x) => x.key);
  }
}
