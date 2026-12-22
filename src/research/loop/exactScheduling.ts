import type { AcquireRequest, ConversationLease } from '../orchestration/leases';
import { conversationKeyOf } from '../orchestration/registry';
import {
  SchedulerError,
  SCHEDULER_LIMITS,
  commitDispatch,
  emptySchedulerState,
  markFinished,
  planDispatch,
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

/**
 * Exact mode keeps its pending order in the durable assignment and turn queue.
 * Only a turn ready to write to the page enters the shared dispatch planner.
 * Running slots, provider budgets and conversation fencing use the same stores
 * as structured mode. The lease names the turn so a restarted worker can
 * recover its own reservation without taking another turn's reservation.
 */
export class ExactScheduling {
  constructor(
    private readonly deps: LoopOrchestrationDeps,
    private readonly worker: string,
    private readonly now: () => number,
    private readonly stats: DurabilityStats,
    /** Researchers of any project held for a human-verification check (see `withHeldAgents`). */
    private readonly heldAgents: () => Promise<readonly HeldAgent[]>,
  ) {}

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

  private async acquire(req: AcquireRequest, turn: ChatTurn): Promise<ConversationLease | undefined> {
    const prior = await this.deps.leases.current(req.conversationKey, req.now);
    if (prior?.holder === req.holder) {
      const renewed = await claimRecordedLease(this.deps.leases, { ...req, fencingToken: prior.fencingToken }, this.stats);
      return renewed.ok ? renewed.lease : undefined;
    }
    const result = await acquireOrTakeOver(this.deps.leases, req, (holder) => holder.startsWith(ownerPrefix(turn.id)), this.stats);
    return result.ok ? result.lease : undefined;
  }

  /** The coordinator takes a conversation lease but does not consume researcher slots. */
  async beforeTyping(p: LoopProject, turn: ChatTurn): Promise<ConversationLease | undefined> {
    const req = this.request(p, turn);
    if (!req) return undefined;
    const provider = turn.session;
    if (provider === 'coordinator') return this.acquire(req, turn);
    if (!turn.researcherId || !turn.assignmentId) return undefined;
    const { store, poolId } = this.deps.scheduler;
    const waveId = waveKey(p.id);
    const id = workItemId(req.projectId, waveId, turn.id);
    return withSchedulerLock(store, poolId, async () => {
      const state = (await store.load(poolId)) ?? emptySchedulerState();
      if (state.running.some((r) => r.item.id === id && r.item.conversationKey === req.conversationKey)) {
        return this.acquire(req, turn);
      }
      if (state.queue.length >= SCHEDULER_LIMITS.maxQueue) return undefined;
      const item: WorkItem = {
        id, projectId: req.projectId, waveId, assignmentId: turn.id, agentId: req.agentId,
        provider, conversationKey: req.conversationKey, priority: 50, enqueuedAt: turn.createdAt,
      };
      const queued = { ...state, queue: [...state.queue, item] };
      // If the worker died after acquiring this turn's lease but before the
      // scheduler commit, this same reservation may be acquired again.
      const live = (await this.deps.leases.live(req.now)).filter((l) => l.conversationKey !== req.conversationKey || l.projectId !== req.projectId || !l.holder.startsWith(ownerPrefix(turn.id)));
      const config = schedulerConfigOf(this.deps);
      if (!planDispatch(withHeldAgents(queued, await this.heldAgents()), config, req.now, live).start.some((candidate) => candidate.id === id)) return undefined;
      const lease = await this.acquire(req, turn);
      if (!lease) return undefined;
      try {
        await store.save(commitDispatch(queued, [item], req.now, config), poolId);
      } catch (error) {
        await this.release(lease);
        if (!(error instanceof SchedulerError) || error.code !== 'conflict') throw error;
        return undefined;
      }
      return lease;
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
