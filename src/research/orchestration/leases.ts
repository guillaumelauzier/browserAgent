/**
 * Exclusive, fenced per-conversation leases (issue #36).
 *
 * Every researcher conversation is driven by at most one worker at a time. A
 * worker acquires the conversation's lease before it types into it, renews it
 * while it works, and calls `validateFence` immediately before each submit.
 *
 *  - Concurrent acquires yield exactly one owner (Memory: no await between
 *    read and write; IndexedDB: read-decide-write in one readwrite
 *    transaction, which IndexedDB serialises per store).
 *  - Each grant carries a fencing token that is strictly increasing per
 *    conversation and never reused, even after release or expiry: the record
 *    keeps the last token issued after the lease itself is gone.
 *  - An expired lease can be taken over and the new owner gets a higher token;
 *    the stale worker's token then fails `validateFence`, so it cannot submit.
 *  - A recorded lease can be taken over (`takeover`) by a new worker that
 *    presents the current token (from its durable assignment record): the
 *    new owner gets a higher token, so the previous holder (a stopped or
 *    stalled worker generation) is fenced. Fence checks may also require the
 *    holder (`validateFence(..., holder)`), not only the token (#174 D1/D2).
 *  - A conversation is bound to the project that first leased it. Another
 *    project is refused, live lease or not, until the owner project unbinds it
 *    (archiving the project): one conversation is never leased by two projects.
 *
 * Records live in the local-only `orchestrationState` store (`kind: 'lease'`).
 */
import { STORES, requestToPromise, transactionDone } from '../../storage/indexeddb/db';

export const LEASE_LIMITS = {
  minTtlMs: 1_000,
  maxTtlMs: 24 * 60 * 60 * 1_000,
  maxKeyChars: 300,
  maxHolderChars: 200,
};

export interface ConversationLease {
  conversationKey: string;
  /** Worker identity (opaque, local). */
  holder: string;
  projectId: string;
  agentId: string;
  fencingToken: number;
  acquiredAt: number;
  expiresAt: number;
}

/** The persisted record of one conversation. Kept after release so tokens are never reused. */
export interface LeaseRecord {
  id: string;
  kind: 'lease';
  conversationKey: string;
  /** Project the conversation is bound to; cleared only by `unbind`. */
  projectId: string;
  /** Highest fencing token ever issued for this conversation. */
  lastToken: number;
  lease?: ConversationLease;
  updatedAt: number;
}

export interface AcquireRequest {
  conversationKey: string;
  projectId: string;
  agentId: string;
  holder: string;
  now: number;
  ttlMs: number;
}

export interface RenewRequest {
  conversationKey: string;
  holder: string;
  fencingToken: number;
  now: number;
  ttlMs: number;
}

/** A fenced takeover of a recorded lease: `fencingToken` must be the current one. */
export interface TakeoverRequest {
  conversationKey: string;
  fencingToken: number;
  holder: string;
  now: number;
  ttlMs: number;
}

export type LeaseRefusal = 'held' | 'cross_project' | 'expired' | 'superseded' | 'released' | 'unknown' | 'invalid';

export type AcquireResult =
  | { ok: true; lease: ConversationLease }
  | { ok: false; reason: 'held'; heldBy: string; expiresAt: number }
  | { ok: false; reason: 'cross_project'; projectId: string }
  | { ok: false; reason: 'invalid'; error: string };

export type LeaseCheck = { ok: true; lease: ConversationLease } | { ok: false; reason: LeaseRefusal };

export interface LeaseStore {
  acquire(req: AcquireRequest): Promise<AcquireResult>;
  renew(req: RenewRequest): Promise<LeaseCheck>;
  /** Releases the lease only when `fencingToken` is the current one. */
  release(conversationKey: string, fencingToken: number, now: number): Promise<LeaseCheck>;
  /**
   * Must be called immediately before submitting: refuses a superseded, released or expired token,
   * and, when `holder` is given, a lease held by another holder.
   */
  validateFence(conversationKey: string, fencingToken: number, now: number, holder?: string): Promise<LeaseCheck>;
  /**
   * Gives the lease whose current token is `fencingToken` to `holder` with a new, higher token.
   * The previous holder's token is then superseded. Refused for any other token.
   */
  takeover(req: TakeoverRequest): Promise<LeaseCheck>;
  /** The live lease, if any. */
  current(conversationKey: string, now: number): Promise<ConversationLease | undefined>;
  /** All live leases (for the scheduler). */
  live(now: number): Promise<ConversationLease[]>;
  /** Frees a conversation from its project (archived project). Refused while a live lease exists. */
  unbind(conversationKey: string, projectId: string, now: number): Promise<boolean>;
}

export const leaseRecordId = (conversationKey: string) => `lease:${conversationKey}`;

const isLive = (l: ConversationLease | undefined, now: number): l is ConversationLease => !!l && l.expiresAt > now;

function requestProblem(r: { conversationKey: string; holder: string; now: number; ttlMs: number }): string | undefined {
  if (!r.conversationKey || r.conversationKey.length > LEASE_LIMITS.maxKeyChars) return 'The conversation key is missing or too long.';
  if (!r.holder || r.holder.length > LEASE_LIMITS.maxHolderChars) return 'The lease holder is missing or too long.';
  if (!Number.isFinite(r.now)) return 'The clock value is not a number.';
  if (!Number.isFinite(r.ttlMs) || r.ttlMs < LEASE_LIMITS.minTtlMs || r.ttlMs > LEASE_LIMITS.maxTtlMs) return 'The lease duration is out of range.';
  return undefined;
}

/* Pure decisions: (record, request) -> (next record | undefined to keep, result). */

export function decideAcquire(rec: LeaseRecord | undefined, req: AcquireRequest): { next?: LeaseRecord; result: AcquireResult } {
  const problem = requestProblem(req) ?? (!req.projectId || !req.agentId ? 'The project and researcher IDs are required.' : undefined);
  if (problem) return { result: { ok: false, reason: 'invalid', error: problem } };
  if (rec && rec.projectId && rec.projectId !== req.projectId) return { result: { ok: false, reason: 'cross_project', projectId: rec.projectId } };
  if (rec && isLive(rec.lease, req.now)) {
    return { result: { ok: false, reason: 'held', heldBy: rec.lease.holder, expiresAt: rec.lease.expiresAt } };
  }
  const lease: ConversationLease = {
    conversationKey: req.conversationKey,
    holder: req.holder,
    projectId: req.projectId,
    agentId: req.agentId,
    fencingToken: (rec?.lastToken ?? 0) + 1,
    acquiredAt: req.now,
    expiresAt: req.now + req.ttlMs,
  };
  const next: LeaseRecord = { id: leaseRecordId(req.conversationKey), kind: 'lease', conversationKey: req.conversationKey, projectId: req.projectId, lastToken: lease.fencingToken, lease, updatedAt: req.now };
  return { next, result: { ok: true, lease: { ...lease } } };
}

export function checkFence(rec: LeaseRecord | undefined, token: number, now: number, holder?: string): LeaseCheck {
  if (!rec) return { ok: false, reason: 'unknown' };
  if (!Number.isInteger(token) || token < 1 || token > rec.lastToken) return { ok: false, reason: 'unknown' };
  if (token < rec.lastToken) return { ok: false, reason: 'superseded' };
  if (!rec.lease || rec.lease.fencingToken !== token) return { ok: false, reason: 'released' };
  if (!isLive(rec.lease, now)) return { ok: false, reason: 'expired' };
  if (holder !== undefined && rec.lease.holder !== holder) return { ok: false, reason: 'superseded' };
  return { ok: true, lease: { ...rec.lease } };
}

export function decideTakeover(rec: LeaseRecord | undefined, req: TakeoverRequest): { next?: LeaseRecord; result: LeaseCheck } {
  if (requestProblem(req)) return { result: { ok: false, reason: 'invalid' } };
  if (!rec) return { result: { ok: false, reason: 'unknown' } };
  const t = req.fencingToken;
  if (!Number.isInteger(t) || t < 1 || t > rec.lastToken) return { result: { ok: false, reason: 'unknown' } };
  if (t < rec.lastToken) return { result: { ok: false, reason: 'superseded' } };
  if (!rec.lease || rec.lease.fencingToken !== t) return { result: { ok: false, reason: 'released' } };
  const lease: ConversationLease = { ...rec.lease, holder: req.holder, fencingToken: rec.lastToken + 1, acquiredAt: req.now, expiresAt: req.now + req.ttlMs };
  return { next: { ...rec, lastToken: lease.fencingToken, lease, updatedAt: req.now }, result: { ok: true, lease: { ...lease } } };
}

export function decideRenew(rec: LeaseRecord | undefined, req: RenewRequest): { next?: LeaseRecord; result: LeaseCheck } {
  if (requestProblem(req)) return { result: { ok: false, reason: 'invalid' } };
  const check = checkFence(rec, req.fencingToken, req.now);
  if (!check.ok) return { result: check };
  if (check.lease.holder !== req.holder) return { result: { ok: false, reason: 'superseded' } };
  const lease = { ...check.lease, expiresAt: req.now + req.ttlMs };
  return { next: { ...rec!, lease, updatedAt: req.now }, result: { ok: true, lease: { ...lease } } };
}

export function decideRelease(rec: LeaseRecord | undefined, token: number, now: number): { next?: LeaseRecord; result: LeaseCheck } {
  if (!rec) return { result: { ok: false, reason: 'unknown' } };
  if (!Number.isInteger(token) || token < 1 || token > rec.lastToken) return { result: { ok: false, reason: 'unknown' } };
  if (token < rec.lastToken) return { result: { ok: false, reason: 'superseded' } };
  if (!rec.lease || rec.lease.fencingToken !== token) return { result: { ok: false, reason: 'released' } };
  const released = { ...rec.lease };
  const next: LeaseRecord = { ...rec, updatedAt: now };
  delete next.lease;
  return { next, result: { ok: true, lease: released } };
}

/* ------------------------------------------------------------------ */

export class MemoryLeaseStore implements LeaseStore {
  readonly records = new Map<string, LeaseRecord>();

  private apply<R>(key: string, decide: (rec: LeaseRecord | undefined) => { next?: LeaseRecord; result: R }): R {
    // No await between read and write: concurrent callers are serialised by the event loop.
    const cur = this.records.get(key);
    const { next, result } = decide(cur ? structuredClone(cur) : undefined);
    if (next) this.records.set(key, structuredClone(next));
    return result;
  }

  async acquire(req: AcquireRequest) {
    return this.apply(req.conversationKey, (r) => decideAcquire(r, req));
  }
  async renew(req: RenewRequest) {
    return this.apply(req.conversationKey, (r) => decideRenew(r, req));
  }
  async release(conversationKey: string, fencingToken: number, now: number) {
    return this.apply(conversationKey, (r) => decideRelease(r, fencingToken, now));
  }
  async validateFence(conversationKey: string, fencingToken: number, now: number, holder?: string) {
    return checkFence(this.records.get(conversationKey), fencingToken, now, holder);
  }
  async takeover(req: TakeoverRequest) {
    return this.apply(req.conversationKey, (r) => decideTakeover(r, req));
  }
  async current(conversationKey: string, now: number) {
    const l = this.records.get(conversationKey)?.lease;
    return isLive(l, now) ? { ...l } : undefined;
  }
  async live(now: number) {
    return [...this.records.values()].flatMap((r) => (isLive(r.lease, now) ? [{ ...r.lease }] : []));
  }
  async unbind(conversationKey: string, projectId: string, now: number) {
    const r = this.records.get(conversationKey);
    if (!r) return true;
    if (r.projectId !== projectId || isLive(r.lease, now)) return false;
    // Keep the token high-water mark: rebinding later continues above it.
    this.records.set(conversationKey, { ...r, projectId: '', updatedAt: now });
    return true;
  }
}

export class IndexedDbLeaseStore implements LeaseStore {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}

  /** Read, decide and write in one readwrite transaction. */
  private async apply<R>(key: string, decide: (rec: LeaseRecord | undefined) => { next?: LeaseRecord; result: R }): Promise<R> {
    const db = await this.getDb();
    const tx = db.transaction(STORES.orchestrationState, 'readwrite');
    const store = tx.objectStore(STORES.orchestrationState);
    const cur = (await requestToPromise(store.get(leaseRecordId(key)))) as LeaseRecord | undefined;
    const { next, result } = decide(cur);
    if (next) store.put(next);
    await transactionDone(tx);
    return result;
  }

  private async read(key: string): Promise<LeaseRecord | undefined> {
    const db = await this.getDb();
    return (await requestToPromise(db.transaction(STORES.orchestrationState, 'readonly').objectStore(STORES.orchestrationState).get(leaseRecordId(key)))) as LeaseRecord | undefined;
  }

  async acquire(req: AcquireRequest) {
    return this.apply(req.conversationKey, (r) => decideAcquire(r, req));
  }
  async renew(req: RenewRequest) {
    return this.apply(req.conversationKey, (r) => decideRenew(r, req));
  }
  async release(conversationKey: string, fencingToken: number, now: number) {
    return this.apply(conversationKey, (r) => decideRelease(r, fencingToken, now));
  }
  async validateFence(conversationKey: string, fencingToken: number, now: number, holder?: string) {
    return checkFence(await this.read(conversationKey), fencingToken, now, holder);
  }
  async takeover(req: TakeoverRequest) {
    return this.apply(req.conversationKey, (r) => decideTakeover(r, req));
  }
  async current(conversationKey: string, now: number) {
    const l = (await this.read(conversationKey))?.lease;
    return isLive(l, now) ? l : undefined;
  }
  async live(now: number) {
    const db = await this.getDb();
    const all = (await requestToPromise(db.transaction(STORES.orchestrationState, 'readonly').objectStore(STORES.orchestrationState).index('kind').getAll('lease'))) as LeaseRecord[];
    return all.flatMap((r) => (isLive(r.lease, now) ? [r.lease] : []));
  }
  async unbind(conversationKey: string, projectId: string, now: number) {
    return this.apply(conversationKey, (r) => {
      if (!r) return { result: true };
      if (r.projectId !== projectId || isLive(r.lease, now)) return { result: false };
      return { next: { ...r, projectId: '', updatedAt: now }, result: true };
    });
  }
}
