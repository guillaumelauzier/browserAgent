/**
 * Owner-initiated coordinator rollover for a loop linked to a researcher pool
 * (#31). It wires `RolloverManager` (../orchestration/rollover.ts) into the
 * engine path without a second engine:
 *
 *   start    the owner asks for a new coordinator. The intent is recorded
 *            (pending work, wave counters and the old URL) and dispatch
 *            freezes: the engine types nothing new for the loop
 *            (`rolloverHolds`) and holds "Next" and the receipts.
 *   capture  the owner pastes the link of a new private ChatGPT conversation
 *            they created themselves. Creating it stays a manual, authorized
 *            step: nothing here opens, creates or types into ChatGPT. The URL
 *            is checked (an existing /c/ conversation, used by no project) and
 *            the handoff (rendered master prompt + bounded recovery handoff)
 *            is fixed and fingerprinted.
 *   confirm  the owner sends the handoff and pastes the reply. The reply must
 *            echo this project's ID and the handoff nonce (project identity).
 *            Then one compare-and-set registry save activates the new
 *            generation and archives the old one, and the loop adopts it.
 *   cancel   rolls back: the old generation stays active, dispatch resumes.
 *
 * Failure rolls back (a reply naming another project at once, other bad
 * replies after MAX_VERIFY_ATTEMPTS, a lost compare-and-set). Wave IDs,
 * assignment IDs, researcher IDs and researcher URLs are never changed.
 *
 * Adoption (`adopt`) is idempotent and runs again after a restart
 * (`recover`): the loop's coordinator becomes the registry's active
 * generation, never-typed coordinator messages are re-addressed to it, and
 * messages already sent to the replaced conversation are marked failed so the
 * owner decides whether to ask again (never re-sent automatically).
 *
 * Context exhaustion reported by the ChatGPT page only proposes a rollover
 * (`exhaustionProposal`); it never starts one.
 *
 * A loop without a researcher pool rolls over the same way, by hand: it is
 * its own coordinator registry (./localRollover.ts), the intent is kept on the
 * loop, and the handoff carries the loop's own "Next" protocol
 * (`handoffPrompt` plus the same v2 briefing an unlinked loop prefixes to its
 * first "Next"). Its generation, archive and adoption are recorded on the loop.
 */
import type { ChatInspection } from '../../shared/types/messages';
import { AgentError } from '../../shared/types/results';
import { captureConversationUrl, detectContextExhaustion } from '../orchestration/adapters/chatgpt';
import { snapshotRoster, type RegistryProject } from '../orchestration/registry';
import type { RegistryStore } from '../orchestration/RegistryStore';
import { RolloverError, TERMINAL_ROLLOVER, checkReady, type PendingWork, type RolloverIntent, type RolloverManager, type RolloverState, type RolloverStore, type RolloverTrigger } from '../orchestration/rollover';
import { sealIntent } from './dispatch';
import { checkLoopConversationUrl, sameConversation } from './identity';
import { localRolloverManager, loopAsRegistryProject } from './localRollover';
import type { LoopRepository } from './LoopRepository';
import { legacyRegistry, legacyRoster, requiredLegacyAgents } from './legacyPool';
import { briefing, masterPromptVersion, pinnedPromptVersion, promptPin, resolvedForBarrier, type LoopOrchestrationDeps } from './orchestrationLink';
import { handoffPrompt } from './protocol';
import type { ChatTurn, LoopEventLevel, LoopProject, LoopProjectDetail, TurnState } from './types';

/** What the engine lends the rollover while it holds the loop's lock. */
export interface LoopIo {
  save(p: LoopProject): Promise<void>;
  event(p: LoopProject, level: LoopEventLevel, message: string): Promise<void>;
  /** Re-points session tab associations (a rollover changed the coordinator). */
  reconcileTabs(): Promise<void>;
}

export interface LoopLockPort {
  withLoop<T>(id: string, fn: (p: LoopProject, io: LoopIo) => Promise<T>): Promise<T>;
}

export const ROLLOVER_PROPOSAL_TEXT = 'A coordinator rollover is proposed: start it from the "Coordinator rollover" card and paste a new private ChatGPT conversation you created. Nothing was started automatically.';
export const REPLACED_COORDINATOR_TEXT = 'This message went to the replaced coordinator conversation, which will not answer here. Use "Ask coordinator again" to send it to the new coordinator (you confirm the resend).';
const IN_FLIGHT: TurnState[] = ['submitting', 'submitted', 'uncertain'];
const TERMINAL_LOOP: LoopProject['status'][] = ['completed', 'stopped', 'failed'];

/* ------------------------------------------------------------------ */
/* Engine guards (pure or read-only)                                   */
/* ------------------------------------------------------------------ */

/**
 * Whether a linked loop must not type anything new now: a coordinator rollover
 * of its pool is in progress. A rollover state that cannot be read holds too.
 */
export async function rolloverHolds(p: Pick<LoopProject, 'orchestration' | 'coordinatorRollover' | 'coordinatorGeneration' | 'coordinatorAdopted'>, rollover: Pick<RolloverManager, 'isFrozen'> | undefined): Promise<boolean> {
  if (!p.orchestration) return localRolloverHolds(p);
  if (!rollover) return false;
  return rollover.isFrozen(p.orchestration.registryProjectId).catch(() => true);
}

/**
 * Whether an unlinked loop must not type anything new now: its rollover is in
 * progress, or a new generation is active but the loop's messages were not
 * moved to it yet (a restart in between; `recover` finishes it).
 */
export function localRolloverHolds(p: Pick<LoopProject, 'coordinatorRollover' | 'coordinatorGeneration' | 'coordinatorAdopted'>): boolean {
  if (p.coordinatorRollover && !TERMINAL_ROLLOVER.includes(p.coordinatorRollover.state)) return true;
  return (p.coordinatorGeneration ?? 1) > (p.coordinatorAdopted ?? 1);
}

/**
 * When the coordinator page of a loop reports a full conversation, the
 * owner-facing reason to block the turn, after recording the proposal on the
 * loop (the caller saves it). Undefined otherwise. Never starts a rollover.
 */
export function exhaustionProposal(p: LoopProject, turn: Pick<ChatTurn, 'session' | 'state'>, ins: Pick<ChatInspection, 'blocker' | 'lastAssistantText'>, now: number): string | undefined {
  if (turn.session !== 'coordinator' || (turn.state !== 'pending' && turn.state !== 'submitted')) return undefined;
  // An unlinked loop proposes once it is set up: before that there is no configuration to hand over.
  if (!p.orchestration && !p.initializedAt) return undefined;
  const c = detectContextExhaustion(ins);
  if (!c.exhausted) return undefined;
  const proposal = { at: now, evidence: c.evidence.slice(0, 300) };
  if (p.orchestration) p.orchestration.rolloverProposal = proposal;
  else p.coordinatorProposal = proposal;
  return `${c.evidence}. ${ROLLOVER_PROPOSAL_TEXT}${turn.state === 'pending' ? ' This message was not sent.' : ''}`;
}

/* ------------------------------------------------------------------ */
/* View                                                                */
/* ------------------------------------------------------------------ */

/** One rollover, as the side panel sees it. Never a conversation URL. */
export interface LoopRolloverSummary {
  id: string;
  state: RolloverState;
  trigger: RolloverTrigger;
  oldGeneration: number;
  /** Open assignments carried over unchanged. */
  pending: number;
  lastWaveId?: string;
  verifyAttempts: number;
  error?: string;
  /** The exact text to paste into the new conversation, once it is prepared and until it is confirmed. */
  handoffText?: string;
  createdAt: number;
  updatedAt: number;
}

export interface LoopRolloverView {
  loopId: string;
  registryProjectId?: string;
  /** No researcher pool: the loop is its own coordinator registry. */
  unlinked?: boolean;
  /** The active coordinator generation (the pool's, or the loop's own). */
  generation?: number;
  /** The coordinator page reported a full conversation. */
  proposal?: { at: number; evidence: string };
  /** Why a rollover cannot be started now; undefined when it can (or one is in progress). */
  startProblem?: string;
  /** The rollover in progress. */
  current?: LoopRolloverSummary;
  /** The most recent finished rollover. */
  last?: LoopRolloverSummary;
}

function summary(i: RolloverIntent): LoopRolloverSummary {
  return {
    id: i.id,
    state: i.state,
    trigger: i.trigger,
    oldGeneration: i.oldGeneration,
    pending: i.pending.length,
    ...(i.waves.lastWaveId && { lastWaveId: i.waves.lastWaveId }),
    verifyAttempts: i.verifyAttempts,
    ...(i.error && { error: i.error }),
    ...(i.handoff && (i.state === 'handoff_prepared' || i.state === 'handoff_submitted' || i.state === 'submit_uncertain') && { handoffText: i.handoff.text }),
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
  };
}

/** Open pool work carried over to the new coordinator, unchanged. */
export function pendingWorkOf(detail: Pick<LoopProjectDetail, 'assignments'>): PendingWork[] {
  return detail.assignments.filter((a) => a.v2 && !resolvedForBarrier(a)).map((a) => ({ assignmentId: a.v2!.assignmentId, agentId: a.v2!.agentId, waveId: a.v2!.waveId, status: a.status }));
}

/** Open research of an unlinked loop, carried over unchanged: research IDs stand in for wave IDs. */
export function legacyCarryOf(detail: Pick<LoopProjectDetail, 'rounds' | 'assignments'>): { pending: PendingWork[]; waves: RolloverIntent['waves'] } {
  const legacy = detail.assignments.filter((a) => !a.v2);
  const pending = legacy.filter((a) => !resolvedForBarrier(a)).map((a) => ({ assignmentId: a.expectedFile, agentId: a.agent, waveId: a.researchId, status: a.status }));
  const seq = new Map(detail.rounds.map((r) => [r.id, r.seq]));
  const sorted = [...legacy].sort((a, b) => (seq.get(a.roundId) ?? 0) - (seq.get(b.roundId) ?? 0) || a.round - b.round);
  const last = sorted.at(-1);
  return { pending, waves: { ...(last && { lastWaveId: last.researchId }), lastWave: Math.max(0, ...legacy.map((a) => a.round)), usedWaveIds: [...new Set(sorted.map((a) => a.researchId))] } };
}

/** Wave counters carried over, never reset. */
export function waveCountersOf(detail: Pick<LoopProjectDetail, 'rounds'>): RolloverIntent['waves'] {
  const waves = detail.rounds.filter((r) => r.wave?.waveId).sort((a, b) => a.seq - b.seq);
  const last = waves.reduce<(typeof waves)[number] | undefined>((m, r) => (!m || (r.wave!.wave ?? 0) >= (m.wave!.wave ?? 0) ? r : m), undefined);
  return { ...(last && { lastWaveId: last.wave!.waveId! }), lastWave: last?.wave!.wave ?? 0, usedWaveIds: [...new Set(waves.map((r) => r.wave!.waveId!))] };
}

/** Why the owner cannot start a rollover for this loop now, or undefined. */
export function rolloverStartProblem(detail: Pick<LoopProjectDetail, 'project' | 'turns'>, rp: RegistryProject | undefined, inProgress: boolean): string | undefined {
  const p = detail.project;
  if (!p.orchestration) {
    if (!p.initializedAt) return 'Initialize the loop first: the new coordinator takes over a configuration that is already in force.';
  } else {
    if (!rp) return 'The linked researcher pool no longer exists.';
    if (rp.archived) return 'The linked researcher pool is archived.';
  }
  if (inProgress) return 'A coordinator rollover is already in progress.';
  if (TERMINAL_LOOP.includes(p.status)) return `The loop is ${p.status}.`;
  if (detail.turns.some((t) => t.session === 'coordinator' && IN_FLIGHT.includes(t.state))) return 'A message to the coordinator is in flight or unconfirmed: wait for its reply, or resolve it, before replacing the coordinator.';
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Flow                                                                */
/* ------------------------------------------------------------------ */

export interface LoopRolloverDeps {
  engine: LoopLockPort;
  repo: Pick<LoopRepository, 'detail' | 'putTurn' | 'listProjects'>;
  registry: Pick<RegistryStore, 'get' | 'list'>;
  manager: RolloverManager;
  intents: Pick<RolloverStore, 'list'>;
  prompts?: LoopOrchestrationDeps['prompts'];
  now?: () => number;
}

/** Where a loop's rollover lives: its pool's registry and intent store, or the loop itself. */
interface RolloverScope {
  /** The registry project ID the intents name. */
  projectId: string;
  registry: Pick<RegistryStore, 'get'>;
  manager: RolloverManager;
  intents: Pick<RolloverStore, 'list'>;
  local: boolean;
}

export class LoopRollover {
  private readonly now: () => number;

  constructor(private readonly d: LoopRolloverDeps) {
    this.now = d.now ?? Date.now;
  }

  async status(loopId: string): Promise<LoopRolloverView> {
    const detail = await this.detail(loopId);
    const p = detail.project;
    // Read only: the loop is not locked here, so nothing may be written.
    const s = this.scope(p, async () => {
      throw new AgentError('INVALID_STATE', 'The rollover status is read-only.');
    });
    const rp = await s.registry.get(s.projectId);
    const mine = (await s.intents.list()).filter((i) => i.projectId === s.projectId).sort((a, b) => a.createdAt - b.createdAt);
    const current = mine.find((i) => !TERMINAL_ROLLOVER.includes(i.state));
    const last = mine.filter((i) => TERMINAL_ROLLOVER.includes(i.state)).at(-1);
    const problem = current ? undefined : rolloverStartProblem(detail, rp, false);
    const proposal = p.orchestration ? p.orchestration.rolloverProposal : p.coordinatorProposal;
    return {
      loopId,
      ...(s.local ? { unlinked: true } : { registryProjectId: s.projectId }),
      ...(rp && { generation: rp.coordinator.active.generation }),
      ...(proposal && { proposal }),
      ...(problem && { startProblem: problem }),
      ...(current && { current: summary(current) }),
      ...(last && { last: summary(last) }),
    };
  }

  /** Freezes dispatch and records the intent. Owner-initiated only. */
  start(loopId: string): Promise<LoopRolloverView> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      const detail = await this.detail(loopId);
      const s = this.scope(p, () => io.save(p));
      const rp = await s.registry.get(s.projectId);
      const problem = rolloverStartProblem({ ...detail, project: p }, rp, !!rp && (await s.manager.isFrozen(rp.id)));
      if (problem) throw new AgentError('INVALID_STATE', problem);
      // The new generation is pinned to the then-active master prompt version (#30).
      const pin = s.local ? {} : promptPin(await masterPromptVersion({ prompts: this.d.prompts }, rp!.id, this.now()));
      const proposed = p.orchestration ? !!p.orchestration.rolloverProposal : !!p.coordinatorProposal;
      const carry = s.local ? legacyCarryOf(detail) : { pending: pendingWorkOf(detail), waves: waveCountersOf(detail) };
      const i = await this.guard(() => s.manager.begin(rp!.id, proposed ? 'context_exhausted' : 'owner_request', { ...carry, ...pin }));
      await io.event(
        p,
        'warning',
        `Coordinator rollover started (replacing generation ${i.oldGeneration}). Nothing new is sent until it finishes; ${i.pending.length} open ${s.local ? 'research assignment(s)' : 'assignment(s) and every wave ID'} are kept. Create a new private ChatGPT conversation yourself, then paste its link.`,
      );
      return this.status(loopId);
    });
  }

  /** The owner pasted the new conversation's link: checked, captured once, and the handoff is fixed. */
  capture(loopId: string, url: string): Promise<LoopRolloverView> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      const s = this.scope(p, () => io.save(p));
      const { rp, intent } = await this.inProgress(s);
      if (intent.state === 'requested') {
        // Through the ChatGPT adapter's capture rule (#32): only an existing conversation address is captured, once.
        const raw = typeof url === 'string' ? url : '';
        const cap = captureConversationUrl(undefined, raw);
        if (cap.kind !== 'captured') {
          const checked = checkLoopConversationUrl('chatgpt', raw);
          throw new AgentError('INVALID_ACTION', 'error' in checked ? checked.error : 'Paste the link of an existing ChatGPT conversation.');
        }
        if (s.local) await this.notOtherLoops(p, cap.url);
        await this.guard(() => s.manager.captureConversation(intent.id, cap.url));
      } else if (intent.state !== 'conversation_captured') {
        throw new AgentError('INVALID_STATE', 'The new conversation was already captured for this rollover.');
      }
      let text: string;
      if (s.local) {
        // Same v2 briefing an unlinked loop prefixes to its first "Next" (#35): the new conversation has not seen it.
        const now = this.now();
        const derived = legacyRegistry(p, now, requiredLegacyAgents(p));
        const version = await masterPromptVersion({ prompts: this.d.prompts }, derived.id, now);
        text = `${handoffPrompt(p.config)}\n\n${briefing(version, derived, legacyRoster(p, 'handoff', now), intent.pending)}`;
      } else {
        const now = this.now();
        const version = await pinnedPromptVersion({ prompts: this.d.prompts }, rp.id, intent.promptVersionId, now);
        text = briefing(version, rp, snapshotRoster(rp, 'handoff', now), intent.pending);
      }
      await this.guard(() => s.manager.prepareHandoff(intent.id, text));
      await io.event(p, 'info', 'New coordinator conversation captured. Paste the handoff into it and send it yourself, then paste the coordinator\'s confirmation here.');
      return this.status(loopId);
    });
  }

  /**
   * The owner sent the handoff and pasted the new coordinator's reply: verify
   * project identity and nonce, then activate with one compare-and-set.
   */
  confirm(loopId: string, reply: string): Promise<LoopRolloverView> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      const s = this.scope(p, () => io.save(p));
      const { intent } = await this.inProgress(s);
      let i = intent;
      if (i.state === 'handoff_prepared') i = await this.guard(() => s.manager.recordSubmit(i.id, 'sent'));
      if (i.state !== 'handoff_submitted' && i.state !== 'verified') throw new AgentError('INVALID_STATE', i.state === 'requested' || i.state === 'conversation_captured' ? 'Paste the new conversation\'s link first.' : `The rollover is ${i.state}.`);
      if (i.state === 'handoff_submitted') {
        const pre = checkReady(typeof reply === 'string' ? reply : '', i.projectId, i.nonce);
        if (!pre.ok && pre.code === 'project') {
          i = await s.manager.rollback(i.id, 'The confirmation names a different project: the pasted conversation is not this project\'s new coordinator.');
        } else {
          i = await s.manager.verify(i.id, typeof reply === 'string' ? reply : '');
        }
      }
      if (i.state === 'verified') i = await s.manager.activate(i.id);
      if (i.state === 'activated') await this.adoptIn(p, io);
      else if (i.state === 'rolled_back') await io.event(p, 'error', `Coordinator rollover rolled back: ${i.error ?? 'failed'} The previous coordinator stays active; resume the loop to continue with it.`);
      else await io.event(p, 'warning', `The new coordinator's confirmation was not accepted: ${i.error ?? 'unknown problem'}`);
      return this.status(loopId);
    });
  }

  /** Abandons the rollover; the old generation stays active. */
  cancel(loopId: string): Promise<LoopRolloverView> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      const s = this.scope(p, () => io.save(p));
      const { intent } = await this.inProgress(s);
      const i = await s.manager.rollback(intent.id, 'Cancelled by the owner.');
      // A crash after the registry switched makes this an activation, not a rollback.
      if (i.state === 'activated') await this.adoptIn(p, io);
      else await io.event(p, 'info', 'Coordinator rollover cancelled. The previous coordinator stays active; resume the loop to continue.');
      return this.status(loopId);
    });
  }

  /**
   * After a restart: reconcile intents with the registry, then let every
   * linked loop adopt its pool's active generation. An unlinked loop
   * reconciles its own intent and adopts its own generation.
   */
  async recover(): Promise<{ adopted: string[] }> {
    await this.d.manager.recover();
    const adopted: string[] = [];
    for (const p of await this.d.repo.listProjects()) {
      if (!p.orchestration && !p.coordinatorRollover && !localRolloverHolds(p)) continue;
      const changed = await this.d.engine
        .withLoop(p.id, async (cur, io) => {
          if (!cur.orchestration) await this.scope(cur, () => io.save(cur)).manager.recover();
          return this.adoptIn(cur, io);
        })
        .catch(() => false);
      if (changed) adopted.push(p.id);
    }
    return { adopted };
  }

  /**
   * Makes the active coordinator generation the loop's coordinator: the pool's
   * for a linked loop, the loop's own otherwise (its activation already wrote
   * the new conversation into the configuration). Idempotent; nothing changes
   * while a rollover is still in progress.
   */
  private async adoptIn(p: LoopProject, io: LoopIo): Promise<boolean> {
    let active: { generation: number; conversationUrl: string };
    let briefed = false;
    if (p.orchestration) {
      const rp = await this.d.registry.get(p.orchestration.registryProjectId);
      if (!rp || (await this.d.manager.isFrozen(rp.id))) return false;
      active = rp.coordinator.active;
      if (sameConversation(active.conversationUrl, p.config.coordinatorUrl)) return false;
      // The handoff that activated this generation carried the rendered master prompt, and the coordinator confirmed the protocol.
      briefed = (await this.d.intents.list()).some((i) => i.projectId === rp.id && i.state === 'activated' && i.oldGeneration + 1 === active.generation && sameConversation(i.newUrl, active.conversationUrl));
      p.config.coordinatorUrl = active.conversationUrl;
      if (briefed) p.orchestration.briefedGeneration = active.generation;
      delete p.orchestration.rolloverProposal;
    } else {
      if (p.coordinatorRollover && !TERMINAL_ROLLOVER.includes(p.coordinatorRollover.state)) return false;
      const generation = p.coordinatorGeneration ?? 1;
      if (generation <= (p.coordinatorAdopted ?? 1)) return false;
      active = { generation, conversationUrl: p.config.coordinatorUrl };
      p.coordinatorAdopted = generation;
      delete p.coordinatorProposal;
    }
    delete p.tabs.coordinator;
    let readdressed = 0;
    let replaced = 0;
    const detail = await this.detail(p.id);
    for (const t of detail.turns) {
      if (t.session !== 'coordinator' || sameConversation(t.url, active.conversationUrl)) continue;
      if (!t.submittedAt && !t.ack && (t.state === 'pending' || t.state === 'blocked' || t.state === 'failed')) {
        // Never typed anywhere: it goes to the new coordinator instead, with the same text and marker.
        t.url = active.conversationUrl;
        delete t.conversationKey;
        sealIntent(t);
        if (t.state === 'blocked') {
          t.state = 'pending';
          delete t.error;
          delete t.blockKind;
        }
        readdressed++;
      } else if (t.submittedAt && (t.state === 'submitted' || t.state === 'blocked' || t.state === 'timed_out')) {
        // Sent to the old conversation and never answered: the owner decides whether to ask the new coordinator.
        t.state = 'failed';
        t.error = REPLACED_COORDINATOR_TEXT;
        delete t.blockKind;
        replaced++;
      } else continue;
      t.updatedAt = this.now();
      await this.d.repo.putTurn(t);
    }
    await io.save(p);
    await io.event(
      p,
      'success',
      `Coordinator generation ${active.generation} is active; generation ${active.generation - 1} is archived. ${readdressed} unsent message(s) now go to the new coordinator${replaced ? `; ${replaced} message(s) sent to the replaced one need "Ask coordinator again"` : ''}. Resume the loop to continue.`,
    );
    await io.reconcileTabs();
    return true;
  }

  /** The pool's rollover store for a linked loop; for an unlinked loop, the loop itself (writes go through `persist`). */
  private scope(p: LoopProject, persist: () => Promise<void>): RolloverScope {
    if (p.orchestration) return { projectId: p.orchestration.registryProjectId, registry: this.d.registry, manager: this.d.manager, intents: this.d.intents, local: false };
    const manager = localRolloverManager(p, { now: this.now, persist, pools: () => this.d.registry.list() });
    const self = loopAsRegistryProject(p, this.now());
    return {
      projectId: self.id,
      registry: { get: async (id) => (id === self.id ? loopAsRegistryProject(p, this.now()) : undefined) },
      manager,
      intents: { list: async () => (p.coordinatorRollover ? [structuredClone(p.coordinatorRollover)] : []) },
      local: true,
    };
  }

  /** An unlinked loop's new coordinator must not be another loop's conversation. */
  private async notOtherLoops(p: LoopProject, url: string): Promise<void> {
    for (const o of await this.d.repo.listProjects()) {
      if (o.id === p.id) continue;
      const used = [o.config.coordinatorUrl, ...Object.values(o.config.agents).map((a) => a.url)];
      if (used.some((u) => u && sameConversation(u, url))) throw new AgentError('INVALID_ACTION', 'That conversation is already used by another research loop. Create a new private conversation for this coordinator.');
    }
    if (Object.values(p.config.agents).some((a) => a.url && sameConversation(a.url, url))) throw new AgentError('INVALID_ACTION', 'That conversation is one of this loop\'s research agents. Create a new private conversation for the coordinator.');
  }

  private async inProgress(s: RolloverScope): Promise<{ rp: RegistryProject; intent: RolloverIntent }> {
    const rp = await s.registry.get(s.projectId);
    if (!rp) throw new AgentError('NOT_FOUND', 'The linked researcher pool no longer exists.');
    const intent = (await s.intents.list()).find((i) => i.projectId === rp.id && !TERMINAL_ROLLOVER.includes(i.state));
    if (!intent) throw new AgentError('INVALID_STATE', 'No coordinator rollover is in progress for this loop.');
    return { rp, intent };
  }

  private async detail(loopId: string): Promise<LoopProjectDetail> {
    const d = await this.d.repo.detail(loopId, 0);
    if (!d) throw new AgentError('NOT_FOUND', 'Research loop not found.');
    return d;
  }

  /** Rollover refusals become owner-facing errors; the intent keeps its state. */
  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof RolloverError) throw new AgentError('INVALID_ACTION', e.message);
      throw e;
    }
  }
}
