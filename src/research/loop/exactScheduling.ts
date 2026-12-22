import type { AcquireRequest, ConversationLease } from '../orchestration/leases';
import { conversationKeyOf } from '../orchestration/registry';
import {
  SchedulerError,
  SCHEDULER_LIMITS,
  commitDispatch,
  emptySchedulerState,
  markFinished,
  planDispatch,
  workItemId,
  type WorkItem,
} from '../orchestration/scheduler';
import { SchedulerContention, acquireOrTakeOver, claimRecordedLease, withSchedulerLock, type DurabilityStats } from './durability';
import { leaseTtl, schedulerConfigOf, type LoopOrchestrationDeps } from './orchestrationLink';
import type { ChatTurn, LoopProject } from './types';

const ownerPrefix = (turnId: string) => `exact:${turnId}:`;
const waveKey = (loopId: string) => `exact:${loopId}`;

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
 */
export class ExactScheduling {
  constructor(
    private readonly deps: LoopOrchestrationDeps,
    private readonly worker: string,
    private readonly now: () => number,
    private readonly stats: DurabilityStats,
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
      // If the worker died after acquiring this turn's lease but before the
      // scheduler commit, this same reservation may be acquired again.
      const live = (await this.deps.leases.live(req.now)).filter((l) => l.conversationKey !== req.conversationKey || l.projectId !== req.projectId || !l.holder.startsWith(ownerPrefix(turn.id)));
      const config = schedulerConfigOf(this.deps);
      if (!planDispatch(queued, config, req.now, live).start.some((candidate) => candidate.id === id)) {
        return live.some((l) => l.conversationKey === req.conversationKey && (l.projectId !== req.projectId || !l.holder.startsWith('exact:'))) ? { refused: inUse(req.agentId, 'held') } : {};
      }
      const grant = await this.acquire(req, turn);
      if (!grant.lease) return grant;
      try {
        await store.save(commitDispatch(queued, [item], req.now, config), poolId);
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
