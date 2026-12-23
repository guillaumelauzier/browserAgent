/**
 * Item-run recovery adapter (issue #345). A caller that works through items
 * (crawl, sheet rows, issues, submissions) opens its plan here and supplies
 * the ports that do the work; this class keeps the durable record, decides
 * what may run, and settles interrupted writes. It opens no tab, reads no page
 * and approves nothing: the write port runs the existing policy and approval
 * path on every attempt, a repeated one included.
 *
 * A write reaches the world only through `ctx.submit(effect)`. What the write
 * port does before that has no external effect and can be repeated. `submit`
 * checks account and target, stores the intent, and only then calls `effect`.
 */
import { decideAcquire, decideRelease, decideTakeover } from '../research/orchestration/leases';
import { AgentError } from '../shared/types/results';
import { itemKey, type RecoveryRepository } from './repository';
import {
  backoffMs, blockedItems, DEFAULT_RETRY, errorOf, handoffOf, HandoffRequired, isRetryable, planDigest, planProblem, provesNotLanded, receiptProblem,
  retryAfterOf, RunLeaseLost, sameWork, SETTLED, unresolvedItems, WriteRejected, type RetryLimits,
} from './rules';
import type {
  HoldReason, ItemAttempt, ItemRecord, ItemState, OwnedResource, PauseReason, ReconcileAnswer, RecoveryItem, RecoveryPlan, RecoveryReport, RunRecord, WriteIntent, WriteReceipt,
} from './types';

export const RUN_SCHEMA_VERSION = 1;
const MAX_RESULT_CHARS = 100_000;

export interface ItemContext {
  /** Aborted on pause, cancel or a lost lease. Work started here must stop. */
  signal: AbortSignal;
  attempt: number;
  /** Stored result of a confirmed read this item comes after. */
  result(itemId: string): unknown;
  /** Records something the run opened itself (a tab), so the run closes it at the end. Never call it for a user's tab. */
  own(type: string, id: string): Promise<void>;
}

export interface WriteContext extends ItemContext {
  /**
   * Performs the side effect, at most once per attempt. `effect` gets the
   * item's stable key and must do nothing but the submission, with its own
   * timeout. Its signal is aborted only when the lease is lost: a pause or a
   * cancel lets a submission that has started finish.
   */
  submit(effect: (key: string, signal: AbortSignal) => Promise<WriteReceipt>): Promise<WriteReceipt>;
}

export interface RecoveryPorts<P> {
  /** Identity of the signed-in account, or undefined when nobody is signed in. */
  account(): Promise<string | undefined>;
  /** Current fingerprint of the target. Required when a planned write has a `targetVersion`. */
  targetVersion?(item: RecoveryItem<P>, signal: AbortSignal): Promise<string | undefined>;
  read(item: RecoveryItem<P>, ctx: ItemContext): Promise<unknown>;
  write(item: RecoveryItem<P>, ctx: WriteContext): Promise<void>;
  /** Looks, read-only, for the write at the intent's destination. `item` is absent when the plan no longer has this content. */
  reconcile(intent: WriteIntent, item: RecoveryItem<P> | undefined, signal: AbortSignal): Promise<ReconcileAnswer>;
  release(resource: OwnedResource): Promise<void>;
}

export interface ItemRunDeps<P> {
  repo: RecoveryRepository;
  ports: RecoveryPorts<P>;
  /** Unique per worker instance: a restarted worker is a different holder. */
  holder: string;
  /** Same value for as long as tab ids stay valid (one browser session). */
  browserSession: string;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Calls `tick` every `ms` until the returned function is called. */
  every?: (tick: () => void, ms: number) => () => void;
  retry?: Partial<RetryLimits>;
  leaseMs?: number;
  /** "Not landed" is believed only this long after the intent: a request that timed out here may still arrive. */
  settleMs?: number;
  /** `drive` returns instead of waiting longer than this: the browser stops an idle worker after 30 seconds. */
  maxInlineWaitMs?: number;
}

export type OpenResult<P> =
  | { ok: true; run: ItemRun<P>; restarted: boolean }
  | { ok: false; reason: 'held'; expiresAt: number }
  | { ok: false; reason: 'cross_project' | 'other_account' | 'newer_version' | 'invalid'; error: string };

/** done: it happened, never send it. send: do it (again), after the usual checks. skip: leave it out. */
export type ItemDecision = 'done' | 'send' | 'skip';

class Aborted extends Error {}
class AccountChanged extends Error {}
class Interrupted extends Error {
  override readonly name = 'INTERRUPTED';
}
class ContentChanged extends Error {
  constructor(readonly observed: string | undefined) {
    super('The target changed since the plan was made. Nothing was sent.');
  }
}

/** Rejects as soon as the signal fires, even when the work ignores it. */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Aborted('Interrupted.'));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
const defaultEvery = (tick: () => void, ms: number) => {
  const t = setInterval(tick, ms);
  return () => clearInterval(t);
};

interface Draft {
  run: RunRecord;
  item(id: string): ItemRecord;
}

type Settings<P> = Required<Omit<ItemRunDeps<P>, 'retry'>> & { retry: RetryLimits };

export class ItemRun<P = unknown> {
  private readonly planned: Map<string, RecoveryItem<P>>;
  /** Aborted by pause, cancel, close and lease loss. */
  private stop = new AbortController();
  /** Aborted by lease loss only. */
  private readonly owned = new AbortController();
  private readonly active = new Map<string, Promise<void>>();
  private commits: Promise<unknown> = Promise.resolve();
  private writes: Promise<unknown> = Promise.resolve();
  private driving: Promise<RecoveryReport> | undefined;
  /** A failed commit: the stored state is ahead or unknown, so this instance does nothing more. */
  private fatal: unknown;
  private completedNow = 0;
  private skippedAlreadyDone = 0;

  private constructor(
    private readonly d: Settings<P>,
    private readonly plan: RecoveryPlan<P>,
    private readonly token: number,
    private run: RunRecord,
    private readonly records: Map<string, ItemRecord>,
  ) {
    this.planned = new Map(plan.items.map((i) => [i.id, i]));
  }

  /**
   * Opens a run: a new one is ready to drive; an existing one has its
   * interrupted writes reconciled and is paused until `resume`.
   * `previousWorkerGone`: the caller knows the last worker stopped (its own
   * service worker just started), so its lease is taken over at once and
   * fenced off. Otherwise a live lease refuses the open until it expires.
   */
  static async open<P>(deps: ItemRunDeps<P>, plan: RecoveryPlan<P>, opts: { previousWorkerGone?: boolean } = {}): Promise<OpenResult<P>> {
    const d: Settings<P> = {
      now: Date.now, random: Math.random, sleep: defaultSleep, every: defaultEvery, leaseMs: 60_000, settleMs: 15_000, maxInlineWaitMs: 20_000,
      ...deps, retry: { ...DEFAULT_RETRY, ...deps.retry },
    };
    const started = d.now();
    const problem = planProblem(plan) ?? (!d.ports.targetVersion && plan.items.some((i) => i.kind === 'write' && i.targetVersion !== undefined) ? 'Planned writes have a target version, but it cannot be read.' : undefined);
    if (problem) return { ok: false, reason: 'invalid', error: problem };

    const { runId, projectId } = plan;
    const lease = await d.repo.lease(runId, (rec) => {
      const now = d.now();
      const live = rec?.lease && rec.lease.expiresAt > now ? rec.lease : undefined;
      if (live && opts.previousWorkerGone && live.projectId === projectId) {
        const t = decideTakeover(rec, { conversationKey: runId, fencingToken: live.fencingToken, holder: d.holder, now, ttlMs: d.leaseMs });
        if (t.result.ok) return { ...(t.next && { next: t.next }), result: { ok: true as const, lease: t.result.lease } };
      }
      return decideAcquire(rec, { conversationKey: runId, projectId, agentId: 'item-run', holder: d.holder, now, ttlMs: d.leaseMs });
    });
    if (!lease.ok) {
      if (lease.reason === 'held') return { ok: false, reason: 'held', expiresAt: lease.expiresAt };
      return { ok: false, reason: lease.reason, error: lease.reason === 'invalid' ? lease.error : 'This run belongs to another project.' };
    }
    const token = lease.lease.fencingToken;
    const refuse = async (reason: 'other_account' | 'newer_version', error: string): Promise<OpenResult<P>> => {
      await d.repo.lease(runId, (rec) => decideRelease(rec, token, d.now()));
      return { ok: false, reason, error };
    };

    const stored = await d.repo.load(runId);
    if (stored && stored.run.schemaVersion > RUN_SCHEMA_VERSION) return refuse('newer_version', 'This run was written by a newer version.');
    if (stored && stored.run.account !== plan.account) return refuse('other_account', 'This run was made for another account. Start a new run for this one.');
    const fresh: RunRecord = {
      id: runId, schemaVersion: RUN_SCHEMA_VERSION, projectId, account: plan.account, planRevision: plan.revision, planDigest: planDigest(plan),
      status: 'running', resources: [], createdAt: started, updatedAt: started,
    };
    const run = new ItemRun(d, plan, token, stored?.run ?? fresh, new Map((stored?.items ?? []).map((i) => [i.itemId, i])));
    if (stored) await run.restart(started);
    else {
      await run.commit((t) => {
        plan.items.forEach((i, index) => run.newRecord(t, i, index));
      });
    }
    return { ok: true, run, restarted: !!stored };
  }

  /* ---------------- What the caller sees ---------------- */

  get status(): RunRecord['status'] {
    return this.run.status;
  }

  /** Items `execute` may take now, in plan order. Reads among them are independent; writes run one at a time whatever the caller does. */
  ready(): RecoveryItem<P>[] {
    if (this.run.status !== 'running' || this.halted) return [];
    const now = this.d.now();
    if ((this.run.notBefore ?? 0) > now) return [];
    return this.open().filter((r) => (r.notBefore ?? 0) <= now).map((r) => this.planned.get(r.itemId) ?? this.ghost(r));
  }

  report(): RecoveryReport {
    const counts: Record<ItemState, number> = { pending: 0, submitting: 0, uncertain: 0, held: 0, confirmed: 0, failed: 0, skipped: 0 };
    for (const r of this.records.values()) counts[r.state]++;
    const nextAttemptAt = this.run.status === 'running' ? this.nextAt() : undefined;
    const { pauseReason, message, handoff, restart } = this.run;
    return structuredClone({
      runId: this.run.id, projectId: this.run.projectId, planRevision: this.run.planRevision, status: this.run.status,
      ...(pauseReason && { pauseReason }), ...(message && { message }), ...(handoff && { handoff }), ...(restart && { restart }),
      ...(nextAttemptAt !== undefined && nextAttemptAt > this.d.now() && { nextAttemptAt }),
      counts, total: this.records.size, completedNow: this.completedNow, skippedAlreadyDone: this.skippedAlreadyDone,
      unresolved: unresolvedItems(this.plan.items, this.records),
      unreleased: ['completed', 'cancelled'].includes(this.run.status) ? this.run.resources : [],
    });
  }

  item(itemId: string): ItemRecord | undefined {
    return structuredClone(this.records.get(itemId));
  }

  /* ---------------- Running ---------------- */

  /** Works through the ready items one at a time until nothing more can be done now. */
  drive(): Promise<RecoveryReport> {
    this.driving ??= this.driveLoop().finally(() => (this.driving = undefined));
    return this.driving;
  }

  private async driveLoop(): Promise<RecoveryReport> {
    const halt = this.stop.signal;
    while (this.run.status === 'running' && !halt.aborted) {
      const next = this.ready().find((i) => !this.active.has(i.id));
      if (next) {
        await this.execute(next.id);
        continue;
      }
      if (this.active.size) {
        await this.idle();
        continue;
      }
      const at = this.nextAt();
      if (at === undefined) {
        await this.finish();
        break;
      }
      const wait = at - this.d.now();
      if (wait > this.d.maxInlineWaitMs) break;
      if (wait > 0) await this.beating(() => this.d.sleep(wait, halt));
    }
    if (this.fatal) throw this.fatal;
    return this.report();
  }

  /**
   * One attempt at one ready item: the work itself, or the reconciliation of
   * an uncertain write. Settles the item's record and does not throw for the
   * item's own failures. Reads may run at the same time; writes queue.
   */
  execute(itemId: string): Promise<void> {
    if (this.active.has(itemId)) return Promise.reject(new AgentError('INVALID_STATE', `Item ${itemId} is already being worked on.`, false));
    if (!this.ready().some((i) => i.id === itemId)) return Promise.reject(new AgentError('INVALID_STATE', `Item ${itemId} cannot run now.`, false));
    const halt = this.stop.signal;
    const work = async () => {
      // The run may have been stopped, or told to wait, while this was queued.
      if (halt.aborted || this.run.status !== 'running' || (this.run.notBefore ?? 0) > this.d.now()) return;
      if (this.records.get(itemId)!.state === 'uncertain') return this.reconcileItem(itemId, halt);
      return this.attempt(this.planned.get(itemId)!, halt);
    };
    const read = this.records.get(itemId)!.kind === 'read';
    const turn = this.beating(() => {
      if (read) return work();
      const mine = this.writes.then(work);
      this.writes = mine.catch(() => undefined);
      return mine;
    }).finally(() => this.active.delete(itemId));
    this.active.set(itemId, turn);
    return turn;
  }

  /* ---------------- Control (never awaited from inside a port: they wait for the ports to end) ---------------- */

  /** Stops waits, reads and writes that were not submitted yet, and lets a submission in progress finish. Owned tabs stay open for `resume`. */
  async pause(): Promise<void> {
    if (this.run.status !== 'running') return;
    this.stop.abort();
    await this.commit((t) => this.halt(t, 'paused', 'person'));
    await this.quiet();
  }

  /** Ends the run. What was confirmed stays; unclear writes stay listed; owned tabs are closed. */
  async cancel(): Promise<void> {
    if (this.run.status === 'completed' || this.run.status === 'cancelled') return;
    this.stop.abort();
    await this.commit((t) => this.halt(t, 'cancelled'));
    await this.quiet();
    await this.releaseOwned();
  }

  /** Continues after a pause, a restart or a handoff the person finished. */
  async resume(): Promise<void> {
    if (this.run.status !== 'paused' && this.run.status !== 'handoff') throw new AgentError('INVALID_STATE', `The run is ${this.run.status}, not paused.`, false);
    if (this.planChanged) throw new AgentError('INVALID_STATE', 'The plan changed since the run started. Approve the new plan first (adoptPlan).', false);
    await this.quiet();
    await this.commit((t) => this.continue(t));
    if (this.stop.signal.aborted) this.stop = new AbortController();
  }

  /**
   * Applies the opened plan to a run made from another revision. Call it only
   * after the new plan was approved. Confirmed work stays confirmed. A write
   * already done, or possibly done, with other content is held.
   */
  async adoptPlan(): Promise<void> {
    if (this.run.status === 'cancelled') throw new AgentError('INVALID_STATE', 'The run was cancelled.', false);
    if (!this.planChanged) return;
    await this.commit((t) => {
      t.run.planRevision = this.plan.revision;
      t.run.planDigest = planDigest(this.plan);
      this.halt(t, 'paused', 'person');
      for (const id of this.records.keys()) {
        if (this.planned.has(id)) continue;
        const r = t.item(id);
        if (r.state === 'pending' || r.state === 'failed' || r.hold?.reason === 'content_changed') this.settle(r, 'skipped', 'plan');
      }
      this.plan.items.forEach((i, index) => {
        const old = this.records.get(i.id);
        if (!old) return void this.newRecord(t, i, index);
        const r = t.item(i.id);
        const same = sameWork(r, i);
        const wasRead = r.kind === 'read';
        if (r.kind === 'write' && i.kind === 'read' && (r.intent || r.state === 'confirmed')) return this.hold(r, 'plan_changed', 'This item was a write and is now planned as a read.');
        Object.assign(r, { index, kind: i.kind, destination: i.destination, contentDigest: i.contentDigest });
        if (i.targetVersion === undefined) delete r.targetVersion;
        else r.targetVersion = i.targetVersion;
        delete r.acceptedVersion;
        const removedBefore = r.state === 'skipped' && r.settledBy === 'plan';
        if (removedBefore || r.state === 'failed' || r.hold?.reason === 'content_changed' || (!same && wasRead)) this.reopen(r);
        else if (!same && r.state === 'confirmed') this.hold(r, 'plan_changed', 'This was already done with other content or at another destination.');
        else if (!same && r.state === 'skipped') {
          // Skipped without knowing whether it was sent: a person decides about sending the new content.
          if (r.attempts.at(-1)?.outcome === 'uncertain') this.hold(r, 'plan_changed', 'An earlier version of this may already have been sent. Check the destination first.');
          else this.reopen(r);
        }
      });
    });
  }

  /**
   * A person's decision about a held, failed or not yet sent item. `attempt`
   * is the one the person was shown, so a repeated click cannot answer a
   * later question.
   */
  async resolve(itemId: string, attempt: number, decision: ItemDecision): Promise<void> {
    await this.commit((t) => {
      const cur = this.records.get(itemId);
      const answerable = cur && !this.active.has(itemId) && (cur.state === 'held' || cur.state === 'failed' || (cur.state === 'pending' && decision === 'skip'));
      if (!answerable || cur.attempt !== attempt) throw new AgentError('INVALID_STATE', 'This item is not waiting for that decision.', false);
      if (decision === 'send') {
        if (this.run.status === 'cancelled') throw new AgentError('INVALID_STATE', 'The run was cancelled; nothing more is sent.', false);
        if (!this.planned.has(itemId) || this.planChanged) throw new AgentError('INVALID_STATE', 'The item is not in the approved plan.', false);
        if (cur.hold?.reason === 'content_changed' && cur.hold.observedVersion === undefined) throw new AgentError('INVALID_STATE', 'The target no longer exists. Skip the item or change the plan.', false);
      }
      const r = t.item(itemId);
      // Skipping does not say whether it happened, so the attempt stays uncertain.
      if (decision !== 'skip') this.settleAttempt(r, decision === 'done' ? 'done' : 'not_performed', 'person', decision === 'done' ? 'A person confirmed it happened.' : 'A person confirmed it did not happen.');
      if (decision === 'done') this.settle(r, 'confirmed', 'person');
      else if (decision === 'skip') this.settle(r, 'skipped', 'person');
      else {
        if (r.hold?.observedVersion !== undefined) r.acceptedVersion = r.hold.observedVersion;
        this.reopen(r);
      }
      if (t.run.status === 'completed' && decision === 'send') this.halt(t, 'paused', 'person');
    });
  }

  /** Stops and gives up the lease, so another worker can open the run at once. The instance cannot be used afterwards. */
  async close(): Promise<void> {
    this.stop.abort();
    await this.quiet();
    await this.commits;
    this.fatal ??= new RunLeaseLost('closed');
    await this.d.repo.lease(this.run.id, (rec) => decideRelease(rec, this.token, this.d.now()));
  }

  /* ---------------- One attempt ---------------- */

  private async attempt(item: RecoveryItem<P>, halt: AbortSignal): Promise<void> {
    const before = this.records.get(item.id)!;
    if (before.attempt - before.uncounted >= this.d.retry.maxAttempts) {
      // Only after restarts: a page that keeps stopping the worker must not be tried for ever.
      return this.commit((t) => this.fail(t.item(item.id), new Error('It was interrupted too many times.')));
    }
    await this.commit((t) => {
      const r = t.item(item.id);
      r.attempt++;
      r.attempts.push({ attempt: r.attempt, startedAt: this.d.now(), outcome: 'running' });
      delete r.notBefore;
      delete r.error;
    });
    if (item.kind === 'read') await this.readOnce(item, halt);
    else await this.writeOnce(item, halt);
  }

  private async readOnce(item: RecoveryItem<P>, halt: AbortSignal): Promise<void> {
    try {
      await this.checkAccount(halt);
      const result = await abortable(this.d.ports.read(item, this.context(item, halt)), halt);
      await this.checkAccount(halt); // a result read after an account change belongs to someone else
      if (result !== undefined && (JSON.stringify(result) ?? '').length > MAX_RESULT_CHARS) throw new AgentError('INVALID_ACTION', 'The result is too large to store with the run; keep it elsewhere and return a reference.', false);
      const value = structuredClone(result);
      await this.commit((t) => {
        const r = t.item(item.id);
        this.settle(r, 'confirmed', 'run');
        this.endAttempt(r, 'done');
        if (value !== undefined) r.result = value;
      });
      this.completedNow++;
    } catch (e) {
      if (this.fatal) throw this.fatal;
      await this.notDone(item.id, e, halt);
    }
  }

  private async writeOnce(item: RecoveryItem<P>, halt: AbortSignal): Promise<void> {
    let submission: Promise<unknown> | undefined;
    let closed = false;
    let refusal: unknown;
    let settled = false;
    const submit: WriteContext['submit'] = (effect) => {
      if (submission || closed) return Promise.reject(new AgentError('INVALID_STATE', 'Only one submission per attempt, while the attempt is running.', false));
      const p = this.submitOnce(item, halt, effect, () => (settled = true));
      submission = p.catch((e: unknown) => (refusal = e));
      return p;
    };
    try {
      await abortable(this.d.ports.write(item, { ...this.context(item, halt), submit }), halt);
    } catch (e) {
      refusal ??= e;
    }
    closed = true;
    await submission; // a submission that started is never left behind
    if (this.fatal) throw this.fatal;
    if (!settled) await this.notDone(item.id, refusal ?? new AgentError('INVALID_STATE', 'The write ended without submitting anything.', false), halt);
  }

  private async submitOnce(item: RecoveryItem<P>, halt: AbortSignal, effect: Parameters<WriteContext['submit']>[0], settled: () => void): Promise<WriteReceipt> {
    const { id } = item;
    await this.checkAccount(halt);
    const expected = this.records.get(id)!.acceptedVersion ?? item.targetVersion;
    if (expected !== undefined) {
      const seen = await abortable(this.d.ports.targetVersion!(item, halt), halt);
      if (seen !== expected) throw new ContentChanged(seen);
    }
    const rec = this.records.get(id)!;
    const intent: WriteIntent = {
      itemId: id, key: rec.key, attempt: rec.attempt, planRevision: this.run.planRevision, destination: item.destination, account: this.run.account,
      contentDigest: item.contentDigest, ...(expected !== undefined && { targetVersion: expected }), fencingToken: this.token, at: this.d.now(),
    };
    if (halt.aborted) throw new Aborted('Interrupted.');
    // This commit also proves and renews the lease.
    await this.commit((t) => Object.assign(t.item(id), { state: 'submitting', intent }));
    if (halt.aborted) {
      // Stopped while the intent was being stored: nothing was sent, and this worker knows it.
      await this.commit((t) => (t.item(id).state = 'pending'));
      throw new Aborted('Interrupted.');
    }
    let receipt: WriteReceipt;
    try {
      receipt = await effect(intent.key, this.owned.signal);
    } catch (e) {
      if (e instanceof WriteRejected) {
        await this.commit((t) => (t.item(id).state = 'pending'));
        throw e; // certainly not done: retried or failed like any other step without effect
      }
      const handoff = handoffOf(e);
      await this.commit((t) => {
        const r = t.item(id);
        Object.assign(r, { state: 'uncertain', error: errorOf(e) });
        this.endAttempt(r, 'uncertain', e);
        if (handoff) this.handOver(t, handoff, id);
      });
      settled();
      throw e;
    }
    const problem = receiptProblem(intent, receipt);
    await this.commit((t) => {
      const r = t.item(id);
      this.endAttempt(r, problem ? 'uncertain' : 'done');
      if (receipt?.id) r.attempts.at(-1)!.receipt = { ...receipt };
      if (problem) this.hold(r, 'receipt_mismatch', `${problem} Check where it went before sending it again.`);
      else {
        this.settle(r, 'confirmed', 'run');
        r.receipt = { ...receipt };
      }
    });
    settled();
    if (!problem) this.completedNow++;
    return receipt;
  }

  /** The item was not done, for certain. Retries, waits for a person, holds or fails. */
  private async notDone(id: string, e: unknown, halt: AbortSignal): Promise<void> {
    await this.commit((t) => {
      const r = t.item(id);
      const handoff = handoffOf(e);
      const interrupted = halt.aborted || e instanceof Aborted;
      this.endAttempt(r, r.kind === 'write' || interrupted || handoff || e instanceof AccountChanged ? 'not_performed' : 'failed', interrupted ? undefined : e);
      if (interrupted) r.uncounted++;
      else if (e instanceof AccountChanged) {
        r.uncounted++;
        this.haltIfRunning(t, 'account_changed', e.message);
      } else if (handoff) {
        r.uncounted++;
        this.handOver(t, handoff, id);
      } else if (e instanceof ContentChanged) {
        this.hold(r, 'content_changed', e.message);
        if (e.observed !== undefined) r.hold!.observedVersion = e.observed;
      } else {
        r.error = errorOf(e);
        const tries = r.attempt - r.uncounted;
        if (isRetryable(e) && tries < this.d.retry.maxAttempts) this.waitBefore(t, r, tries, retryAfterOf(e));
        else this.fail(r, e);
      }
    });
  }

  /* ---------------- Reconciliation ---------------- */

  private async reconcileItem(id: string, halt: AbortSignal): Promise<void> {
    const rec = this.records.get(id)!;
    const intent = rec.intent!;
    const planned = this.planned.get(id);
    let answer: ReconcileAnswer;
    try {
      // Another account may simply not see the write, so it is not asked.
      await this.checkAccount(halt);
      const same = planned && planned.destination === intent.destination && planned.contentDigest === intent.contentDigest;
      answer = await abortable(this.d.ports.reconcile(structuredClone(intent), same ? planned : undefined, halt), halt);
      await this.checkAccount(halt);
    } catch (e) {
      if (this.fatal) throw this.fatal;
      if (halt.aborted) return;
      return this.commit((t) => {
        const r = t.item(id);
        const handoff = handoffOf(e);
        if (e instanceof AccountChanged) this.haltIfRunning(t, 'account_changed', e.message);
        else if (handoff) this.handOver(t, handoff, id);
        else {
          r.reconcileFailures++;
          if (r.reconcileFailures >= this.d.retry.maxAttempts) this.hold(r, 'outcome_unknown', `The destination could not be checked: ${errorOf(e).message}`);
          else this.waitBefore(t, r, r.reconcileFailures, retryAfterOf(e));
        }
      });
    }
    await this.commit((t) => {
      const r = t.item(id);
      delete r.notBefore;
      if (answer.landed === 'yes') {
        const problem = receiptProblem(intent, answer.receipt);
        if (problem) return this.hold(r, 'receipt_mismatch', `${problem} It is not proof that this item was done.`);
        r.receipt = { ...answer.receipt };
        this.settleAttempt(r, 'done', 'reconciliation', 'Found at the destination.');
        r.attempts.at(-1)!.receipt = { ...answer.receipt };
        // The plan may have changed since: what landed is the old content.
        if (r.contentDigest !== intent.contentDigest || r.destination !== intent.destination) return this.hold(r, 'plan_changed', 'This was already done with other content or at another destination.');
        this.settle(r, 'confirmed', 'reconciliation');
      } else if (provesNotLanded(intent, answer)) {
        const settledAt = intent.at + this.d.settleMs;
        if (this.d.now() < settledAt) {
          r.notBefore = settledAt;
          return;
        }
        this.settleAttempt(r, 'not_performed', 'reconciliation', answer.landed === 'no' ? answer.proof : '');
        if (r.attempt - r.uncounted >= this.d.retry.maxAttempts) this.fail(r, new Error('It was not done after several attempts.'));
        else if (!planned && !this.planChanged) this.settle(r, 'skipped', 'plan');
        else {
          r.state = 'pending';
          delete r.error;
        }
      } else this.hold(r, 'outcome_unknown', answer.landed === 'unknown' ? answer.reason : 'The check does not prove that nothing was sent to this destination.');
    });
    if (this.records.get(id)!.state === 'confirmed') this.completedNow++;
  }

  private async restart(started: number): Promise<void> {
    this.skippedAlreadyDone = [...this.records.values()].filter((r) => SETTLED.has(r.state)).length;
    const cut = [...this.records.values()].filter((r) => r.state === 'submitting' || r.state === 'uncertain').map((r) => r.itemId);
    await this.commit((t) => {
      // Stopped before anything was submitted.
      for (const old of this.records.values()) {
        if (old.state === 'pending' && old.attempts.at(-1)?.outcome === 'running') this.endAttempt(t.item(old.itemId), old.kind === 'write' ? 'not_performed' : 'failed', new Interrupted('The worker stopped.'));
      }
      for (const id of cut) {
        const r = t.item(id);
        r.error ??= { code: 'INTERRUPTED', message: 'The worker stopped while this was being sent; it may or may not have happened.' };
        r.state = 'uncertain';
        this.endAttempt(r, 'uncertain');
      }
      if (this.planChanged && this.run.status !== 'cancelled') this.halt(t, 'paused', 'plan_changed', 'The plan changed since the run started.');
      else if (this.run.status === 'running') this.halt(t, 'paused', 'restart', 'The worker restarted. Resume to continue.');
    });
    for (const id of cut) {
      const at = this.records.get(id)!.notBefore ?? 0;
      if (at <= this.d.now()) await this.beating(() => this.reconcileItem(id, this.stop.signal));
    }
    if (this.run.status === 'cancelled' || this.run.status === 'completed') await this.releaseOwned();
    await this.commit((t) => {
      const at = this.d.now();
      t.run.restart = { count: (this.run.restart?.count ?? 0) + 1, at, durationMs: at - started, alreadySettled: this.skippedAlreadyDone, interrupted: cut.length };
    });
  }

  /* ---------------- Records ---------------- */

  /** Changes are computed on copies, stored under the lease, and only then become this instance's state. */
  private commit(change: (t: Draft) => void): Promise<void> {
    const next = this.commits.then(async () => {
      if (this.fatal) throw this.fatal;
      const now = this.d.now();
      const run = structuredClone(this.run);
      const touched = new Map<string, ItemRecord>();
      change({
        run,
        item: (id) => {
          if (!touched.has(id)) touched.set(id, structuredClone(this.records.get(id) ?? ({ itemId: id, runId: run.id, key: itemKey(run.id, id) } as ItemRecord)));
          return touched.get(id)!;
        },
      });
      run.updatedAt = now;
      for (const r of touched.values()) r.updatedAt = now;
      try {
        await this.d.repo.commit({ runId: run.id, holder: this.d.holder, fencingToken: this.token, now, ttlMs: this.d.leaseMs, run, items: [...touched.values()] });
      } catch (e) {
        this.fatal = e;
        this.owned.abort();
        this.stop.abort();
        throw e;
      }
      this.run = run;
      for (const [id, r] of touched) this.records.set(id, r);
    });
    this.commits = next.catch(() => undefined);
    return next;
  }

  private newRecord(t: Draft, i: RecoveryItem<P>, index: number): void {
    Object.assign(t.item(i.id), {
      index, kind: i.kind, destination: i.destination, contentDigest: i.contentDigest, ...(i.targetVersion !== undefined && { targetVersion: i.targetVersion }),
      state: 'pending', attempt: 0, attempts: [], uncounted: 0, reconcileFailures: 0,
    });
  }

  private settle(r: ItemRecord, state: 'confirmed' | 'failed' | 'skipped', by: NonNullable<ItemRecord['settledBy']>): void {
    r.state = state;
    r.settledBy = by;
    delete r.notBefore;
    delete r.hold;
    if (state === 'confirmed') delete r.error;
  }

  /** Ends the running attempt. One that already ended is left as it is. */
  private endAttempt(r: ItemRecord, outcome: ItemAttempt['outcome'], e?: unknown): void {
    const a = r.attempts.at(-1);
    if (a?.outcome !== 'running') return;
    Object.assign(a, { outcome, endedAt: this.d.now(), ...(e !== undefined && { errorCode: errorOf(e).code }) });
  }

  /** An uncertain attempt changes only on something observed after it. */
  private settleAttempt(r: ItemRecord, outcome: 'done' | 'not_performed', by: 'reconciliation' | 'person', note: string): void {
    const a = r.attempts.at(-1);
    if (a?.outcome !== 'uncertain') return;
    Object.assign(a, { outcome, settled: { at: this.d.now(), by, note: note.slice(0, 500) } });
  }

  private fail(r: ItemRecord, e: unknown): void {
    this.settle(r, 'failed', 'run');
    r.error = errorOf(e);
  }

  private hold(r: ItemRecord, reason: HoldReason, message: string): void {
    r.state = 'held';
    r.hold = { reason, message: message.slice(0, 500) };
    delete r.notBefore;
    delete r.settledBy;
  }

  /** Back to the start, with a full set of attempts. */
  private reopen(r: ItemRecord): void {
    r.state = 'pending';
    r.uncounted = r.attempt;
    r.reconcileFailures = 0;
    for (const k of ['notBefore', 'hold', 'error', 'settledBy', 'receipt', 'result', 'intent'] as const) delete r[k];
  }

  private waitBefore(t: Draft, r: ItemRecord, failures: number, retryAfterMs: number | undefined): void {
    r.notBefore = this.d.now() + backoffMs(failures, this.d.retry, this.d.random, retryAfterMs);
    if (retryAfterMs !== undefined) t.run.notBefore = Math.max(t.run.notBefore ?? 0, this.d.now() + retryAfterMs);
  }

  private halt(t: Draft, status: 'paused' | 'cancelled' | 'handoff', reason?: PauseReason, message?: string): void {
    this.clearHalt(t);
    t.run.status = status;
    if (reason) t.run.pauseReason = reason;
    if (message) t.run.message = message;
  }

  private haltIfRunning(t: Draft, reason: PauseReason, message: string): void {
    if (t.run.status === 'running') this.halt(t, 'paused', reason, message);
  }

  private handOver(t: Draft, h: { kind: NonNullable<RunRecord['handoff']>['kind']; message: string }, itemId: string): void {
    if (t.run.status !== 'running') return;
    this.halt(t, 'handoff');
    t.run.handoff = { kind: h.kind, itemId, message: h.message.slice(0, 500), at: this.d.now() };
  }

  private clearHalt(t: Draft): void {
    delete t.run.pauseReason;
    delete t.run.message;
    delete t.run.handoff;
  }

  private continue(t: Draft): void {
    this.clearHalt(t);
    t.run.status = 'running';
  }

  /** Nothing is ready or waiting: the run is complete, or a person has to decide. */
  private async finish(): Promise<void> {
    if (![...this.records.values()].every((r) => SETTLED.has(r.state))) return this.commit((t) => this.haltIfRunning(t, 'needs_person', 'Some items need a decision.'));
    await this.commit((t) => {
      if (t.run.status === 'running') t.run.status = 'completed';
    });
    if (this.run.status === 'completed') await this.releaseOwned();
  }

  /* ---------------- Small parts ---------------- */

  private get planChanged(): boolean {
    return this.run.planDigest !== planDigest(this.plan);
  }

  private get halted(): boolean {
    return this.fatal !== undefined || this.stop.signal.aborted;
  }

  /** Records that can still move without a person: pending with everything before them confirmed, or uncertain. */
  private open(): ItemRecord[] {
    const blocked = blockedItems(this.plan.items, this.records);
    return [...this.records.values()]
      .filter((r) => r.state === 'uncertain' || (r.state === 'pending' && this.planned.has(r.itemId) && !blocked.has(r.itemId) && (this.planned.get(r.itemId)?.after ?? []).every((d) => this.records.get(d)?.state === 'confirmed')))
      .sort((a, b) => a.index - b.index);
  }

  private nextAt(): number | undefined {
    const times = this.open().map((r) => r.notBefore ?? 0);
    return times.length ? Math.max(Math.min(...times), this.run.notBefore ?? 0) : undefined;
  }

  /** An uncertain write the plan no longer has. It is only ever reconciled. */
  private ghost(r: ItemRecord): RecoveryItem<P> {
    return { id: r.itemId, kind: r.kind, destination: r.destination, contentDigest: r.contentDigest, payload: undefined as P };
  }

  private async checkAccount(halt: AbortSignal): Promise<void> {
    const now = await abortable(this.d.ports.account(), halt);
    if (now === undefined) throw new HandoffRequired('login', 'Nobody is signed in. Sign in to the account this run was made for.');
    if (now !== this.run.account) throw new AccountChanged('A different account is signed in than the one this run was made for. Nothing was sent.');
  }

  private context(item: RecoveryItem<P>, signal: AbortSignal): ItemContext {
    return {
      signal,
      attempt: this.records.get(item.id)!.attempt,
      result: (id) => (item.after?.includes(id) ? structuredClone(this.records.get(id)?.result) : undefined),
      own: async (type, id) => {
        await this.commit((t) => {
          if (!t.run.resources.some((r) => r.type === type && r.id === id && r.session === this.d.browserSession)) t.run.resources.push({ type, id, session: this.d.browserSession });
        });
        if (this.run.status === 'cancelled') await this.releaseOwned(); // opened while the run was being cancelled
      },
    };
  }

  private async releaseOwned(): Promise<void> {
    const left: OwnedResource[] = [];
    for (const r of this.run.resources) {
      // After a browser restart the same id can be a tab the user opened.
      if (r.session !== this.d.browserSession) continue;
      await this.d.ports.release({ ...r }).catch(() => left.push(r));
    }
    if (this.run.resources.length) await this.commit((t) => (t.run.resources = left));
  }

  private async idle(): Promise<void> {
    await Promise.allSettled([...this.active.values()]);
  }

  /** Every attempt has ended and `drive` has returned. */
  private async quiet(): Promise<void> {
    await this.idle();
    await this.driving?.catch(() => undefined);
  }

  /** Keeps the lease while something runs longer than a commit interval. */
  private async beating<T>(work: () => Promise<T>): Promise<T> {
    const end = this.d.every(() => void this.commit(() => undefined).catch(() => undefined), Math.floor(this.d.leaseMs / 3));
    try {
      return await work();
    } finally {
      end();
    }
  }
}
