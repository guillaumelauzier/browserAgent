import type { AcquireRequest, ConversationLease } from '../orchestration/leases';
import { conversationKeyOf } from '../orchestration/registry';
import {
  SchedulerError,
  SCHEDULER_LIMITS,
  commitDispatch,
  emptySchedulerState,
  markFinished,
  planDispatch,
  planningView,
  withHeldAgents,
  workItemId,
  type HeldAgent,
  type WorkItem,
} from '../orchestration/scheduler';
import { SchedulerContention, acquireOrTakeOver, claimRecordedLease, withSchedulerLock, type DurabilityStats } from './durability';
import { leaseTtl, schedulerConfigOf, type LoopOrchestrationDeps } from './orchestrationLink';
import type { ChatTurn, LoopProject } from './types';

const ownerPrefix = (turnId: string) => `exact:${turnId}:`;
const waveKey = (loopId: string) => `exact:${loopId}`;

/** How long a waiting turn keeps its place without asking again: several loop polls. */
const CONTENDER_TTL_MS = 30_000;

const IN_USE_TAIL = 'nothing was sent. It is tried again later.';
const inUse = (agentId: string, why: string) => `The conversation of ${agentId} is in use elsewhere (${why}); ${IN_USE_TAIL}`;
/** Whether a turn's message is a refused conversation lease (shown until the conversation is free). */
export const isInUseMessage = (error: string | undefined): boolean => !!error?.endsWith(IN_USE_TAIL);

/** A lease to type with; or none: `refused` says why when another holder has the conversation, absent for an ordinary wait (slots, limits, cooldowns). */
export type ExactGrant = { lease: ConversationLease; refused?: undefined } | { lease?: undefined; refused?: string };

/**
 * Exact mode keeps its pending order in the durable assignment and turn queue.
 * Only a turn ready to write to the page enters the shared dispatch planner.
 * Running slots, provider budgets and conversation fencing use the same stores
 * as structured mode. The lease names the turn so a restarted worker can
 * recover its own reservation without taking another turn's reservation.
 *
 * A turn that has to wait is remembered in this worker as a contender, so the
 * shared planner takes projects in turn (least recently served first) instead
 * of giving a freed slot to whichever loop is stepped first. Nothing about it
 * is stored: after a restart the turn asks again at its next step.
 */
export class ExactScheduling {
  /**
   * Turns that asked for a slot and wait, by turn ID, with when they last
   * asked. `rank`: the serve number kept for a turn that was planned before
   * another that started first, so starting later does not cost its project
   * a turn.
   */
  private readonly waiting = new Map<string, { item: WorkItem; at: number; rank?: number }>();

  constructor(
    private readonly deps: LoopOrchestrationDeps,
    private readonly worker: string,
    private readonly now: () => number,
    private readonly stats: DurabilityStats,
    /** Registry projects whose loop can start work now (see `planningView`). */
    private readonly startable: () => Promise<ReadonlySet<string>>,
    /** Researchers of any project held for a human-verification check (see `withHeldAgents`). */
    private readonly heldAgents: () => Promise<readonly HeldAgent[]>,
  ) {}

  /** The exact turns that wait for a slot. One that stopped asking (held, settled) is forgotten. */
  contenders(except?: string): WorkItem[] {
    for (const [id, w] of this.waiting) if (this.now() - w.at > CONTENDER_TTL_MS) this.waiting.delete(id);
    return [...this.waiting].flatMap(([id, w]) => (id === except ? [] : [w.item]));
  }

  private request(p: LoopProject, turn: ChatTurn): AcquireRequest | undefined {
    const key = conversationKeyOf(turn.url);
    if (!key || !p.orchestration) return undefined;
    return {
      conversationKey: key,
      projectId: p.orchestration.registryProjectId,
      agentId: turn.researcherId ?? 'coordinator',
      holder: ownerPrefix(turn.id) + this.worker.slice(-22),
      now: this.now(),
      ttlMs: leaseTtl(p.config.researchTimeoutMs),
    };
  }

  private async acquire(req: AcquireRequest, turn: ChatTurn): Promise<ExactGrant> {
    const prior = await this.deps.leases.current(req.conversationKey, req.now);
    if (prior?.holder === req.holder) {
      const renewed = await claimRecordedLease(this.deps.leases, { ...req, fencingToken: prior.fencingToken }, this.stats);
      return renewed.ok ? { lease: renewed.lease } : { refused: inUse(req.agentId, renewed.reason) };
    }
    const result = await acquireOrTakeOver(this.deps.leases, req, (holder) => holder.startsWith(ownerPrefix(turn.id)), this.stats, this.deps.registry);
    if (result.ok) return { lease: result.lease };
    // An earlier turn of this project still finishing in the conversation is an ordinary wait.
    return result.reason === 'held' && result.heldBy.startsWith('exact:') ? {} : { refused: inUse(req.agentId, result.reason) };
  }

  /** The coordinator takes a conversation lease but does not consume researcher slots. */
  async beforeTyping(p: LoopProject, turn: ChatTurn): Promise<ExactGrant> {
    const req = this.request(p, turn);
    if (!req) return {};
    const provider = turn.session;
    if (provider === 'coordinator') return this.acquire(req, turn);
    if (!turn.researcherId || !turn.assignmentId) return {};
    const { store, poolId } = this.deps.scheduler;
    const waveId = waveKey(p.id);
    const id = workItemId(req.projectId, waveId, turn.id);
    return withSchedulerLock(store, poolId, async () => {
      const state = (await store.load(poolId)) ?? emptySchedulerState();
      if (state.running.some((r) => r.item.id === id && r.item.conversationKey === req.conversationKey)) {
        return this.acquire(req, turn);
      }
      if (state.queue.length >= SCHEDULER_LIMITS.maxQueue) return {};
      const item: WorkItem = {
        id, projectId: req.projectId, waveId, assignmentId: turn.id, agentId: req.agentId,
        provider, conversationKey: req.conversationKey, priority: 50, enqueuedAt: turn.createdAt,
      };
      const queued = { ...state, queue: [...state.queue, item] };
      const startable = await this.startable();
      // If the worker died after acquiring this turn's lease but before the
      // scheduler commit, this same reservation may be acquired again.
      const live = (await this.deps.leases.live(req.now)).filter((l) => l.conversationKey !== req.conversationKey || l.projectId !== req.projectId || !l.holder.startsWith(ownerPrefix(turn.id)));
      const config = schedulerConfigOf(this.deps);
      const view = planningView({ ...queued, queue: [...queued.queue, ...this.contenders(turn.id)] }, (pid) => pid === req.projectId || startable.has(pid), live, req.now);
      const plan = planDispatch(withHeldAgents(view, await this.heldAgents()), config, req.now, live).start;
      const place = plan.findIndex((candidate) => candidate.id === id);
      if (place < 0) {
        this.waiting.set(turn.id, { ...this.waiting.get(turn.id), item, at: req.now });
        return live.some((l) => l.conversationKey === req.conversationKey && (l.projectId !== req.projectId || !l.holder.startsWith('exact:'))) ? { refused: inUse(req.agentId, 'held') } : {};
      }
      const grant = await this.acquire(req, turn);
      if (!grant.lease) {
        // A turn refused its conversation keeps no place in line.
        this.waiting.delete(turn.id);
        return grant;
      }
      const next = commitDispatch(queued, [item], req.now, config);
      const own = this.waiting.get(turn.id)?.rank;
      if (own !== undefined) next.lastServed[req.projectId] = Math.max(own, state.lastServed[req.projectId] ?? 0);
      const ahead = own === undefined ? plan.slice(0, place).flatMap((it) => this.waiting.get(it.assignmentId) ?? []).filter((w) => w.rank === undefined) : [];
      const ranks = ahead.map((w, i) => [w, next.serveSeq + i] as const);
      if (ahead.length) next.lastServed[req.projectId] = next.serveSeq += ahead.length;
      try {
        await store.save(next, poolId);
        this.waiting.delete(turn.id);
        for (const [w, rank] of ranks) w.rank = rank;
      } catch (error) {
        await this.release(grant.lease);
        if (!(error instanceof SchedulerError) || error.code !== 'conflict') throw error;
        return {};
      }
      return grant;
    });
  }

  async valid(lease: ConversationLease): Promise<boolean> {
    return (await this.deps.leases.validateFence(lease.conversationKey, lease.fencingToken, this.now(), lease.holder)).ok;
  }

  async release(lease: ConversationLease): Promise<void> {
    await this.deps.leases.release(lease.conversationKey, lease.fencingToken, this.now());
  }

  /** Finished, held and definitely unsent turns free their researcher slots. */
  async finish(p: LoopProject, turns?: readonly ChatTurn[]): Promise<void> {
    if (!p.orchestration || turns?.length === 0) return;
    const projectId = p.orchestration.registryProjectId;
    const { store, poolId } = this.deps.scheduler;
    const ids = turns && new Set(turns.map((t) => t.id));
    if (!turns) for (const [id, w] of this.waiting) if (w.item.projectId === projectId) this.waiting.delete(id);
    await withSchedulerLock(store, poolId, async () => {
      const state = await store.load(poolId);
      if (!state) return;
      const finished = state.running.filter(({ item }) => item.projectId === projectId && item.waveId === waveKey(p.id) && (!ids || ids.has(item.assignmentId)));
      if (!finished.length) return;
      // A live lease remains exclusive until the corresponding slot is
      // removed. Release only the turn's own token after the state commits.
      const leases = await this.deps.leases.live(this.now());
      const next = finished.reduce((s, { item }) => markFinished(s, item.id), state);
      try {
        await store.save(next, poolId);
      } catch (error) {
        if (error instanceof SchedulerError && error.code === 'conflict') throw new SchedulerContention(1);
        throw error;
      }
      for (const { item } of finished) {
        const lease = leases.find((l) => l.conversationKey === item.conversationKey && l.projectId === projectId && l.holder.startsWith(ownerPrefix(item.assignmentId)));
        if (lease) await this.release(lease);
      }
    });
  }
}
