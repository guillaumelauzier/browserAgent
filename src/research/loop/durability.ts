/**
 * Worker durability for the research loop (#174 defects D1–D3, #36, #42).
 *
 * Helpers the engine uses so that several engine instances (worker
 * generations after an MV3 restart, or two live contexts over one IndexedDB)
 * never send a message twice and never stall on each other's leftovers:
 *
 *  - **Instance holders.** Every engine instance gets its own lease holder,
 *    `<base>#gen-<random>`, so a lease names the worker generation that took
 *    it (D1, D2).
 *  - **Project step leases** (D1). A durable, fenced lease on `step:<loopId>`
 *    is taken before a project is stepped and released after. Only its holder
 *    steps the project; its token is checked again (and extended) right before
 *    the write-ahead record and right before Send.
 *  - **Recorded conversation leases** (D1, D2). A conversation lease recorded
 *    on the project's own assignment is renewed, or taken over with a higher
 *    token when an earlier worker generation holds it, by whoever holds the
 *    project's step lease. The earlier holder's token is then superseded.
 *  - **Orphaned dispatch leases** (D2). A lease taken by a worker generation
 *    that stopped before the scheduler commit or before recording the
 *    dispatch is released, and its scheduler slot requeued, but only when the
 *    assignment's message shows no sign that it may have been sent. Otherwise
 *    nothing is reclaimed and the existing "ask the owner" path applies.
 *  - **Scheduler compare-and-set** (D3). Mutations of the shared scheduler
 *    state are serialised inside one process, retried with jittered backoff
 *    across processes, and on exhaustion reported as transient contention:
 *    the project is stepped again later; the owner is not asked.
 *
 * Nothing here relaxes a gate: fencing only ever refuses or defers a send.
 */
import type { AcquireRequest, AcquireResult, ConversationLease, LeaseCheck, LeaseStore } from '../orchestration/leases';
import { conversationKeyOf, projectConversationUrls } from '../orchestration/registry';
import type { RegistryStore } from '../orchestration/RegistryStore';
import { SchedulerError, emptySchedulerState, type SchedulerState, type SchedulerStateStore } from '../orchestration/scheduler';
import { mayTypeWithoutConfirmation } from './dispatch';
import { TurnConflictError } from './LoopRepository';
import type { ChatTurn, LoopAssignment, LoopProject } from './types';

/** Counters for diagnostics and benchmarks (per engine instance). */
export interface DurabilityStats {
  /** Scheduler compare-and-set attempts that met a concurrent change and were retried. */
  schedulerCasRetries: number;
  /** Steps deferred to the next tick because the scheduler stayed contended (D3); no owner action. */
  schedulerDeferrals: number;
  /** Turn writes refused because another worker changed the turn first (D1). */
  turnWriteConflicts: number;
  /** Steps skipped because another worker holds the project's step lease (D1). */
  stepLeaseRefusals: number;
  /** Sends not made because the step lease was lost right before them (D1). */
  stepLeaseLost: number;
  /** Conversation leases taken over from an earlier worker generation (D1, D2). */
  leasesTakenOver: number;
  /** Orphaned dispatch leases released after a worker stopped (D2). */
  leasesReclaimed: number;
}

export const newDurabilityStats = (): DurabilityStats => ({ schedulerCasRetries: 0, schedulerDeferrals: 0, turnWriteConflicts: 0, stepLeaseRefusals: 0, stepLeaseLost: 0, leasesTakenOver: 0, leasesReclaimed: 0 });

/* ------------------------------------------------------------------ */
/* Holders                                                             */
/* ------------------------------------------------------------------ */

const GENERATION = /#gen-[0-9a-f]{8,32}$/;

/** A lease holder unique to this engine instance (worker generation). */
export function instanceHolder(base: string, random: () => string = randomHex): string {
  return `${base.slice(0, 150)}#gen-${random()}`;
}

/** Whether `holder` is an engine worker generation (this build's format, or the legacy shared `base`). */
export const isEngineHolder = (holder: string, base: string): boolean => GENERATION.test(holder) || holder === base;

function randomHex(): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/* ------------------------------------------------------------------ */
/* Transient conditions                                                */
/* ------------------------------------------------------------------ */

/** The shared scheduler stayed contended through every retry: try again at the next step. */
export class SchedulerContention extends SchedulerError {
  constructor(attempts: number) {
    super(`The scheduler state kept changing elsewhere (${attempts} attempts); the step is retried later.`, 'conflict');
    this.name = 'SchedulerContention';
  }
}

/** This instance no longer holds the project's step lease: another worker steps it now. */
export class StepLeaseLost extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepLeaseLost';
  }
}

/**
 * Whether a step error only means "another worker got there first": the step
 * is retried later, nothing is blocked and the owner is not asked.
 */
export function transientStepError(e: unknown, stats?: DurabilityStats): boolean {
  if (e instanceof SchedulerContention) {
    if (stats) stats.schedulerDeferrals += 1;
    return true;
  }
  if (e instanceof TurnConflictError) {
    if (stats) stats.turnWriteConflicts += 1;
    return true;
  }
  return e instanceof StepLeaseLost;
}

/* ------------------------------------------------------------------ */
/* Scheduler compare-and-set (D3)                                      */
/* ------------------------------------------------------------------ */

const schedulerLocks = new WeakMap<object, Map<string, Promise<unknown>>>();

/**
 * Runs `fn` with exclusive use of one scheduler state (store + pool) inside
 * this process: concurrent project steps of one engine never race each
 * other's compare-and-set. Other processes are handled by the retries.
 */
export function withSchedulerLock<T>(store: SchedulerStateStore, poolId: string | undefined, fn: () => Promise<T>): Promise<T> {
  let m = schedulerLocks.get(store);
  if (!m) schedulerLocks.set(store, (m = new Map()));
  const key = poolId ?? 'default';
  const prev = m.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  m.set(key, tail);
  void tail.then(() => {
    if (m.get(key) === tail) m.delete(key);
  });
  return run;
}

export interface CasRetryOptions {
  /** Total attempts (default 8). */
  attempts?: number;
  /** Backoff base and cap in ms (full jitter: a random wait in [0, min(cap, base·2^i)]). */
  baseMs?: number;
  capMs?: number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  stats?: DurabilityStats;
}

export const SCHEDULER_CAS = { attempts: 8, baseMs: 4, capMs: 80 };

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Compare-and-set update of the shared scheduler state: serialised in this
 * process, retried on a concurrent change with jittered exponential backoff.
 * The compare-and-set itself is unchanged (a stale state is never written).
 * Throws `SchedulerContention` when every attempt met a concurrent change.
 */
export async function mutateSchedulerState(store: SchedulerStateStore, poolId: string | undefined, fn: (s: SchedulerState) => SchedulerState, o: CasRetryOptions = {}): Promise<SchedulerState> {
  const attempts = o.attempts ?? SCHEDULER_CAS.attempts;
  const base = o.baseMs ?? SCHEDULER_CAS.baseMs;
  const cap = o.capMs ?? SCHEDULER_CAS.capMs;
  const random = o.random ?? Math.random;
  const sleep = o.sleep ?? realSleep;
  return withSchedulerLock(store, poolId, async () => {
    for (let i = 0; i < attempts; i++) {
      const cur = (await store.load(poolId)) ?? emptySchedulerState();
      try {
        return await store.save(fn(cur), poolId);
      } catch (e) {
        if (!(e instanceof SchedulerError && e.code === 'conflict') || e instanceof SchedulerContention) throw e;
        if (o.stats) o.stats.schedulerCasRetries += 1;
        if (i + 1 < attempts) await sleep(Math.floor(random() * Math.min(cap, base * 2 ** i)));
      }
    }
    throw new SchedulerContention(attempts);
  });
}

/* ------------------------------------------------------------------ */
/* Project step leases (D1)                                            */
/* ------------------------------------------------------------------ */

/** Short: a stopped worker's project is stepped again by the next worker within this time. */
export const STEP_LEASE_TTL_MS = 20_000;

export const stepLeaseKey = (projectId: string) => `step:${projectId}`;

/**
 * Per-project step leases of one engine instance. `run` holds the lease for
 * one step; `assertHeld` re-validates (and extends) it right before a side
 * effect. A lease that lapsed while nobody else took it is taken again; one
 * taken by another worker is lost, and the step stops before sending.
 */
export class StepLeases {
  private readonly held = new Map<string, ConversationLease>();

  constructor(
    private readonly store: LeaseStore,
    private readonly holder: string,
    private readonly now: () => number,
    private readonly stats: DurabilityStats,
    private readonly ttlMs = STEP_LEASE_TTL_MS,
  ) {}

  private acquire(projectId: string) {
    const key = stepLeaseKey(projectId);
    return this.store.acquire({ conversationKey: key, projectId: key, agentId: 'loop-step', holder: this.holder, now: this.now(), ttlMs: this.ttlMs });
  }

  /** Runs `fn` holding the project's step lease, or `refused` when another worker holds it. */
  async run<T>(projectId: string, fn: () => Promise<T>, refused: () => Promise<T> | T): Promise<T> {
    if (this.held.has(projectId)) return fn(); // already stepping this project (nested call in the same step)
    const r = await this.acquire(projectId);
    if (!r.ok) {
      this.stats.stepLeaseRefusals += 1;
      return refused();
    }
    this.held.set(projectId, r.lease);
    try {
      return await fn();
    } finally {
      const l = this.held.get(projectId);
      this.held.delete(projectId);
      if (l) await this.store.release(stepLeaseKey(projectId), l.fencingToken, this.now()).catch(() => undefined);
    }
  }

  /** Why this instance must not send for the project now, or undefined. Outside a step (owner actions), undefined. */
  async lost(projectId: string): Promise<string | undefined> {
    const l = this.held.get(projectId);
    if (!l) return undefined;
    const key = stepLeaseKey(projectId);
    const r = await this.store.renew({ conversationKey: key, holder: this.holder, fencingToken: l.fencingToken, now: this.now(), ttlMs: this.ttlMs });
    if (r.ok) {
      this.held.set(projectId, r.lease);
      return undefined;
    }
    if (r.reason === 'expired') {
      // Lapsed during a long step, and nobody took it: ours again, with a new token.
      const again = await this.acquire(projectId);
      if (again.ok) {
        this.held.set(projectId, again.lease);
        return undefined;
      }
    }
    this.held.delete(projectId);
    this.stats.stepLeaseLost += 1;
    return 'Another worker took over this project while the message was being prepared, so this worker did not send it.';
  }

  /** Throws `StepLeaseLost` when the step lease was lost. */
  async assertHeld(projectId: string): Promise<void> {
    const lost = await this.lost(projectId);
    if (lost) throw new StepLeaseLost(lost);
  }
}

/** Replaces `p`'s fields with the stored project's, keeping the object (callers hold it). */
export function refreshInPlace(p: LoopProject, fresh: LoopProject): LoopProject {
  for (const k of Object.keys(p) as (keyof LoopProject)[]) if (!(k in fresh)) delete p[k];
  return Object.assign(p, fresh);
}

/* ------------------------------------------------------------------ */
/* Conversation leases (D1, D2)                                        */
/* ------------------------------------------------------------------ */

/**
 * Renews the conversation lease recorded on the project's assignment, or,
 * when an earlier worker generation holds it under that same current token,
 * takes it over with a higher token (fencing that generation). Refused for a
 * superseded, released or expired token.
 */
export async function claimRecordedLease(leases: LeaseStore, req: { conversationKey: string; fencingToken: number; holder: string; now: number; ttlMs: number }, stats?: DurabilityStats): Promise<LeaseCheck> {
  const r = await leases.renew(req);
  if (r.ok || r.reason !== 'superseded') return r;
  const t = await leases.takeover(req);
  if (t.ok && stats) stats.leasesTakenOver += 1;
  return t;
}

/**
 * Frees a conversation still bound to a project that no longer owns it, so
 * `projectId` can lease it (#36). The lease store binds a conversation to the
 * first project that leases it, even after release; without this, a
 * conversation moved to another project could never be sent to again.
 *
 * The registry decides who owns it (one unarchived project per conversation):
 * freed only when `projectId` is unarchived and uses the conversation, and the
 * bound project is archived, deleted or no longer uses it. Never while a lease
 * is live (`unbind` refuses). The fencing tokens keep counting, so an earlier
 * holder stays fenced. Returns whether the conversation was freed.
 */
export async function freeStaleBinding(leases: LeaseStore, registry: Pick<RegistryStore, 'get'>, req: { conversationKey: string; projectId: string; boundTo: string; now: number }): Promise<boolean> {
  if (!req.boundTo || req.boundTo === req.projectId) return false;
  const owns = async (id: string) => {
    const rp = await registry.get(id);
    return !!rp && !rp.archived && projectConversationUrls(rp).some((u) => conversationKeyOf(u) === req.conversationKey);
  };
  if (!(await owns(req.projectId)) || (await owns(req.boundTo))) return false;
  return leases.unbind(req.conversationKey, req.boundTo, req.now);
}

/** A lease store whose `acquire` first frees a binding its project no longer owns (`freeStaleBinding`). */
export function acquiringOwned(leases: LeaseStore, registry: Pick<RegistryStore, 'get'>): Pick<LeaseStore, 'acquire'> {
  return {
    acquire: async (req) => {
      const r = await leases.acquire(req);
      if (r.ok || r.reason !== 'cross_project') return r;
      return (await freeStaleBinding(leases, registry, { conversationKey: req.conversationKey, projectId: req.projectId, boundTo: r.projectId, now: req.now })) ? leases.acquire(req) : r;
    },
  };
}

/**
 * Acquires a conversation lease for a message that is about to be written
 * ahead (the caller checked it shows no sign of having been sent, and holds
 * the project's step lease). A live lease of this project held by an engine
 * worker generation is taken over with a higher token instead of waiting for
 * it to expire: that worker no longer steps the project, and its token is
 * fenced. Any other holder is refused as before. With `registry`, a binding
 * its project no longer owns is freed first (`freeStaleBinding`).
 */
export async function acquireOrTakeOver(leases: LeaseStore, req: AcquireRequest, isEngine: (holder: string) => boolean, stats?: DurabilityStats, registry?: Pick<RegistryStore, 'get'>): Promise<AcquireResult> {
  const r = await (registry ? acquiringOwned(leases, registry) : leases).acquire(req);
  if (r.ok || r.reason !== 'held' || !isEngine(r.heldBy)) return r;
  const cur = await leases.current(req.conversationKey, req.now);
  if (!cur || cur.projectId !== req.projectId) return r;
  const t = await leases.takeover({ conversationKey: req.conversationKey, fencingToken: cur.fencingToken, holder: req.holder, now: req.now, ttlMs: req.ttlMs });
  if (!t.ok) return r;
  if (stats) stats.leasesTakenOver += 1;
  return { ok: true, lease: t.lease };
}

/** No sign the message may have gone out: never sent, never acknowledged, nothing unclear (./dispatch.ts). */
export const noSendEvidence = (turn: ChatTurn | undefined): boolean => !turn || (turn.state === 'pending' && !turn.submittedAt && !turn.ack && mayTypeWithoutConfirmation(turn));

export interface WaitingDispatch {
  workItemId: string;
  conversationKey: string;
  /** The assignment's latest turn. */
  turn: ChatTurn | undefined;
}

/**
 * Leases and scheduler slots left by a worker that stopped between taking
 * the leases and recording the dispatch (D2). Considered only for the
 * project's own assignments that are not recorded as dispatched:
 *  - a live lease on the assignment's conversation, for this project, held
 *    by an engine worker generation, whose token no assignment records →
 *    released;
 *  - a scheduler slot (`running`) for such an assignment → requeued.
 * Nothing is reclaimed when the message shows any sign that it may have been
 * sent. Must be called holding the project's step lease: no other live
 * worker is then between acquire and record for this project, and a stalled
 * one is fenced by the token. Pure.
 */
export function orphanedDispatch(x: {
  projectId: string;
  waiting: readonly WaitingDispatch[];
  live: readonly ConversationLease[];
  running: ReadonlySet<string>;
  /** `conversationKey#token` of every lease recorded on an assignment. */
  recorded: ReadonlySet<string>;
  isEngine: (holder: string) => boolean;
}): { release: ConversationLease[]; requeue: string[] } {
  const release: ConversationLease[] = [];
  const requeue: string[] = [];
  for (const w of x.waiting) {
    if (!noSendEvidence(w.turn)) continue;
    const lease = x.live.find((l) => l.conversationKey === w.conversationKey);
    if (lease) {
      const orphan = lease.projectId === x.projectId && x.isEngine(lease.holder) && !x.recorded.has(`${lease.conversationKey}#${lease.fencingToken}`);
      if (!orphan) continue;
      if (!release.some((l) => l.conversationKey === lease.conversationKey)) release.push(lease);
    }
    if (x.running.has(w.workItemId)) requeue.push(w.workItemId);
  }
  return { release, requeue };
}

/**
 * `orphanedDispatch` for one project step: finds the suspects (undispatched
 * assignments holding a scheduler slot, or whose conversation has an engine
 * lease of this project) and reads only their latest turns.
 */
export async function findOrphanedDispatch(x: {
  projectId: string;
  /** The round's assignments (their recorded leases). */
  mine: readonly LoopAssignment[];
  /** Pool assignments not recorded as dispatched. */
  waiting: readonly LoopAssignment[];
  state: SchedulerState;
  live: readonly ConversationLease[];
  isEngine: (holder: string) => boolean;
  getTurn: (id: string) => Promise<ChatTurn | undefined>;
  stats?: DurabilityStats;
}): Promise<{ release: ConversationLease[]; requeue: string[] }> {
  const ids = new Set(x.waiting.map((a) => a.v2!.workItemId));
  const running = new Set(x.state.running.filter((r) => ids.has(r.item.id)).map((r) => r.item.id));
  const recorded = new Set(x.mine.filter((a) => a.v2?.lease).map((a) => `${a.v2!.conversationKey}#${a.v2!.lease!.fencingToken}`));
  const suspect = x.waiting.filter((a) => running.has(a.v2!.workItemId) || x.live.some((l) => l.conversationKey === a.v2!.conversationKey && l.projectId === x.projectId && x.isEngine(l.holder)));
  if (!suspect.length) return { release: [], requeue: [] };
  const waiting = await Promise.all(suspect.map(async (a) => ({ workItemId: a.v2!.workItemId, conversationKey: a.v2!.conversationKey, turn: await x.getTurn(a.turnIds.at(-1)!) })));
  const r = orphanedDispatch({ projectId: x.projectId, waiting, live: x.live, running, recorded, isEngine: x.isEngine });
  if (x.stats) x.stats.leasesReclaimed += r.release.length;
  return r;
}
