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
 * Automatic replacement (owner decision 2026-12-19): after ONE owner approval
 * bound to this loop and this rollover intent (`approveAuto`), `advance` runs
 * the same steps without the owner, one recorded transition at a time (the
 * intent's `auto` record, ./autoRollover.ts): open ChatGPT's new-chat page of
 * the same origin in a background tab, check it (signed in, no blocker, an
 * empty chat), type and submit the handoff through the ChatDriver, capture
 * the /c/ address ChatGPT assigns (`captureConversationUrl`, then the
 * manager's capture checks), read the reply through the ChatGPT adapter, and
 * confirm with the same verify and compare-and-set activation. Any problem
 * rolls back (the manual path stays available); an unclear send is never
 * retyped and is held for the owner; a handoff definitively not sent is typed
 * again at most once. No approval, no browser action.
 *
 * A loop without a researcher pool rolls over the same way, by hand: it is
 * its own coordinator registry (./localRollover.ts), the intent is kept on the
 * loop, and the handoff carries the loop's own "Next" protocol
 * (`handoffPrompt` plus the same v2 briefing an unlinked loop prefixes to its
 * first "Next"). Its generation, archive and adoption are recorded on the loop.
 */
import type { ChatInspection } from '../../shared/types/messages';
import { AgentError } from '../../shared/types/results';
import { createLogger } from '../../shared/logging/logger';
import { toActionError } from '../../shared/types/results';
import { captureConversationUrl, chatgptAdapter, detectContextExhaustion } from '../orchestration/adapters/chatgpt';
import { snapshotRoster, type RegistryProject } from '../orchestration/registry';
import type { RegistryStore } from '../orchestration/RegistryStore';
import {
  MAX_HANDOFF_CHARS,
  MAX_VERIFY_ATTEMPTS,
  RolloverError,
  TERMINAL_ROLLOVER,
  checkReady,
  composeHandoff,
  type AutoRolloverRecord,
  type PendingWork,
  type RolloverIntent,
  type RolloverManager,
  type RolloverState,
  type RolloverStore,
  type RolloverTrigger,
} from '../orchestration/rollover';
import {
  DEFAULT_AUTO_TIMING,
  MAX_AUTO_SEND_ATTEMPTS,
  autoActive,
  autoApprovalProblem,
  autoSummary,
  checkNewChatPage,
  definitelyNotSent,
  manualStepProblem,
  newChatUrlFor,
  type AutoRolloverSummary,
  type AutoRolloverTiming,
} from './autoRollover';
import type { ChatDriver, NewChatOpener } from './ChatDriver';
import { promptFingerprint, sealIntent } from './dispatch';
import { latestHandoffPosted, neverTyped } from './rolloverFlow';
import { checkLoopConversationUrl, sameConversation } from './identity';
import { redactConversationUrls } from './isolation';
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
  /**
   * Whether the owner stopped the loop (#265), read right before each side
   * effect of the automatic replacement. Optional: without it nothing is gated here.
   */
  stopped?(): Promise<boolean>;
}

export interface LoopLockPort {
  withLoop<T>(id: string, fn: (p: LoopProject, io: LoopIo) => Promise<T>): Promise<T>;
}

export const ROLLOVER_PROPOSAL_TEXT = 'A coordinator rollover is proposed: approve "Replace automatically" on the "Coordinator rollover" card (one approval, for this rollover only), or start it by hand and paste a new private ChatGPT conversation you created. Nothing was started automatically.';
const log = createLogger('coordinator-rollover');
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
export function exhaustionProposal(p: LoopProject, turn: Pick<ChatTurn, 'session' | 'state'>, ins: Parameters<typeof detectContextExhaustion>[0], now: number): string | undefined {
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
  /** The automatic replacement, when the owner approved it for this rollover. */
  auto?: AutoRolloverSummary;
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
  /** Automatic replacement can be approved here (a browser is available and the coordinator is a ChatGPT conversation). */
  autoAvailable?: boolean;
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
    ...(i.auto && { auto: autoSummary(i.auto) }),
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
  // Exact mode: this flow types a BrowserAgent-authored handoff, which exact mode never types. The loop's own rollover
  // (ResearchLoopEngine.rolloverBegin) pastes the owner's saved master prompt verbatim instead (owner decision 2026-12-19).
  if (p.config.protocol === 'exact') return 'Exact mode: this rollover types a handoff written by the extension, which exact mode never sends. Use the loop\'s coordinator rollover, which pastes your saved master prompt exactly as written.';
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
  /** Browser access for the automatic replacement; absent: only the manual steps exist. */
  chat?: Pick<ChatDriver, 'open' | 'inspect' | 'insert' | 'submit'> & NewChatOpener;
  /** Asks to be called again (`advanceAll`) after `ms`. */
  schedule?: (ms: number) => void;
  autoTiming?: Partial<AutoRolloverTiming>;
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
    const autoAvailable = !!this.d.chat && !!newChatUrlFor(current?.oldUrl ?? rp?.coordinator.active.conversationUrl ?? '');
    return {
      loopId,
      ...(s.local ? { unlinked: true } : { registryProjectId: s.projectId }),
      ...(rp && { generation: rp.coordinator.active.generation }),
      ...(proposal && { proposal }),
      ...(problem && { startProblem: problem }),
      ...(autoAvailable && { autoAvailable }),
      ...(current && { current: summary(current) }),
      ...(last && { last: summary(last) }),
    };
  }

  /** Freezes dispatch and records the intent. Owner-initiated only. */
  start(loopId: string): Promise<LoopRolloverView> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      const s = this.scope(p, () => io.save(p));
      const i = await this.beginIn(loopId, p, s);
      await io.event(
        p,
        'warning',
        `Coordinator rollover started (replacing generation ${i.oldGeneration}). Nothing new is sent until it finishes; ${i.pending.length} open ${s.local ? 'research assignment(s)' : 'assignment(s) and every wave ID'} are kept. Create a new private ChatGPT conversation yourself, then paste its link.`,
      );
      return this.status(loopId);
    });
  }

  /** Records a new intent (dispatch freezes) after the start checks. Under the loop's lock. */
  private async beginIn(loopId: string, p: LoopProject, s: RolloverScope): Promise<RolloverIntent> {
    const detail = await this.detail(loopId);
    const rp = await s.registry.get(s.projectId);
    const problem = rolloverStartProblem({ ...detail, project: p }, rp, !!rp && (await s.manager.isFrozen(rp.id)));
    if (problem) throw new AgentError('INVALID_STATE', problem);
    // The new generation is pinned to the then-active master prompt version (#30).
    const pin = s.local ? {} : promptPin(await masterPromptVersion({ prompts: this.d.prompts }, rp!.id, this.now()));
    const proposed = p.orchestration ? !!p.orchestration.rolloverProposal : !!p.coordinatorProposal;
    const carry = s.local ? legacyCarryOf(detail) : { pending: pendingWorkOf(detail), waves: waveCountersOf(detail) };
    return this.guard(() => s.manager.begin(rp!.id, proposed ? 'context_exhausted' : 'owner_request', { ...carry, ...pin }));
  }

  /** The rendered master prompt part of the handoff: the pool's briefing, or an unlinked loop's configuration and briefing. */
  private async handoffMaster(p: LoopProject, s: RolloverScope, rp: RegistryProject, intent: RolloverIntent): Promise<string> {
    const now = this.now();
    if (s.local) {
      // Same v2 briefing an unlinked loop prefixes to its first "Next" (#35): the new conversation has not seen it.
      const derived = legacyRegistry(p, now, requiredLegacyAgents(p));
      const version = await masterPromptVersion({ prompts: this.d.prompts }, derived.id, now);
      return `${handoffPrompt(p.config)}\n\n${briefing(version, derived, legacyRoster(p, 'handoff', now), intent.pending)}`;
    }
    // The version pinned when the rollover started (#30), digest-checked; the manual and automatic paths brief alike.
    const version = await pinnedPromptVersion({ prompts: this.d.prompts }, rp.id, intent.promptVersionId, now);
    return briefing(version, rp, snapshotRoster(rp, 'handoff', now), intent.pending);
  }

  /** The owner pasted the new conversation's link: checked, captured once, and the handoff is fixed. */
  capture(loopId: string, url: string): Promise<LoopRolloverView> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      const s = this.scope(p, () => io.save(p));
      const { rp, intent } = await this.inProgress(s);
      const busy = manualStepProblem(intent);
      if (busy) throw new AgentError('INVALID_STATE', busy);
      // The owner takes over from an automatic replacement on hold: it does nothing more.
      if (autoActive(intent)) await this.guard(() => s.manager.setAuto(intent.id, { ...intent.auto!, step: 'held', stopped: 'Continued by hand.' }));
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
      const text = await this.handoffMaster(p, s, rp, intent);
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
      const busy = manualStepProblem(intent);
      if (busy) throw new AgentError('INVALID_STATE', busy);
      let i = intent;
      if (autoActive(i)) i = await this.guard(() => s.manager.setAuto(i.id, { ...i.auto!, step: 'held', stopped: 'Confirmed by hand.' }));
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
      if (i.auto && i.auto.step !== 'done') await s.manager.setAuto(i.id, { ...i.auto, step: 'done', stopped: 'Cancelled by the owner.' });
      // A crash after the registry switched makes this an activation, not a rollback.
      if (i.state === 'activated') await this.adoptIn(p, io);
      else {
        // Preserve the existing Drive or other hold; cancellation itself sends nothing.
        await io.save(p);
        await io.event(p, 'info', 'Coordinator rollover cancelled. The previous coordinator stays active; resume the loop to continue.');
        await io.reconcileTabs();
      }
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
    // An automatic replacement interrupted by the restart continues from its last recorded step (`advance`).
    for (const p of await this.d.repo.listProjects()) {
      if (await this.autoPending(p).catch(() => false)) {
        this.d.schedule?.(0);
        break;
      }
    }
    return { adopted };
  }

  /* ------------------------------------------------------------------ */
  /* Automatic replacement (owner decision 2026-12-19)                   */
  /* ------------------------------------------------------------------ */

  /**
   * The owner's single approval of an automatic replacement. `bind.rolloverId`
   * names the rollover the owner saw; without one, a new rollover is started
   * for this approval. Recorded on that intent only: never reused for another
   * rollover, never given twice for the same one.
   */
  approveAuto(loopId: string, bind: { rolloverId?: string }): Promise<LoopRolloverView> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      if (!this.d.chat) throw new AgentError('INVALID_STATE', 'Automatic replacement is not available here; use the manual steps.');
      const s = this.scope(p, () => io.save(p));
      const current = (await s.intents.list()).find((i) => i.projectId === s.projectId && !TERMINAL_ROLLOVER.includes(i.state));
      const problem = autoApprovalProblem(current, bind);
      if (problem) throw new AgentError('INVALID_STATE', problem);
      const rp = await s.registry.get(s.projectId);
      const newChatUrl = newChatUrlFor(current?.oldUrl ?? rp?.coordinator.active.conversationUrl ?? '');
      if (!newChatUrl) throw new AgentError('INVALID_STATE', 'The current coordinator is not a ChatGPT conversation, so no new chat can be opened for it. Use the manual steps.');
      const i = current ?? (await this.beginIn(loopId, p, s));
      await this.guard(() => s.manager.setAuto(i.id, { approval: { at: this.now(), loopId, rolloverId: i.id }, step: 'approved', newChatUrl, sendAttempts: 0 }, 'auto: approved by the owner'));
      await io.event(
        p,
        'warning',
        `You approved the automatic replacement of coordinator generation ${i.oldGeneration} (this rollover only). Nothing new is sent until it finishes; ${i.pending.length} open assignment(s) are kept. The extension opens a new ChatGPT chat in a background tab, sends the handoff, keeps the new conversation's address locally and activates it once the coordinator confirms. Any problem rolls back or holds for you.`,
      );
      this.d.schedule?.(0);
      return this.status(loopId);
    });
  }

  /**
   * One recorded step of this loop's automatic replacement. Returns how soon
   * to call again, or undefined when there is nothing more to do.
   */
  advance(loopId: string): Promise<number | undefined> {
    return this.d.engine.withLoop(loopId, async (p, io) => {
      const s = this.scope(p, () => io.save(p));
      const mine = (await s.intents.list()).filter((x) => x.projectId === s.projectId && autoActive(x)).sort((a, b) => a.createdAt - b.createdAt);
      const i = mine.at(-1);
      return i ? this.autoStep(p, io, s, i) : undefined;
    });
  }

  /** Advances every loop with an automatic replacement in progress, then asks to be called again. */
  async advanceAll(): Promise<void> {
    let next: number | undefined;
    for (const p of await this.d.repo.listProjects()) {
      if (!(await this.autoPending(p).catch(() => false))) continue;
      const ms = await this.advance(p.id).catch((e: unknown) => {
        log.warn('automatic coordinator replacement step failed', { project: p.id, error: redactConversationUrls(toActionError(e).message) });
        return undefined;
      });
      if (ms !== undefined) next = Math.min(next ?? ms, ms);
    }
    if (next !== undefined) this.d.schedule?.(next);
  }

  private timing(): AutoRolloverTiming {
    return { ...DEFAULT_AUTO_TIMING, ...this.d.autoTiming };
  }

  private async autoPending(p: LoopProject): Promise<boolean> {
    if (!p.orchestration) return autoActive(p.coordinatorRollover);
    const id = p.orchestration.registryProjectId;
    return (await this.d.intents.list()).some((i) => i.projectId === id && autoActive(i));
  }

  private async autoStep(p: LoopProject, io: LoopIo, s: RolloverScope, intent: RolloverIntent): Promise<number | undefined> {
    const t = this.timing();
    let i = intent;
    let a: AutoRolloverRecord = structuredClone(i.auto!);
    const set = async (next: AutoRolloverRecord, note?: string | null) => {
      i = await s.manager.setAuto(i.id, next, note);
      a = structuredClone(next);
    };
    const fail = (reason: string) => this.autoFail(p, io, s, i, reason);
    const hold = (reason: string) => this.autoHold(p, io, s, i, reason);
    const overdue = () => this.now() - (a.sentAt ?? this.now()) > t.replyTimeoutMs;

    // The rollover ended meanwhile (cancelled, confirmed by hand, or a restart inside activation).
    if (TERMINAL_ROLLOVER.includes(i.state)) {
      if (i.state === 'activated') await this.adoptIn(p, io);
      await set({ ...a, step: 'done' });
      return undefined;
    }
    const chat = this.d.chat;
    if (!chat) return hold('The browser is not available to the automatic replacement.');
    // The owner stopped the loop (#265): nothing is opened, typed or sent; the record is kept as it is.
    if (await io.stopped?.()) return undefined;

    switch (a.step) {
      case 'approved':
      case 'opening': {
        if (i.state !== 'requested') return hold('The rollover was continued by hand.');
        // Write-ahead: a restart while opening opens another empty new chat, never types twice.
        await set({ ...a, step: 'opening' });
        let tabId: number;
        try {
          tabId = await chat.openNewChat(a.newChatUrl);
        } catch (e) {
          return fail(`The new ChatGPT chat could not be opened: ${toActionError(e).message}`);
        }
        await set({ ...a, step: 'opened', tabId });
        return 0;
      }
      case 'opened': {
        const ins = await this.look(a.tabId);
        if (!ins) return fail('The new ChatGPT chat tab could not be read (it was closed or did not load).');
        const ok = checkNewChatPage(ins, a.newChatUrl);
        if (!ok.ok) return fail(ok.reason);
        const rp = await s.registry.get(s.projectId);
        if (!rp) return fail('The linked researcher pool no longer exists.');
        let master: string;
        try {
          master = await this.handoffMaster(p, s, rp, i);
        } catch (e) {
          // A pinned master prompt version that is missing or altered fails closed (#30).
          return fail(`The master prompt for the handoff could not be prepared: ${toActionError(e).message}`);
        }
        const text = composeHandoff(master, i);
        if (text.length > MAX_HANDOFF_CHARS) return fail(`The handoff is longer than ${MAX_HANDOFF_CHARS} characters.`);
        await set({ ...a, step: 'checked', master, fingerprint: promptFingerprint(text), baseline: { userCount: ins.userCount, assistantCount: ins.assistantCount } });
        return 0;
      }
      case 'checked': {
        if (i.state !== 'requested') return hold('The rollover was continued by hand.');
        if (a.sendAttempts >= MAX_AUTO_SEND_ATTEMPTS) return fail('The handoff could not be sent.');
        const text = composeHandoff(a.master ?? '', i);
        if (!a.master || promptFingerprint(text) !== a.fingerprint) return fail('The prepared handoff changed after it was recorded.');
        const ins = await this.look(a.tabId);
        if (!ins) return fail('The new ChatGPT chat tab could not be read (it was closed or did not load).');
        const ok = checkNewChatPage(ins, a.newChatUrl, a.sendAttempts > 0);
        if (!ok.ok) return fail(ok.reason);
        const tabId = a.tabId!;
        // Write-ahead: from here a restart treats the handoff as possibly sent (never retyped).
        const attempted = { ...a, sendAttempts: a.sendAttempts + 1 };
        await set({ ...attempted, step: 'sending' });
        const notSent = async (reason: string): Promise<number | undefined> => {
          if (attempted.sendAttempts >= MAX_AUTO_SEND_ATTEMPTS) return fail(`The handoff could not be sent: ${reason}`);
          await set({ ...attempted, step: 'checked' }, `auto: not sent; one more attempt (${reason.slice(0, 200)})`);
          await io.event(p, 'warning', `The handoff was not sent (${redactConversationUrls(reason)}). It is typed once more, automatically.`);
          return 0;
        };
        const typed = await chat.insert(tabId, 'chatgpt', text).catch(() => ({ verified: false, length: 0, expected: text.length }));
        if (!typed.verified) return notSent(`it could not be typed completely (${typed.length} of ${typed.expected} characters)`);
        const prepared = await this.look(tabId);
        if (!prepared) return notSent('the prepared successor page could not be read');
        const preparedCheck = checkNewChatPage(prepared, a.newChatUrl, true);
        if (!preparedCheck.ok) return fail(preparedCheck.reason);
        const current = await s.manager.get(i.id);
        if (!current || TERMINAL_ROLLOVER.includes(current.state) || current.auto?.step !== 'sending') return undefined;
        // Checkpoint (#265), right before Send: a stop requested while typing sends nothing.
        if (await io.stopped?.()) {
          await set({ ...attempted, step: 'checked' }, 'auto: stopped by the owner before Send; nothing was sent');
          return undefined;
        }
        try {
          const sent = await chat.submit(tabId, 'chatgpt', text);
          const seen = sent.sent === 'verified' || latestHandoffPosted(await this.look(tabId), text);
          if (seen) {
            await set({ ...attempted, step: 'sent', sentAt: this.now() }, 'auto: handoff sent');
            await io.event(p, 'info', 'Handoff sent to the new ChatGPT chat. Waiting for its conversation address and the coordinator\'s confirmation.');
            return 0;
          }
        } catch (e) {
          const err = toActionError(e);
          if (definitelyNotSent(err)) return notSent(err.message);
        }
        return this.autoUnclear(p, io, s, i, attempted, 'Send was clicked, but the new chat did not show the handoff.');
      }
      case 'sending':
        // A restart while typing or sending: the handoff may have gone out.
        return this.autoUnclear(p, io, s, i, a, 'The extension restarted while sending the handoff.');
      case 'sent':
      case 'unclear': {
        const ins = await this.look(a.tabId);
        if (ins && a.master && latestHandoffPosted(ins, composeHandoff(a.master, i))) {
          const cap = captureConversationUrl(undefined, ins.url);
          if (cap.kind === 'captured') {
            if (new URL(cap.url).origin !== new URL(a.newChatUrl).origin) return hold('The successor appeared on a different origin from the approved new chat. Verify it by hand.');
            try {
              await this.autoCapture(p, io, s, i, a, cap.url);
            } catch (e) {
              if (e instanceof RolloverError || (e instanceof AgentError && e.code === 'INVALID_ACTION')) return fail(e.message);
              throw e;
            }
            return 0;
          }
        }
        if (!overdue()) return a.step === 'unclear' ? t.pollMs * 5 : t.pollMs;
        if (a.step === 'unclear') return hold(a.stopped ?? 'The send could not be confirmed.');
        return fail(`ChatGPT did not give the new chat a conversation address within ${Math.round(t.replyTimeoutMs / 60_000)} minute(s).`);
      }
      case 'captured': {
        if (i.state === 'handoff_submitted') {
          let tabId: number | undefined;
          try {
            tabId = await chat.open(i.newUrl!, a.tabId);
          } catch {
            tabId = undefined;
          }
          const ins = tabId === undefined ? undefined : await this.look(tabId);
          if (tabId !== undefined && tabId !== a.tabId) await set({ ...a, tabId }, null);
          if (ins && i.handoff && latestHandoffPosted(ins, i.handoff.text)) {
            const c = chatgptAdapter.classify(ins, { url: i.newUrl! }, { baseline: a.baseline ?? { userCount: 0, assistantCount: 0 }, ...(a.poll && { poll: a.poll }), now: this.now(), quietMs: t.quietMs });
            const alreadyRejected = c.poll && a.poll?.hash === `rejected:${c.poll.hash}`;
            if (!alreadyRejected && c.state === 'complete' && c.reply !== undefined) {
              const pre = checkReady(c.reply, i.projectId, i.nonce);
              if (!pre.ok && pre.code === 'project') return fail('The confirmation in the new conversation names a different project.');
              i = await s.manager.verify(i.id, c.reply);
              if (i.state === 'rolled_back') return this.autoClosed(p, io, s, i, i.error ?? 'The confirmation was not accepted.');
              if (i.state === 'handoff_submitted') {
                const rejected = c.poll && { ...c.poll, hash: `rejected:${c.poll.hash}` };
                await set({ ...a, ...(rejected && { poll: rejected }) }, `auto: reply not accepted (${i.verifyAttempts})`);
                await io.event(p, 'warning', `The new coordinator's reply is not a valid confirmation: ${i.error ?? 'unknown problem'} (attempt ${i.verifyAttempts} of ${MAX_VERIFY_ATTEMPTS}). Nothing is typed; a later reply in that conversation is still read until the deadline.`);
              }
            } else if (!alreadyRejected && c.poll && JSON.stringify(c.poll) !== JSON.stringify(a.poll)) {
              await set({ ...a, poll: c.poll }, null);
            }
          }
          if (i.state === 'handoff_submitted') {
            if (overdue()) return fail(`No valid confirmation from the new coordinator within ${Math.round(t.replyTimeoutMs / 60_000)} minute(s).`);
            return t.pollMs;
          }
        }
        if (i.state !== 'verified') return hold('The rollover was continued by hand.');
        i = await s.manager.activate(i.id);
        if (i.state === 'activated') {
          await this.adoptIn(p, io);
          await set({ ...a, step: 'done' }, 'auto: activated');
          return undefined;
        }
        return this.autoClosed(p, io, s, i, i.error ?? 'The activation failed.');
      }
      default:
        return undefined;
    }
  }

  /** Reads the new chat tab; undefined when it cannot be read. */
  private async look(tabId: number | undefined): Promise<ChatInspection | undefined> {
    if (tabId === undefined || !this.d.chat) return undefined;
    return this.d.chat.inspect(tabId, 'chatgpt').catch(() => undefined);
  }

  /**
   * The handoff is in the new chat and ChatGPT gave it an address: the
   * manager's capture checks (an existing /c/ conversation used by no project),
   * then the same handoff fixed and recorded as sent. Each is a recorded
   * transition; a restart in between continues here.
   */
  private async autoCapture(p: LoopProject, io: LoopIo, s: RolloverScope, intent: RolloverIntent, a: AutoRolloverRecord, url: string): Promise<void> {
    if (s.local) await this.notOtherLoops(p, url);
    let i = intent;
    if (i.state === 'requested') i = await s.manager.captureConversation(i.id, url);
    else if (!sameConversation(i.newUrl, url)) throw new RolloverError('The new chat shows another conversation than the one captured for this rollover.');
    if (i.state === 'conversation_captured') i = await s.manager.prepareHandoff(i.id, a.master ?? '');
    if (i.handoff?.fingerprint !== a.fingerprint) throw new RolloverError('The handoff recorded for the new conversation is not the one that was sent.');
    if (i.state === 'handoff_prepared') i = await s.manager.recordSubmit(i.id, 'sent');
    const { stopped: _stopped, ...rest } = a;
    await s.manager.setAuto(i.id, { ...rest, step: 'captured' }, 'auto: successor captured');
    await io.event(p, 'info', 'The new ChatGPT conversation has its address, which is kept in this browser only. Waiting for the coordinator\'s confirmation (project ID and nonce).');
  }

  /** An unclear send: never retyped. The page is still read for the handoff's marker until the deadline, then it waits for the owner. */
  private async autoUnclear(p: LoopProject, io: LoopIo, s: RolloverScope, i: RolloverIntent, a: AutoRolloverRecord, why: string): Promise<number> {
    const stopped = `${why} It is never typed again automatically. If the new chat shows it, the extension continues; otherwise continue by hand (paste the new chat's link and the reply) or cancel the rollover.`;
    await s.manager.setAuto(i.id, { ...a, step: 'unclear', sentAt: a.sentAt ?? this.now(), stopped });
    await io.event(p, 'warning', `Automatic replacement on hold: ${stopped}`);
    return 0;
  }

  /** Rolls back; the previous coordinator stays active and the manual path stays available. */
  private async autoFail(p: LoopProject, io: LoopIo, s: RolloverScope, i: RolloverIntent, reason: string): Promise<undefined> {
    const clean = redactConversationUrls(reason).slice(0, 400);
    const out = await s.manager.rollback(i.id, `Automatic replacement stopped: ${clean}`);
    return this.autoClosed(p, io, s, out, clean);
  }

  private async autoClosed(p: LoopProject, io: LoopIo, s: RolloverScope, i: RolloverIntent, reason: string): Promise<undefined> {
    // A crash after the registry switched makes this an activation (RolloverManager.rollback reconciles it).
    if (i.state === 'activated') await this.adoptIn(p, io);
    await s.manager.setAuto(i.id, { ...i.auto!, step: 'done', ...(i.state !== 'activated' && { stopped: reason }) });
    if (i.state === 'rolled_back') {
      await io.event(p, 'error', `Automatic coordinator replacement rolled back: ${reason} The previous coordinator stays active. Replace it by hand (Start coordinator rollover) or approve a new automatic replacement.`);
    }
    return undefined;
  }

  /** Stops the automatic flow without rolling back: the owner continues by hand or cancels. */
  private async autoHold(p: LoopProject, io: LoopIo, s: RolloverScope, i: RolloverIntent, reason: string): Promise<undefined> {
    await s.manager.setAuto(i.id, { ...i.auto!, step: 'held', stopped: reason });
    await io.event(p, 'warning', `Automatic replacement on hold: ${reason} Nothing is typed again automatically. Continue by hand from the Coordinator rollover card, or cancel the rollover.`);
    return undefined;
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
      if (neverTyped(t)) {
        // Never typed anywhere: it goes to the new coordinator instead, with the same text and marker.
        t.url = active.conversationUrl;
        delete t.conversationKey;
        sealIntent(t);
        if (t.state === 'blocked' || t.state === 'failed') {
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
