import { AgentError, toActionError } from '../../shared/types/results';
import { createLogger } from '../../shared/logging/logger';
import type { ChatInspection } from '../../shared/types/messages';
import { DEFAULT_SESSION_TAB_PREFERENCES, planOpenSessions } from './SessionTabPlan';
import { loopSessionTabProjects } from './sessionTabs';
import type { ChatDriver } from './ChatDriver';
import type { PublicationVerifier } from './DriveVerifier';
import { deliveryGateProblem, evaluateWaveReceipts, freezeRoster, issueReceipt, lastFrozenWave, receiptGateMessage } from './deliveryGate';
import { checkRegister, reconciliationRecord, registerGateMessage, type RegisterReader } from './registerReconciliation';
import { claimedFiles, conversationConflict, redactConversationUrls, redactedConversationUrl } from './isolation';
import { deriveOps } from './opsView';
import { MAX_PUBLICATION_FOLLOWUPS, dispatchHold, observeInspection, observePublication, resetBlocked } from './capabilities';
import { acknowledge, intentProblem, mayTypeWithoutConfirmation, recordAttempt, sealIntent } from './dispatch';
import { checkLoopConversationUrl, driveFolderUrl, parseDriveFileId, parseDriveFolder, sameConversation } from './identity';
import type { LoopRepository } from './LoopRepository';
import {
  NEXT_MESSAGE,
  agentPrompt,
  correctionPrompt,
  initCorrectionPrompt,
  initPrompt,
  markerFor,
  parseCoordinatorReply,
  parseInitReply,
  parsePublicationReport,
  publicationFollowup,
} from './protocol';
import {
  LOOP_AGENTS,
  SESSION_LABEL,
  SESSION_PLATFORM,
  type AssignmentStatus,
  type ChatTurn,
  type LoopAgent,
  type LoopAssignment,
  type LoopCommand,
  type LoopCommandAck,
  type LoopConfig,
  type LoopConfigInput,
  type LoopEventLevel,
  type LoopProject,
  type LoopProjectDetail,
  type LoopProjectView,
  type LoopRound,
  type LoopSessionKey,
  type TurnKind,
  type TurnState,
} from './types';

const log = createLogger('research-loop');

export interface LoopTiming {
  /** A reply counts as finished after it has stopped changing for this long. */
  replyQuietMs: number;
  /** Delay between steps while a loop is running. */
  pollIntervalMs: number;
  /** First wait before re-checking Drive; doubles up to `verifyMaxIntervalMs`. */
  verifyIntervalMs: number;
  verifyMaxIntervalMs: number;
  /** Attempts to type a message before the turn is marked failed (nothing is sent by a failed attempt). */
  maxTypingAttempts: number;
  /** Automatic correction requests to the coordinator before asking the user. */
  maxCorrections: number;
}

export const DEFAULT_TIMING: LoopTiming = {
  replyQuietMs: 4_000,
  pollIntervalMs: 3_000,
  verifyIntervalMs: 20_000,
  verifyMaxIntervalMs: 5 * 60_000,
  maxTypingAttempts: 3,
  maxCorrections: 1,
};

export interface LoopEngineDeps {
  repo: LoopRepository;
  chat: ChatDriver;
  verifier: PublicationVerifier;
  emit?: (project: LoopProject) => void;
  /** Something needs the user (badge, notification). */
  notify?: (project: LoopProject, message: string) => void;
  /** Audit trail of every message typed into a conversation (text not recorded; `url` is redacted to origin + reference). */
  audit?: (entry: { projectId: string; session: LoopSessionKey; kind: TurnKind; url: string; outcome: 'success' | 'failure'; chars: number }) => Promise<void>;
  now?: () => number;
  newId?: () => string;
  timing?: Partial<LoopTiming>;
  /** Schedules the next automatic step (a timer in the worker; tests drive steps themselves). */
  schedule?: (delayMs: number) => void;
  /**
   * Session tabs (#66, see ./sessionTabs.ts). Navigation only: it never sends,
   * records a turn or starts the loop. Without it, save-time opening falls
   * back to the chat driver with the default preferences.
   */
  sessionTabs?: {
    /** Returns an owner-facing warning (never a URL), or undefined. */
    afterSave(projectId: string, projectChoice: boolean | undefined): Promise<string | undefined>;
    /** Re-points session tab associations after a conversation changed. */
    reconcile(): Promise<void>;
  };
  /** Read-only access to the master register (#38), when a project configures one. */
  register?: RegisterReader;
}

export const DEFAULT_VERIFICATION = { mode: 'metadata' as const, minChars: 200, publicationTimeoutMs: 30 * 60_000 };
const DEFAULT_RESEARCH_TIMEOUT = 90 * 60_000;
const DEFAULT_COORDINATOR_TIMEOUT = 10 * 60_000;
const RESTART_MESSAGE = 'The extension stopped while sending this message, and the conversation does not show it. It may or may not have been sent: confirm before it is sent again.';
const TERMINAL: LoopProject['status'][] = ['completed', 'stopped', 'failed'];
const TAB_WARNING = 'Configuration saved, but some session tabs could not be opened. Check permissions, sign-in and conversation mappings.';
const IN_FLIGHT: TurnState[] = ['submitting', 'submitted', 'uncertain'];

const fnv = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return `${h.toString(16)}:${s.length}`;
};
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
/** The page reports at most 500 characters of the last user message: compare what both have. */
const sameStart = (shown: string, sent: string) => {
  const a = norm(shown);
  const b = norm(sent);
  const n = Math.min(a.length, b.length, 400);
  return n > 0 && a.slice(0, n) === b.slice(0, n) && (a.length >= b.length || a.length >= 400);
};
const clampMinutes = (m: number | undefined, def: number, min: number, max: number) => (m === undefined || !Number.isFinite(m) ? def : Math.min(max, Math.max(min, m)) * 60_000);

/**
 * The continuous research loop (Milestone 7):
 *
 *   coordinator "Next" → assignments → Perplexity ∥ Gemini → each publishes to
 *   Drive → the extension verifies both documents → "Next" → … → complete.
 *
 * `advance()` takes one step from the stored state, so it is safe after any
 * change, on a timer, and after a browser or worker restart. Steps are
 * serialised per project. Every message is recorded before it is typed
 * (write-ahead) and carries a marker, so after a crash the page is checked
 * instead of the message being sent twice.
 */
export class ResearchLoopEngine {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly t: LoopTiming;

  constructor(private readonly d: LoopEngineDeps) {
    this.now = d.now ?? Date.now;
    this.newId = d.newId ?? (() => crypto.randomUUID());
    this.t = { ...DEFAULT_TIMING, ...d.timing };
  }

  /* ================================ configuration ================================ */

  async list(): Promise<LoopProject[]> {
    return this.d.repo.listProjects();
  }

  create(input: LoopConfigInput): Promise<LoopProject> {
    const t = this.now();
    const p: LoopProject = {
      id: this.newId(),
      config: buildConfig(undefined, input),
      status: 'draft',
      phase: 'configured',
      sessionChecks: {},
      tabs: {},
      corrections: 0,
      autoContinue: input.autoContinue ?? true,
      ...(input.autoOpenOnSave !== undefined && { autoOpenOnSave: input.autoOpenOnSave === true }),
      createdAt: t,
      updatedAt: t,
    };
    return this.locked(p.id, async () => {
      await this.assertIsolated(p.id, p.config);
      await this.save(p);
      await this.event(p, 'info', `Project "${p.config.projectName}" configured.`);
      await this.afterSaveTabs(p);
      return p;
    });
  }

  updateConfig(id: string, input: LoopConfigInput): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (p.status === 'running') throw new AgentError('INVALID_STATE', 'Pause the loop before changing its configuration.');
      if (p.status === 'completed') throw new AgentError('INVALID_STATE', 'This research is complete.');
      const next = buildConfig(p.config, input);
      await this.assertIsolated(id, next);
      const detail = (await this.d.repo.detail(id))!;
      // A message in flight belongs to its conversation: that conversation cannot be swapped underneath it.
      for (const key of ['coordinator', ...LOOP_AGENTS] as LoopSessionKey[]) {
        if (urlOf(p.config, key) === urlOf(next, key)) continue;
        if (detail.turns.some((t) => t.session === key && IN_FLIGHT.includes(t.state))) {
          throw new AgentError('INVALID_STATE', `A message to ${SESSION_LABEL[key]} is still outstanding. Resolve it before changing that conversation.`);
        }
        delete p.sessionChecks[key];
        delete p.tabs[key];
      }
      if (p.config.coordinatorUrl !== next.coordinatorUrl && p.initializedAt) {
        await this.event(p, 'warning', 'The coordinator conversation was changed. The new conversation has not been initialised; use "Initialize again" if it needs the setup message.');
      }
      p.config = next;
      if (input.autoContinue !== undefined) p.autoContinue = input.autoContinue;
      if (input.autoOpenOnSave !== undefined) p.autoOpenOnSave = input.autoOpenOnSave === true;
      delete p.blockedReason;
      await this.save(p);
      await this.event(p, 'info', 'Configuration updated.');
      await this.afterSaveTabs(p);
      return p;
    });
  }

  remove(id: string): Promise<true> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (p.status === 'running') throw new AgentError('INVALID_STATE', 'Stop the loop before deleting it.');
      await this.d.repo.deleteProject(id);
      return true as const;
    });
  }

  async view(id: string): Promise<LoopProjectView> {
    const detail = await this.d.repo.detail(id);
    if (!detail) throw new AgentError('NOT_FOUND', 'Research loop not found.');
    const round = detail.rounds.find((r) => r.id === detail.project.currentRoundId);
    const current = round ? detail.assignments.filter((a) => a.roundId === round.id) : [];
    const folderId = detail.project.config.driveFolderId;
    return {
      ...detail,
      nextAction: nextAction(detail),
      ops: deriveOps(detail, this.now()),
      drive: {
        ...(folderId && { folderId, folderUrl: driveFolderUrl(folderId) }),
        expected: current.length,
        verified: current.filter((a) => a.artifact).length,
        missing: current.filter((a) => !a.artifact).map((a) => a.expectedFile),
        verifiedTotal: detail.assignments.filter((a) => a.artifact).length,
      },
    };
  }

  /* ================================ user actions ================================ */

  /** Sends the one-time setup message to the coordinator. Again only with `reinitialize`. */
  initialize(id: string, opts: { reinitialize?: boolean } = {}): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (TERMINAL.includes(p.status)) throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      if (p.initializedAt && !opts.reinitialize) throw new AgentError('INVALID_STATE', 'This project is already initialised. Use "Initialize again" to send the setup message again.');
      if (p.phase === 'initializing' && p.pendingTurnId) throw new AgentError('INVALID_STATE', 'The setup message is already being handled.');
      if (p.currentRoundId && (await this.unresolved(p)).length) throw new AgentError('INVALID_STATE', 'Finish or stop the current round before initialising again.');
      await this.assertIsolated(p.id, p.config);
      const turn = await this.newTurn(p, 'coordinator', 'init', (m) => initPrompt(p.config, m), {});
      p.pendingTurnId = turn.id;
      p.phase = 'initializing';
      p.status = 'running';
      p.corrections = 0;
      delete p.proposed;
      delete p.blockedReason;
      await this.save(p);
      await this.event(p, 'info', opts.reinitialize ? 'Initialising again: sending the setup message to ChatGPT.' : 'Initialising: sending the one-time setup message to ChatGPT.', { session: 'coordinator' });
      return this.step(p);
    });
  }

  /** Accepts (or rejects) conversation URLs and the Drive folder proposed by the coordinator. */
  confirmConfig(id: string, accept: boolean): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (p.phase !== 'confirming_config' || !p.proposed) throw new AgentError('INVALID_STATE', 'There is nothing to confirm.');
      if (!accept) {
        delete p.proposed;
        p.phase = 'configured';
        p.status = 'draft';
        await this.save(p);
        await this.event(p, 'warning', 'The coordinator\'s proposed configuration was rejected. Enter the conversation URLs and folder yourself, then initialise again.');
        return p;
      }
      const prop = p.proposed;
      if (prop.perplexityUrl) p.config.agents.perplexity = { ...p.config.agents.perplexity, url: prop.perplexityUrl, urlSource: 'coordinator' };
      if (prop.geminiUrl) p.config.agents.gemini = { ...p.config.agents.gemini, url: prop.geminiUrl, urlSource: 'coordinator' };
      if (prop.driveFolderId) {
        p.config.driveFolderId = prop.driveFolderId;
        p.config.driveFolderSource = 'coordinator';
      }
      // AI-proposed conversations get the same isolation check as typed ones (#43); nothing is saved if it fails.
      await this.assertIsolated(p.id, p.config);
      delete p.proposed;
      await this.event(p, 'success', 'Configuration from the coordinator accepted.');
      await this.save(p);
      await this.d.sessionTabs?.reconcile().catch(() => undefined);
      return this.beginSessionCheck(p);
    });
  }

  /** Starts (or continues) the loop: checks sessions if needed, then asks the coordinator for assignments. */
  start(id: string): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (TERMINAL.includes(p.status)) throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      if (!p.initializedAt) throw new AgentError('INVALID_STATE', 'Initialise the project first.');
      await this.assertIsolated(p.id, p.config);
      p.status = 'running';
      delete p.blockedReason;
      p.autoRoundsStarted = 0;
      if (p.phase === 'ready' || p.phase === 'configured') {
        const round = p.currentRoundId ? await this.d.repo.getRound(p.currentRoundId) : undefined;
        if (!round || round.state === 'completed') await this.newRound(p);
      }
      await this.save(p);
      await this.event(p, 'info', 'Research loop running.');
      return this.step(p);
    });
  }

  pause(id: string): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (p.status !== 'running' && p.status !== 'awaiting_user') throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      p.status = 'paused';
      await this.save(p);
      await this.event(p, 'info', 'Paused. Nothing new is sent until you resume; research already running on the platforms continues there.');
      return p;
    });
  }

  resume(id: string): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (p.status !== 'paused' && p.status !== 'awaiting_user') throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      await this.assertIsolated(p.id, p.config);
      p.status = p.phase === 'confirming_config' ? 'awaiting_user' : 'running';
      delete p.blockedReason;
      // Blocked turns (sign-in, CAPTCHA, changed conversation) are checked again from where they stopped.
      resetBlocked(p, this.now());
      await this.unblockAll(p);
      await this.save(p);
      await this.event(p, 'info', 'Resumed.');
      return this.step(p);
    });
  }

  stop(id: string): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (TERMINAL.includes(p.status)) throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      p.status = 'stopped';
      const round = p.currentRoundId ? await this.d.repo.getRound(p.currentRoundId) : undefined;
      if (round && round.state !== 'completed' && round.state !== 'final') {
        round.state = 'stopped';
        round.finishedAt = this.now();
        await this.d.repo.putRound(round);
      }
      await this.save(p);
      const open = await this.unresolved(p);
      await this.event(p, 'warning', `Stopped by you.${open.length ? ` ${open.length} assignment(s) were not finished; their history is kept.` : ''}`);
      return p;
    });
  }

  /** Asks the coordinator for the next assignments now. Only when no round is open. */
  requestNext(id: string): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (TERMINAL.includes(p.status)) throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      if (!p.initializedAt) throw new AgentError('INVALID_STATE', 'Initialise the project first.');
      const open = await this.unresolved(p);
      if (open.length) throw new AgentError('INVALID_STATE', `Not yet: ${open.map((a) => `${SESSION_LABEL[a.agent]} (${a.researchId})`).join(', ')} still ${open.length === 1 ? 'has' : 'have'} no verified document.`);
      const round = p.currentRoundId ? await this.d.repo.getRound(p.currentRoundId) : undefined;
      if (round && round.state !== 'completed') throw new AgentError('INVALID_STATE', 'The coordinator has already been asked; wait for its reply.');
      const gate = await this.deliveryGate(p);
      if (gate) throw new AgentError('INVALID_STATE', gate);
      await this.newRound(p);
      // The owner asked: the continuous-mode budget starts again from this round.
      p.autoRoundsStarted = 0;
      p.status = 'running';
      delete p.blockedReason;
      await this.save(p);
      return this.step(p);
    });
  }

  /**
   * Retries the coordinator: asks again after an unusable reply, keeps waiting
   * after a timeout, or checks the page again after a sign-in problem. A message
   * that may have been sent is sent again only with `confirmDuplicate`.
   */
  retryCoordinator(id: string, opts: { confirmDuplicate?: boolean } = {}): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      const turn = await this.coordinatorTurn(p);
      if (!turn) throw new AgentError('INVALID_STATE', 'The coordinator has nothing to retry.');
      if (turn.state === 'replied') {
        if (!turn.error) throw new AgentError('INVALID_STATE', 'The coordinator has nothing to retry.');
        p.corrections = 0;
        await this.askCorrection(p, turn, turn.error);
      } else {
        const next = await this.retryTurn(p, turn, opts.confirmDuplicate === true);
        if (next !== turn) {
          if (turn.roundId) {
            const round = (await this.d.repo.getRound(turn.roundId))!;
            round.turnIds.push(next.id);
            await this.d.repo.putRound(round);
          } else p.pendingTurnId = next.id;
        }
      }
      if (p.status === 'awaiting_user' || (p.status === 'paused' && p.blockedReason)) p.status = 'running';
      delete p.blockedReason;
      await this.save(p);
      await this.event(p, 'info', 'Retrying the coordinator.', { session: 'coordinator' });
      return this.step(p);
    });
  }

  /**
   * Retries an agent's current assignment: resumes monitoring after a timeout or
   * a sign-in problem, types the prompt again when it was never sent, or checks
   * Drive again once the research is in. A message that may have been sent, or
   * that was answered with an error, is sent again only with `confirmDuplicate`.
   */
  retryAgent(projectId: string, agent: LoopAgent, opts: { confirmDuplicate?: boolean } = {}): Promise<LoopProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      const a = (await this.unresolved(p)).filter((x) => x.agent === agent).sort((x, y) => x.createdAt - y.createdAt || x.order - y.order)[0];
      if (!a) throw new AgentError('INVALID_STATE', `${SESSION_LABEL[agent]} has nothing to retry.`);
      // The owner acted on this agent: its blocked capabilities are checked again (#41).
      resetBlocked(p, this.now(), agent);
      const turn = await this.d.repo.getTurn(a.turnIds.at(-1)!);
      if (!turn) throw new AgentError('NOT_FOUND', 'Message not found.');
      if (turn.state === 'replied') {
        // The research reply is in: retry means checking Drive again now.
        a.verification.nextAt = this.now();
        a.verification.startedAt = this.now();
        a.status = a.report && a.report.status !== 'failed' ? 'publication_reported' : 'waiting_for_publication';
        delete a.error;
      } else {
        const next = await this.retryTurn(p, turn, opts.confirmDuplicate === true);
        if (next !== turn) a.turnIds.push(next.id);
        delete a.error;
        a.status = next.state === 'submitted' ? 'research_in_progress' : 'prompt_prepared';
      }
      a.updatedAt = this.now();
      await this.d.repo.putAssignment(a);
      if (p.status === 'awaiting_user') p.status = 'running';
      await this.save(p);
      await this.event(p, 'info', `Retrying ${SESSION_LABEL[agent]} (${a.researchId}).`, { session: agent, assignmentId: a.id });
      return this.step(p);
    });
  }

  /** Puts a stuck turn back to work. Returns the turn to continue with (a new one for a deliberate resend). */
  private async retryTurn(p: LoopProject, turn: ChatTurn, confirmDuplicate: boolean): Promise<ChatTurn> {
    const who = SESSION_LABEL[turn.session];
    switch (turn.state) {
      case 'blocked':
        turn.state = turn.submittedAt ? 'submitted' : 'pending';
        break;
      case 'timed_out':
        turn.state = 'submitted';
        break;
      case 'failed':
        if (!turn.submittedAt) {
          turn.state = 'pending';
          turn.attempts = 0;
          break;
        }
        if (!confirmDuplicate) throw new AgentError('INVALID_STATE', `${who} received this message and answered with an error. Confirm to send it again.`);
        return this.resend(p, turn);
      case 'uncertain':
        if (!confirmDuplicate) throw new AgentError('INVALID_STATE', `${who} may already have received this message. Check the conversation, then confirm to send it again or mark it as sent.`);
        recordAttempt(turn, 'user_resend', this.now());
        turn.state = 'pending';
        turn.attempts = 0;
        break;
      default:
        throw new AgentError('INVALID_STATE', `The message to ${who} is ${turn.state.replace('_', ' ')}; there is nothing to retry.`);
    }
    if (turn.state === 'submitted') turn.deadline = this.now() + this.timeoutFor(p, turn);
    delete turn.error;
    delete turn.blockKind;
    turn.updatedAt = this.now();
    await this.d.repo.putTurn(turn);
    return turn;
  }

  /** The same message again, on purpose, as a new turn with a fresh marker so it can be told apart. */
  private async resend(p: LoopProject, prev: ChatTurn): Promise<ChatTurn> {
    const turn = await this.newTurn(p, prev.session, prev.kind, (m) => (prev.marker && m ? prev.text.split(prev.marker).join(m) : prev.text), {
      ...(prev.roundId && { roundId: prev.roundId }),
      ...(prev.assignmentId && { assignmentId: prev.assignmentId }),
      key: `${prev.id}:resend`,
      ...(!prev.marker && { noMarker: true }),
    });
    recordAttempt(prev, 'user_resend', this.now(), `continued as ${turn.id}`);
    prev.updatedAt = this.now();
    await this.d.repo.putTurn(prev);
    await this.event(p, 'warning', `Sending the message to ${SESSION_LABEL[prev.session]} again, as you confirmed.`, { session: prev.session });
    return turn;
  }

  /** The user checked the conversation: an uncertain message was (or was not) sent. */
  resolveUncertain(turnId: string, sent: boolean): Promise<LoopProject> {
    return this.lockedTurn(turnId, async (p, turn) => {
      if (turn.state !== 'uncertain') throw new AgentError('INVALID_STATE', 'This message is not waiting for confirmation.');
      recordAttempt(turn, sent ? 'user_sent' : 'user_not_sent', this.now());
      if (sent) {
        acknowledge(turn, 'user_confirmed', this.now());
        turn.state = 'submitted';
        turn.submittedAt ??= this.now();
        turn.deadline = this.now() + this.timeoutFor(p, turn);
      } else {
        turn.state = 'pending';
        turn.attempts = 0;
      }
      delete turn.error;
      turn.updatedAt = this.now();
      await this.d.repo.putTurn(turn);
      await this.syncAssignment(turn);
      await this.event(p, 'info', sent ? `You confirmed the message to ${SESSION_LABEL[turn.session]} was sent; waiting for the reply.` : `You confirmed the message to ${SESSION_LABEL[turn.session]} was not sent; it will be sent.`, { session: turn.session });
      if (p.status === 'awaiting_user') p.status = 'running';
      await this.save(p);
      return this.step(p);
    });
  }

  /** Sends the agent a follow-up asking it to publish and report (after a missing document). */
  requestPublication(assignmentId: string): Promise<LoopProject> {
    return this.lockedAssignment(assignmentId, async (p, a) => {
      if (a.artifact) throw new AgentError('INVALID_STATE', 'This document is already verified.');
      const last = await this.d.repo.getTurn(a.turnIds.at(-1)!);
      if (!last || last.state !== 'replied') throw new AgentError('INVALID_STATE', `Wait for ${SESSION_LABEL[a.agent]} to finish before asking it to publish.`);
      // Bounded remediation (#41): a few short follow-ups for the same assignment, then only the owner acts.
      const asked = (await Promise.all(a.turnIds.map((id) => this.d.repo.getTurn(id)))).filter((t) => t?.kind === 'publication_followup').length;
      if (asked >= MAX_PUBLICATION_FOLLOWUPS) {
        throw new AgentError('INVALID_STATE', `${SESSION_LABEL[a.agent]} was already asked ${asked} times to publish ${a.researchId}. Check its Drive access yourself, then confirm the document or stop the round; it is not asked again automatically.`);
      }
      const turn = await this.newTurn(p, a.agent, 'publication_followup', (m) => publicationFollowup(a, m, a.verification.lastMessage ?? 'the document was not found.'), { roundId: a.roundId, assignmentId: a.id, key: `${a.idempotencyKey}:pub:${a.turnIds.length}` });
      a.turnIds.push(turn.id);
      a.status = 'prompt_prepared';
      a.updatedAt = this.now();
      await this.d.repo.putAssignment(a);
      if (p.status === 'awaiting_user') p.status = 'running';
      await this.save(p);
      await this.event(p, 'info', `Asking ${SESSION_LABEL[a.agent]} to publish ${a.researchId}.`, { session: a.agent, assignmentId: a.id });
      return this.step(p);
    });
  }

  /** Checks Drive now for every assignment still waiting for its document. */
  verifyNow(id: string): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      for (const a of await this.unresolved(p)) {
        if (a.status === 'waiting_for_publication' || a.status === 'publication_reported' || (a.status === 'timed_out' && a.researchDoneAt)) {
          a.verification.nextAt = this.now();
          if (a.status === 'timed_out') {
            a.status = a.report ? 'publication_reported' : 'waiting_for_publication';
            a.verification.startedAt = this.now();
          }
          await this.d.repo.putAssignment(a);
        }
      }
      if (p.status === 'awaiting_user' && p.blockedReason) {
        p.status = 'running';
        delete p.blockedReason;
      }
      await this.save(p);
      if (p.status !== 'running') {
        // Checking Drive sends nothing, so it is allowed while paused.
        await this.verifyPending(p, true);
        return this.project(id);
      }
      return this.step(p);
    });
  }

  /**
   * Fallback when the extension cannot read the document (another account's
   * Drive, an integration-owned file): the user opened it and confirms it.
   * Recorded as user-attested, never as an API verification.
   */
  attestPublication(assignmentId: string, url: string): Promise<LoopProject> {
    return this.lockedAssignment(assignmentId, async (p, a) => {
      if (a.artifact) throw new AgentError('INVALID_STATE', 'This document is already verified.');
      const last = await this.d.repo.getTurn(a.turnIds.at(-1)!);
      if (!last || last.state !== 'replied') throw new AgentError('INVALID_STATE', `${SESSION_LABEL[a.agent]} has not finished yet.`);
      const fileId = parseDriveFileId(url);
      if (!fileId) throw new AgentError('INVALID_ACTION', 'Paste the Google Docs or Drive link of the document.');
      const detail = (await this.d.repo.detail(p.id))!;
      if (detail.assignments.some((x) => x.id !== a.id && x.artifact?.fileId === fileId)) throw new AgentError('INVALID_ACTION', 'That document already counts for another assignment.');
      a.artifact = { fileId, name: a.expectedFile, mimeType: '', webViewLink: `https://drive.google.com/file/d/${fileId}/view`, modifiedTime: '', method: 'user_attested', content: 'not_checked', verifiedAt: this.now() };
      // Recorded as an owner-attested receipt: projects that require independent verification still block on it (#8).
      a.receipt = issueReceipt(a, a.artifact, a.submittedAt ?? a.createdAt, this.now());
      this.complete(a);
      await this.d.repo.putAssignment(a);
      await this.event(p, 'warning', `You confirmed ${SESSION_LABEL[a.agent]}'s document for ${a.researchId} yourself (not checked by the extension).`, { session: a.agent, assignmentId: a.id });
      if (p.status === 'awaiting_user') p.status = 'running';
      await this.save(p);
      return this.step(p);
    });
  }

  /** Save-time navigation only: never initialises, submits, records a turn or starts research. */
  private async afterSaveTabs(p: LoopProject): Promise<void> {
    if (this.d.sessionTabs) {
      try {
        const warning = await this.d.sessionTabs.afterSave(p.id, p.autoOpenOnSave);
        if (warning) p.tabOpenWarning = warning;
        else delete p.tabOpenWarning;
      } catch {
        p.tabOpenWarning = TAB_WARNING;
      }
      await this.save(p);
      return;
    }
    if (p.autoOpenOnSave) await this.openConfiguredTabs(p);
  }

  /** Fallback without a session tab service: opens this project's enabled sessions through the chat driver. */
  private async openConfiguredTabs(p: LoopProject): Promise<void> {
    try {
      const plan = planOpenSessions({
        projects: loopSessionTabProjects(await this.d.repo.listProjects()),
        scope: { kind: 'project', projectId: p.id },
        existingTabs: [],
        preferences: DEFAULT_SESSION_TAB_PREFERENCES,
        trigger: 'save',
      });
      if (!plan.ok || plan.requiresConfirmation) throw new Error('Session tab preflight failed.');
      for (const action of plan.actions) {
        if (action.kind !== 'open') continue;
        const key = action.sessionId as LoopSessionKey;
        p.tabs[key] = await this.d.chat.open(action.url, p.tabs[key]);
        await this.save(p);
      }
      delete p.tabOpenWarning;
    } catch {
      // Configuration was already saved. Never report a failed save or leak URLs.
      p.tabOpenWarning = TAB_WARNING;
    }
    await this.save(p);
  }

  /** Opens a session's conversation for the user, in the loop's tab. */
  async openSession(id: string, session: LoopSessionKey): Promise<number> {
    const p = await this.project(id);
    const url = urlOf(p.config, session);
    if (!url) throw new AgentError('INVALID_STATE', `No ${SESSION_LABEL[session]} conversation is configured.`);
    return this.d.chat.show(url, p.tabs[session]);
  }

  /** Refuses a configuration that shares a conversation with another unfinished project (#43). */
  private async assertIsolated(id: string, config: LoopConfig): Promise<void> {
    const conflict = conversationConflict(id, config, await this.d.repo.listProjects());
    if (conflict) throw new AgentError('INVALID_STATE', conflict.message, false, { session: conflict.session });
  }

  /* ================================ operations (#40) ================================ */

  /**
   * One owner command with an acknowledgment. `expectedStatus` guards against
   * acting on a stale view: the command is refused when the project is no
   * longer in the status the owner saw.
   */
  async command(cmd: LoopCommand): Promise<LoopCommandAck> {
    const before = await this.project(cmd.projectId);
    if (cmd.expectedStatus && before.status !== cmd.expectedStatus) {
      throw new AgentError('INVALID_STATE', `The loop is now ${before.status}, not ${cmd.expectedStatus}. Refresh before acting.`, false, { status: before.status });
    }
    let project: LoopProject;
    switch (cmd.action) {
      case 'start':
        project = await this.start(cmd.projectId);
        break;
      case 'pause':
        project = await this.pause(cmd.projectId);
        break;
      case 'resume':
        project = await this.resume(cmd.projectId);
        break;
      case 'stop':
        project = await this.stop(cmd.projectId);
        break;
      case 'one_wave':
      case 'continuous':
        project = await this.setMode(cmd.projectId, cmd.action, cmd.limit);
        break;
      default:
        throw new AgentError('INVALID_ACTION', 'Unknown loop command.');
    }
    return { projectId: cmd.projectId, action: cmd.action, at: this.now(), before: before.status, after: project.status, project };
  }

  /** One wave per Start, or continuous with a bound on automatically started rounds. */
  private setMode(id: string, mode: 'one_wave' | 'continuous', limit?: number): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (TERMINAL.includes(p.status)) throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      if (mode === 'one_wave') {
        p.autoContinue = false;
        delete p.autoContinueLimit;
      } else {
        const n = limit ?? 10;
        if (!Number.isInteger(n) || n < 1 || n > 100) throw new AgentError('INVALID_ACTION', 'Continuous mode needs a limit of 1 to 100 rounds.');
        p.autoContinue = true;
        p.autoContinueLimit = n;
      }
      p.autoRoundsStarted = 0;
      await this.save(p);
      await this.event(p, 'info', mode === 'one_wave' ? 'One wave at a time: each round waits for you.' : `Continuous mode: up to ${p.autoContinueLimit} round(s) start automatically.`);
      return p;
    });
  }

  /** Stops every unfinished loop at once. Nothing new is sent; work already on the platforms continues there. */
  async emergencyStopAll(): Promise<{ stopped: string[]; failed: { id: string; error: string }[] }> {
    const stopped: string[] = [];
    const failed: { id: string; error: string }[] = [];
    for (const p of await this.d.repo.listProjects()) {
      if (TERMINAL.includes(p.status)) continue;
      try {
        const done = await this.stop(p.id);
        await this.event(done, 'error', 'Emergency stop: every research loop was stopped by the owner.');
        stopped.push(p.id);
      } catch (e) {
        failed.push({ id: p.id, error: toActionError(e).message });
      }
    }
    return { stopped, failed };
  }

  /* ================================ driving ================================ */

  /** One step for every running project (timer, alarm, startup). */
  async tick(): Promise<void> {
    for (const p of await this.d.repo.listProjects()) {
      if (p.status !== 'running') continue;
      await this.advance(p.id).catch((e: unknown) => log.warn('loop step failed', { project: p.id, error: redactConversationUrls(toActionError(e).message) }));
    }
  }

  /** After a restart: running loops continue from their stored state. Interrupted sends are checked on the page. */
  async recover(): Promise<void> {
    const stuck = await this.d.repo.listTurnsByState('submitting');
    if (stuck.length) log.info('loop recovery: messages interrupted while sending', { count: stuck.length });
    await this.tick();
  }

  advance(id: string): Promise<LoopProject> {
    return this.locked(id, async () => this.step(await this.project(id)));
  }

  private async step(p: LoopProject): Promise<LoopProject> {
    if (p.status !== 'running') return p;
    try {
      switch (p.phase) {
        case 'initializing':
          await this.stepInit(p);
          break;
        case 'checking_sessions':
          await this.checkSessions(p);
          break;
        case 'requesting_next':
          await this.stepCoordinator(p);
          break;
        case 'researching':
          await this.stepResearch(p);
          break;
        default:
          break;
      }
    } catch (e) {
      const err = toActionError(e);
      log.warn('loop step error', { project: p.id, error: redactConversationUrls(err.message) });
      await this.block(p, `Unexpected problem: ${err.message}`);
    }
    if (p.status === 'running') this.d.schedule?.(this.t.pollIntervalMs);
    return p;
  }

  /* ---------------------------- initialisation ---------------------------- */

  private async stepInit(p: LoopProject): Promise<void> {
    const turn = p.pendingTurnId ? await this.d.repo.getTurn(p.pendingTurnId) : undefined;
    if (!turn) return this.block(p, 'The setup message is missing; initialise again.');
    await this.stepTurn(p, turn);
    if (turn.state === 'blocked' || turn.state === 'uncertain' || turn.state === 'failed' || turn.state === 'timed_out') return this.coordinatorProblem(p, turn);
    if (turn.state !== 'replied' || turn.error) return;
    const parsed = parseInitReply(turn.reply ?? '');
    if (!parsed.ok) {
      turn.error = parsed.error;
      await this.d.repo.putTurn(turn);
      return this.correctOrBlock(p, turn, parsed.error, true);
    }
    const c = parsed.config;
    const cfg = p.config;
    if (!cfg.description && c.description) cfg.description = c.description;
    for (const a of LOOP_AGENTS) if (c.roles[a] && cfg.agents[a].role === defaultRole(a)) cfg.agents[a].role = c.roles[a]!;
    if (c.documentFormat) cfg.documentFormat = c.documentFormat;
    if (c.workflowInstructions) cfg.workflowInstructions = c.workflowInstructions;
    if (c.completionCriteria) cfg.completionCriteria = c.completionCriteria;
    const warnings = [...parsed.warnings];
    const proposed: NonNullable<LoopProject['proposed']> = { warnings };
    // Values the user typed always win. New values from the coordinator wait for the user's confirmation.
    for (const [agent, url] of [
      ['perplexity', c.perplexityUrl],
      ['gemini', c.geminiUrl],
    ] as const) {
      const current = cfg.agents[agent];
      if (!url || !current.enabled) continue;
      if (current.url && current.urlSource === 'user') {
        if (!sameConversation(current.url, url)) warnings.push(`The coordinator proposed another ${SESSION_LABEL[agent]} conversation (${url}); your configured one is kept.`);
      } else if (!current.url || !sameConversation(current.url, url)) {
        proposed[agent === 'perplexity' ? 'perplexityUrl' : 'geminiUrl'] = url;
      }
    }
    if (c.driveFolderId) {
      if (cfg.driveFolderId && cfg.driveFolderSource === 'user') {
        if (cfg.driveFolderId !== c.driveFolderId) warnings.push('The coordinator proposed another Drive folder; your configured folder is kept.');
      } else if (cfg.driveFolderId !== c.driveFolderId) proposed.driveFolderId = c.driveFolderId;
    }
    for (const w of warnings) await this.event(p, 'warning', w, { session: 'coordinator' });
    p.initializedAt = this.now();
    delete p.pendingTurnId;
    p.corrections = 0;
    await this.event(p, 'success', 'The coordinator answered the setup message; configuration saved.', { session: 'coordinator' });
    if (proposed.perplexityUrl || proposed.geminiUrl || proposed.driveFolderId) {
      p.proposed = proposed;
      p.phase = 'confirming_config';
      p.status = 'awaiting_user';
      p.blockedReason = 'Confirm the conversations and Drive folder the coordinator provided.';
      await this.save(p);
      this.d.notify?.(p, p.blockedReason);
      return;
    }
    await this.beginSessionCheck(p);
  }

  private async beginSessionCheck(p: LoopProject): Promise<LoopProject> {
    p.phase = 'checking_sessions';
    p.status = 'running';
    delete p.blockedReason;
    await this.save(p);
    // The check opens tabs, so it runs on the next step rather than inside the user's request.
    this.d.schedule?.(0);
    return p;
  }

  /** Opens each conversation, confirms it is the configured one and usable, and checks the Drive folder. */
  private async checkSessions(p: LoopProject): Promise<void> {
    const problems: string[] = [];
    for (const key of ['coordinator', ...LOOP_AGENTS] as LoopSessionKey[]) {
      if (key !== 'coordinator' && !p.config.agents[key].enabled) continue;
      const url = urlOf(p.config, key);
      if (!url) {
        problems.push(`No ${SESSION_LABEL[key]} conversation is configured.`);
        p.sessionChecks[key] = { ok: false, at: this.now(), message: 'Not configured.' };
        continue;
      }
      const r = await this.probe(p, key, url);
      p.sessionChecks[key] = { ok: !r.problem, at: this.now(), message: r.problem ?? 'Connected.', url };
      if (r.problem) problems.push(`${SESSION_LABEL[key]}: ${r.problem}`);
    }
    if (!p.config.driveFolderId) problems.push('No Google Drive folder is configured.');
    else {
      const f = await this.d.verifier.checkFolder(p.config.driveFolderId);
      if (!f.ok) problems.push(`Google Drive: ${f.message}`);
      else await this.event(p, 'info', `Google Drive folder "${f.name}" is accessible.`);
    }
    if (problems.length) return this.block(p, problems.join(' '));
    p.phase = 'ready';
    await this.save(p);
    await this.event(p, 'success', 'All sessions are accessible.');
    if (p.autoContinue) {
      await this.newRound(p);
      await this.save(p);
    } else p.status = 'awaiting_user';
    await this.save(p);
  }

  private async probe(p: LoopProject, key: LoopSessionKey, url: string): Promise<{ problem?: string; inspection?: ChatInspection; tabId?: number }> {
    try {
      const tabId = await this.d.chat.open(url, p.tabs[key]);
      p.tabs[key] = tabId;
      const ins = await this.d.chat.inspect(tabId, SESSION_PLATFORM[key]);
      if (!sameConversation(ins.url, url)) return { problem: `The tab shows ${ins.url}, not the configured conversation.` };
      if (ins.blocker) return { problem: ins.blocker.message };
      if (!ins.composer.found) return { problem: 'The message box was not found (is the page fully loaded and signed in?).' };
      return { inspection: ins, tabId };
    } catch (e) {
      return { problem: describeBrowserError(e) };
    }
  }

  /* ---------------------------- coordinator ---------------------------- */

  private async newRound(p: LoopProject): Promise<void> {
    const detail = (await this.d.repo.detail(p.id))!;
    const round: LoopRound = { id: this.newId(), projectId: p.id, seq: detail.rounds.length + 1, state: 'requesting', turnIds: [], warnings: [], startedAt: this.now() };
    const turn = await this.newTurn(p, 'coordinator', 'next', NEXT_MESSAGE, { roundId: round.id, noMarker: true });
    round.turnIds.push(turn.id);
    await this.d.repo.putRound(round);
    p.currentRoundId = round.id;
    p.phase = 'requesting_next';
    p.corrections = 0;
    await this.event(p, 'info', `Requesting the next assignments from ChatGPT ("${NEXT_MESSAGE}").`, { session: 'coordinator', roundId: round.id });
  }

  private async coordinatorTurn(p: LoopProject): Promise<ChatTurn | undefined> {
    if (p.phase === 'initializing' && p.pendingTurnId) return this.d.repo.getTurn(p.pendingTurnId);
    const round = p.currentRoundId ? await this.d.repo.getRound(p.currentRoundId) : undefined;
    return round?.turnIds.length ? this.d.repo.getTurn(round.turnIds.at(-1)!) : undefined;
  }

  private async stepCoordinator(p: LoopProject): Promise<void> {
    const round = p.currentRoundId ? await this.d.repo.getRound(p.currentRoundId) : undefined;
    if (!round) return this.block(p, 'The current round is missing.');
    const turn = await this.d.repo.getTurn(round.turnIds.at(-1)!);
    if (!turn) return this.block(p, 'The coordinator message is missing.');
    // The barrier, checked again at the last moment: "Next" never goes out while documents are unverified.
    if (turn.kind === 'next' && turn.state === 'pending') {
      const open = (await this.unresolved(p)).filter((a) => a.roundId !== round.id);
      if (open.length) return this.block(p, `"${NEXT_MESSAGE}" was not sent: ${open.length} earlier assignment(s) have no verified document.`);
      // Delivery gate (#8): the last wave's receipts and the master register, checked before anything is typed.
      const gate = await this.deliveryGate(p, round.id);
      if (gate) return this.block(p, gate);
    }
    await this.stepTurn(p, turn);
    if (turn.state === 'blocked' || turn.state === 'uncertain' || turn.state === 'failed' || turn.state === 'timed_out') return this.coordinatorProblem(p, turn);
    if (turn.state !== 'replied' || turn.error) return;

    const detail = (await this.d.repo.detail(p.id))!;
    const parsed = parseCoordinatorReply(turn.reply ?? '', {
      config: p.config,
      usedResearchIds: [...new Set(detail.assignments.map((a) => a.researchId))],
      lastRound: Math.max(0, ...detail.assignments.map((a) => a.round)),
    });
    for (const w of parsed.warnings) await this.event(p, 'warning', `Coordinator reply: ${w}`, { session: 'coordinator', roundId: round.id });
    if (parsed.kind === 'invalid') {
      turn.error = parsed.error;
      await this.d.repo.putTurn(turn);
      round.state = 'rejected';
      round.error = parsed.error;
      await this.d.repo.putRound(round);
      return this.correctOrBlock(p, turn, parsed.error, false);
    }
    round.coordinatorReply = turn.reply!;
    round.warnings = parsed.warnings;
    delete round.error;
    if (parsed.kind === 'complete') {
      const open = detail.assignments.filter((a) => a.status !== 'completed');
      if (open.length) {
        // Not reachable through the barrier, but never discard outstanding work silently.
        p.completion = { at: this.now(), summary: parsed.summary, deliverables: parsed.deliverables, flagged: `The coordinator declared the research complete while ${open.length} assignment(s) were unresolved.` };
        round.state = 'rejected';
        await this.d.repo.putRound(round);
        return this.block(p, p.completion.flagged!);
      }
      round.state = 'final';
      round.finishedAt = this.now();
      await this.d.repo.putRound(round);
      p.completion = { at: this.now(), summary: parsed.summary, deliverables: parsed.deliverables };
      p.status = 'completed';
      p.phase = 'completed';
      await this.save(p);
      const docs = detail.assignments.filter((a) => a.artifact).length;
      await this.event(p, 'success', `ChatGPT declared the research complete. ${detail.rounds.length - 1} round(s), ${docs} verified document(s).`, { session: 'coordinator', roundId: round.id });
      this.d.notify?.(p, 'Research complete.');
      return;
    }
    // A delegation: record every assignment (and its exact prompt) before anything is typed.
    round.researchId = parsed.researchId;
    round.round = parsed.round;
    round.state = 'dispatching';
    await this.d.repo.putRound(round);
    let order = 0;
    const dispatched: LoopAssignment[] = [];
    for (const pa of parsed.assignments) {
      const a: LoopAssignment = {
        id: this.newId(),
        projectId: p.id,
        roundId: round.id,
        agent: pa.agent,
        order: order++,
        researchId: pa.researchId,
        round: pa.round,
        objective: pa.objective,
        prompt: pa.prompt,
        deliverables: pa.deliverables,
        driveFolderId: pa.driveFolderId,
        expectedFile: pa.expectedFile,
        completionRequirements: pa.completionRequirements,
        idempotencyKey: `${p.id}:${pa.researchId}:${pa.agent}:${pa.expectedFile.toLowerCase()}`,
        status: 'prompt_prepared',
        turnIds: [],
        verification: { attempts: 0 },
        createdAt: this.now(),
        updatedAt: this.now(),
      };
      const turn2 = await this.newTurn(p, pa.agent, 'research', (m) => agentPrompt({ ...pa, role: p.config.agents[pa.agent].role, ...(p.config.documentFormat && { documentFormat: p.config.documentFormat }) }, m), { roundId: round.id, assignmentId: a.id, key: a.idempotencyKey });
      a.turnIds.push(turn2.id);
      await this.d.repo.putAssignment(a);
      dispatched.push(a);
    }
    // Frozen required roster (#8): recorded before any prompt is typed; later config changes do not alter what this wave owes.
    round.roster = freezeRoster(p.config, dispatched, this.now());
    await this.d.repo.putRound(round);
    p.phase = 'researching';
    p.corrections = 0;
    await this.save(p);
    const summary = LOOP_AGENTS.map((ag) => `${SESSION_LABEL[ag]} ${parsed.assignments.filter((x) => x.agent === ag).length}`).join(', ');
    await this.event(p, 'success', `Round ${parsed.round} (${parsed.researchId}): ${parsed.assignments.length} assignment(s) — ${summary}.`, { session: 'coordinator', roundId: round.id });
    await this.stepResearch(p);
  }

  private async correctOrBlock(p: LoopProject, turn: ChatTurn, error: string, init: boolean): Promise<void> {
    await this.event(p, 'warning', `The coordinator's reply could not be used: ${error}`, { session: 'coordinator' });
    if (p.corrections >= this.t.maxCorrections) return this.block(p, `The coordinator's reply could not be used: ${error} Nothing was dispatched. Use "Ask coordinator again", or correct it in the ChatGPT conversation.`);
    await this.askCorrection(p, turn, error, init);
    await this.save(p);
  }

  private async askCorrection(p: LoopProject, after: ChatTurn, error: string, init = after.kind === 'init' || (after.kind === 'correction' && !after.roundId)): Promise<void> {
    p.corrections += 1;
    const turn = await this.newTurn(p, 'coordinator', 'correction', (m) => (init ? initCorrectionPrompt(error, m) : correctionPrompt(error, m)), { ...(after.roundId && { roundId: after.roundId }), key: `${after.id}:fix` });
    if (after.roundId) {
      const round = (await this.d.repo.getRound(after.roundId))!;
      round.turnIds.push(turn.id);
      round.state = 'requesting';
      await this.d.repo.putRound(round);
    } else {
      p.pendingTurnId = turn.id;
    }
    await this.event(p, 'info', 'Asked the coordinator for a corrected, structured reply.', { session: 'coordinator' });
  }

  private async coordinatorProblem(p: LoopProject, turn: ChatTurn): Promise<void> {
    const message = turn.error ?? `The message to ChatGPT is ${turn.state}.`;
    // E: a coordinator that is no longer the configured conversation pauses the loop until the user checks it.
    if (turn.state === 'blocked' && turn.blockKind === 'conversation') {
      p.status = 'paused';
      p.blockedReason = message;
      await this.save(p);
      await this.event(p, 'error', `${message} The loop is paused: open the coordinator conversation, check it, then resume.`, { session: 'coordinator' });
      this.d.notify?.(p, message);
      return;
    }
    return this.block(p, `ChatGPT: ${message}`);
  }

  /* ---------------------------- research ---------------------------- */

  private async stepResearch(p: LoopProject): Promise<void> {
    const round = p.currentRoundId ? await this.d.repo.getRound(p.currentRoundId) : undefined;
    if (!round) return;
    const detail = (await this.d.repo.detail(p.id))!;
    const mine = detail.assignments.filter((a) => a.roundId === round.id);
    // Agents work in parallel; one agent's assignments go one after another into its single conversation.
    await Promise.all(
      LOOP_AGENTS.map(async (agent) => {
        const next = mine.filter((a) => a.agent === agent && a.status !== 'completed').sort((x, y) => x.order - y.order)[0];
        if (next) await this.stepAssignment(p, next, detail);
      }),
    );
    await this.verifyPending(p, false);
    // Synchronisation barrier: the round is over only when every document is verified.
    const after = (await this.d.repo.detail(p.id))!.assignments.filter((a) => a.roundId === round.id);
    if (!after.length || after.some((a) => a.status !== 'completed')) return;
    round.state = 'completed';
    round.finishedAt = this.now();
    await this.d.repo.putRound(round);
    await this.event(p, 'success', `Round ${round.round} (${round.researchId}) complete: all ${after.length} document(s) verified in Google Drive.`, { roundId: round.id });
    const bounded = p.autoContinueLimit !== undefined && (p.autoRoundsStarted ?? 0) >= p.autoContinueLimit;
    if (p.autoContinue && p.status === 'running' && !bounded) {
      const gate = await this.deliveryGate(p);
      if (gate) {
        p.phase = 'ready';
        return this.block(p, gate);
      }
      await this.newRound(p);
      p.autoRoundsStarted = (p.autoRoundsStarted ?? 0) + 1;
      await this.save(p);
      return;
    }
    p.phase = 'ready';
    p.status = 'awaiting_user';
    p.blockedReason = bounded
      ? `Continuous mode reached its limit of ${p.autoContinueLimit} automatic round(s). Use "Request Next" or start again to continue.`
      : 'Round complete. Use "Request Next" to ask the coordinator for the next assignments.';
    await this.save(p);
  }

  private async stepAssignment(p: LoopProject, a: LoopAssignment, detail: LoopProjectDetail): Promise<void> {
    const turn = detail.turns.find((t) => t.id === a.turnIds.at(-1));
    if (!turn) return;
    if (turn.state !== 'replied') {
      await this.stepTurn(p, turn);
      await this.syncAssignment(turn, a);
      // stepTurn may have moved the turn to `replied`.
      if ((turn.state as ChatTurn['state']) === 'replied' && a.report?.status === 'failed' && observePublication(p, a.agent, { kind: 'agent_failed' }, this.now())) await this.save(p);
      return;
    }
    if (a.status === 'prompt_submitted' || a.status === 'research_in_progress' || a.status === 'prompt_prepared') await this.syncAssignment(turn, a);
  }

  /** Maps a turn's state onto its assignment's status (and reads the publication report from a reply). */
  private async syncAssignment(turn: ChatTurn, known?: LoopAssignment): Promise<void> {
    if (!turn.assignmentId) return;
    const a = known ?? (await this.d.repo.getAssignment(turn.assignmentId));
    if (!a) return;
    const p = await this.project(a.projectId);
    const set = async (status: AssignmentStatus, error?: string, level: LoopEventLevel = 'info', message?: string) => {
      if (a.status === status && a.error === error) return;
      a.status = status;
      if (error) a.error = error;
      else delete a.error;
      a.updatedAt = this.now();
      await this.d.repo.putAssignment(a);
      if (message) await this.event(p, level, message, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
      if (level === 'error' || level === 'warning') this.d.notify?.(p, message ?? `${SESSION_LABEL[a.agent]}: ${status}`);
    };
    const who = `${SESSION_LABEL[a.agent]} (${a.researchId})`;
    switch (turn.state) {
      case 'pending':
        return set('prompt_prepared', turn.error);
      case 'submitting':
        return set('prompt_prepared');
      case 'submitted':
        if (a.status === 'prompt_prepared') {
          a.submittedAt ??= turn.submittedAt ?? this.now();
          return set('prompt_submitted', undefined, 'info', `${who}: prompt submitted to the configured conversation.`);
        }
        return set('research_in_progress');
      case 'uncertain':
        return set('manual_intervention', turn.error, 'warning', `${who}: ${turn.error}`);
      case 'blocked':
        return set(turn.blockKind === 'auth' ? 'auth_required' : 'manual_intervention', turn.error, 'warning', `${who}: ${turn.error}`);
      case 'failed':
        return set('failed', turn.error, 'error', `${who} failed: ${turn.error}`);
      case 'timed_out':
        return set('timed_out', turn.error, 'warning', `${who}: ${turn.error}`);
      case 'replied': {
        a.researchDoneAt ??= turn.repliedAt ?? this.now();
        const report = parsePublicationReport(turn.reply ?? '');
        if (report) a.report = report;
        if (report?.status === 'failed') return set('failed', 'The agent reported that it could not publish the document.', 'error', `${who} reported that it could not publish. Ask it to publish, or retry.`);
        a.verification.startedAt = this.now();
        a.verification.nextAt = this.now();
        return set(report ? 'publication_reported' : 'waiting_for_publication', undefined, 'info', report ? `${who} finished and reported its document${report.url ? ` (${report.url})` : ''}. Checking Google Drive…` : `${who} finished but did not report a document. Checking Google Drive…`);
      }
    }
  }

  /** Checks Drive for assignments whose research is done and whose document is not verified yet. */
  private async verifyPending(p: LoopProject, force: boolean): Promise<void> {
    const detail = (await this.d.repo.detail(p.id))!;
    // One file proves one assignment in one project (#43): other projects' documents never count here.
    const others = await Promise.all((await this.d.repo.listProjects()).filter((o) => o.id !== p.id).map((o) => this.d.repo.detail(o.id, 0)));
    const claimed = claimedFiles([detail, ...others.filter((x): x is LoopProjectDetail => !!x)]);
    for (const a of detail.assignments) {
      if (a.artifact || (a.status !== 'waiting_for_publication' && a.status !== 'publication_reported')) continue;
      if (!force && a.verification.nextAt && a.verification.nextAt > this.now()) continue;
      const turn = detail.turns.find((t) => t.id === a.turnIds[0]);
      const notBefore = a.submittedAt ?? turn?.submittedAt ?? a.createdAt;
      const res = await this.d.verifier.verify({ assignment: a, ...(a.report && { report: a.report }), notBefore, settings: p.config.verification, claimed });
      a.verification.attempts += 1;
      a.verification.lastAt = this.now();
      const who = `${SESSION_LABEL[a.agent]} (${a.researchId})`;
      if (res.status === 'verified') {
        if (res.artifact.method === 'drive_api' && observePublication(p, a.agent, { kind: 'verified', fileName: res.artifact.name }, this.now())) await this.save(p);
        a.artifact = res.artifact;
        a.receipt = issueReceipt(a, res.artifact, notBefore, this.now());
        a.status = 'publication_verified';
        await this.event(p, 'success', `${who}: document "${res.artifact.name}" verified in Google Drive (${res.artifact.webViewLink}).${res.notes.length ? ` ${res.notes.join(' ')}` : ''}`, { session: a.agent, assignmentId: a.id });
        this.complete(a);
        claimed.push(res.artifact.fileId);
        await this.d.repo.putAssignment(a);
        continue;
      }
      a.verification.lastMessage = res.message;
      if (res.status === 'error') {
        a.verification.nextAt = this.now() + this.t.verifyMaxIntervalMs;
        await this.d.repo.putAssignment(a);
        // F: Drive itself is unreachable or not authorised: stop advancing and ask the user.
        await this.block(p, `Google Drive: ${res.message}`);
        return;
      }
      const startedAt = a.verification.startedAt ?? this.now();
      const backoff = Math.min(this.t.verifyMaxIntervalMs, this.t.verifyIntervalMs * 2 ** Math.min(6, a.verification.attempts - 1));
      a.verification.nextAt = this.now() + backoff;
      if (this.now() - startedAt >= p.config.verification.publicationTimeoutMs || res.status === 'ambiguous') {
        if (res.status !== 'ambiguous' && observePublication(p, a.agent, { kind: 'not_found', reported: !!a.report, message: res.message }, this.now())) await this.save(p);
        a.status = res.status === 'ambiguous' ? 'manual_intervention' : 'timed_out';
        a.error = res.status === 'ambiguous' ? res.message : `No verified document after ${Math.round(p.config.verification.publicationTimeoutMs / 60_000)} min: ${res.message}`;
        await this.d.repo.putAssignment(a);
        await this.event(p, 'error', `${who}: ${a.error} The round does not advance. Ask the agent to publish, check Drive again, or confirm the document yourself.`, { session: a.agent, assignmentId: a.id });
        this.d.notify?.(p, `${who}: document not verified.`);
        continue;
      }
      await this.d.repo.putAssignment(a);
      if (a.verification.attempts === 1 || a.verification.attempts % 5 === 0) {
        await this.event(p, res.status === 'rejected' ? 'warning' : 'info', `${who}: ${res.message} Checking again in ${Math.round(backoff / 1000)} s.`, { session: a.agent, assignmentId: a.id });
      }
    }
  }

  private complete(a: LoopAssignment): void {
    a.status = 'completed';
    a.completedAt = this.now();
    delete a.error;
    a.updatedAt = this.now();
  }

  /* ---------------------------- one chat turn ---------------------------- */

  /**
   * Advances one message by one step:
   *   pending → (write-ahead) submitting → type → verify text → Send → submitted
   *   submitted → reply finished (stable, nothing generating) → replied
   * A crash during `submitting` is resolved by looking for the message's
   * marker in the conversation, never by sending it again.
   */
  private async stepTurn(p: LoopProject, turn: ChatTurn): Promise<void> {
    const platform = SESSION_PLATFORM[turn.session];
    const save = async () => {
      turn.updatedAt = this.now();
      await this.d.repo.putTurn(turn);
    };
    if (!['pending', 'submitting', 'submitted'].includes(turn.state)) return;

    let tabId: number;
    let ins: ChatInspection;
    try {
      tabId = await this.d.chat.open(turn.url, p.tabs[turn.session]);
      if (p.tabs[turn.session] !== tabId) {
        p.tabs[turn.session] = tabId;
        await this.save(p);
      }
      ins = await this.d.chat.inspect(tabId, platform);
    } catch (e) {
      // The page could not be reached: nothing was typed, so the turn keeps its state unless the user must act.
      const err = toActionError(e);
      if (err.code === 'INVALID_STATE' && err.details?.conversationChanged) return this.blockTurn(p, turn, describeBrowserError(e), 'conversation');
      if (err.code === 'PERMISSION_REQUIRED') return this.blockTurn(p, turn, describeBrowserError(e), 'auth');
      if (err.code === 'POLICY_BLOCKED' || err.code === 'RESTRICTED_PAGE') return this.blockTurn(p, turn, describeBrowserError(e), 'other');
      if (turn.state === 'submitted' && turn.deadline && this.now() > turn.deadline) {
        turn.state = 'timed_out';
        turn.error = `No reply within the time limit, and the page could not be read: ${err.message}`;
        await save();
      }
      return;
    }
    if (!sameConversation(ins.url, turn.url)) return this.blockTurn(p, turn, `The ${SESSION_LABEL[turn.session]} tab now shows ${ins.url}, not the configured conversation ${turn.url}.`, 'conversation');
    if (observeInspection(p, turn.session, ins, this.now())) await this.save(p);
    if (ins.blocker && (ins.blocker.kind === 'login' || ins.blocker.kind === 'captcha')) return this.blockTurn(p, turn, ins.blocker.message, 'auth');

    if (turn.state === 'submitting') {
      // Interrupted while sending (worker or browser restart). The page decides.
      const seen = turn.marker ? ins.markers.includes(turn.marker) : !!turn.baseline && ins.userCount > turn.baseline.userCount && sameStart(ins.lastUserText, turn.text);
      recordAttempt(turn, 'interrupted', this.now());
      recordAttempt(turn, seen ? 'found_in_history' : 'not_found_after_restart', this.now());
      if (seen) acknowledge(turn, 'found_in_history', this.now());
      if (seen) {
        turn.state = 'submitted';
        turn.submittedAt ??= this.now();
        turn.deadline ??= this.now() + this.timeoutFor(p, turn);
        await save();
        await this.event(p, 'info', `${SESSION_LABEL[turn.session]}: the interrupted message is in the conversation; it is not sent again.`, { session: turn.session });
      } else {
        turn.state = 'uncertain';
        turn.error = RESTART_MESSAGE;
        await save();
      }
      return;
    }

    if (turn.state === 'pending') {
      if (ins.generating) return; // still answering something; wait
      if (ins.blocker) return this.blockTurn(p, turn, `The page shows a problem, so nothing was sent: ${ins.blocker.message}`, 'other');
      if (turn.marker && ins.markers.includes(turn.marker)) {
        // Already in the conversation (e.g. state lost before it was recorded): never type it twice.
        recordAttempt(turn, 'found_in_history', this.now());
        acknowledge(turn, 'found_in_history', this.now());
        turn.state = 'submitted';
        turn.baseline = { userCount: ins.userCount - 1, assistantCount: Math.min(ins.assistantCount, ins.userCount - 1) };
        turn.submittedAt = this.now();
        turn.deadline = this.now() + this.timeoutFor(p, turn);
        await save();
        await this.event(p, 'warning', `${SESSION_LABEL[turn.session]}: this message was already in the conversation, so it was not sent again.`, { session: turn.session });
        return;
      }
      if (!ins.composer.found) return this.blockTurn(p, turn, `The ${SESSION_LABEL[turn.session]} message box was not found.`, 'other');
      // Capabilities (#41): a blocked conversation gets nothing new until the owner resumes.
      const hold = dispatchHold(p, turn.session, turn.kind, this.now());
      if (hold) return this.blockTurn(p, turn, hold, 'other');
      // Dispatch ledger (#39): only the recorded text, only to the conversation it was prepared for,
      // and never again after any sign it may already have gone out.
      const refusal = intentProblem(turn, urlOf(p.config, turn.session));
      if (refusal) {
        recordAttempt(turn, 'refused_intent', this.now(), refusal);
        return this.blockTurn(p, turn, refusal, 'conversation');
      }
      if (!turn.fingerprint) sealIntent(turn);
      if (!mayTypeWithoutConfirmation(turn)) {
        turn.state = 'uncertain';
        turn.error = 'This message may already have been sent. Check the conversation, then confirm before it is sent again.';
        await save();
        return;
      }
      // Write-ahead: recorded before anything is typed.
      turn.baseline = { userCount: ins.userCount, assistantCount: ins.assistantCount };
      turn.state = 'submitting';
      turn.attempts += 1;
      delete turn.error;
      await save();
      let typed;
      try {
        typed = await this.d.chat.insert(tabId, platform, turn.text);
      } catch (e) {
        typed = { verified: false, length: 0, expected: turn.text.length, error: toActionError(e).message };
      }
      if (!typed.verified) {
        // Nothing was sent: Send is clicked only after the whole text is confirmed in the box.
        recordAttempt(turn, 'not_sent', this.now(), 'typing not verified');
        turn.state = turn.attempts >= this.t.maxTypingAttempts ? 'failed' : 'pending';
        turn.error = `The prompt could not be typed completely (${typed.length} of ${typed.expected} characters${'error' in typed ? `: ${typed.error}` : ''}). Nothing was sent.`;
        await save();
        await this.audit(p, turn, 'failure');
        return;
      }
      try {
        const sent = await this.d.chat.submit(tabId, platform, turn.text);
        if (sent.sent === 'verified') {
          turn.state = 'submitted';
          recordAttempt(turn, 'sent', this.now());
          acknowledge(turn, 'send_verified', this.now());
        } else {
          const again = await this.d.chat.inspect(tabId, platform).catch(() => undefined);
          const seen = again && (turn.marker ? again.markers.includes(turn.marker) : again.userCount > turn.baseline.userCount);
          turn.state = seen ? 'submitted' : 'uncertain';
          recordAttempt(turn, seen ? 'sent' : 'unclear', this.now());
          if (seen) acknowledge(turn, 'page_confirmed', this.now());
          if (!seen) turn.error = 'Send was clicked, but the conversation did not show the message. It may or may not have been sent: check the conversation before sending again.';
        }
      } catch (e) {
        const err = toActionError(e);
        // Refusals before the click (box changed, button disabled or missing) sent nothing.
        const beforeClick = err.code === 'INVALID_STATE' || err.code === 'TARGET_NOT_FOUND' || err.code === 'TARGET_NOT_INTERACTABLE';
        turn.state = beforeClick ? (turn.attempts >= this.t.maxTypingAttempts ? 'failed' : 'pending') : 'uncertain';
        recordAttempt(turn, beforeClick ? 'not_sent' : 'unclear', this.now(), err.message);
        turn.error = beforeClick ? `${err.message} Nothing was sent.` : `Sending was interrupted (${err.message}). It may or may not have been sent: check the conversation before sending again.`;
      }
      if (turn.state === 'submitted') {
        turn.submittedAt = this.now();
        turn.deadline = this.now() + this.timeoutFor(p, turn);
        delete turn.poll;
      }
      await save();
      await this.audit(p, turn, turn.state === 'submitted' ? 'success' : 'failure');
      if (turn.state === 'submitted') await this.event(p, 'info', `Message submitted to ${SESSION_LABEL[turn.session]}${turn.kind === 'next' ? ` ("${NEXT_MESSAGE}")` : ''}.`, { session: turn.session, ...(turn.roundId && { roundId: turn.roundId }) });
      else if (turn.state === 'uncertain') await this.event(p, 'warning', `${SESSION_LABEL[turn.session]}: ${turn.error}`, { session: turn.session });
      return;
    }

    // submitted: wait for a finished reply.
    const base = turn.baseline ?? { userCount: 0, assistantCount: 0 };
    const text = ins.lastAssistantText;
    const hasReply = ins.assistantCount > base.assistantCount && text.trim().length > 0;
    if (ins.blocker && !ins.generating && (ins.blocker.kind === 'error' || ins.blocker.kind === 'rate_limit') && turn.poll && this.now() - turn.poll.since >= this.t.replyQuietMs) {
      turn.state = 'failed';
      turn.error = `${SESSION_LABEL[turn.session]} returned an error: ${ins.blocker.message}`;
      await save();
      return;
    }
    if (hasReply && !ins.generating) {
      const hash = fnv(text);
      if (turn.poll?.hash === hash && this.now() - turn.poll.since >= this.t.replyQuietMs && ins.quietMs >= Math.min(this.t.replyQuietMs, 2_000)) {
        turn.state = 'replied';
        turn.reply = text;
        turn.repliedAt = this.now();
        delete turn.poll;
        await save();
        await this.event(p, 'info', `${SESSION_LABEL[turn.session]} finished its reply (${text.length} characters).`, { session: turn.session, ...(turn.roundId && { roundId: turn.roundId }) });
        return;
      }
      if (turn.poll?.hash !== hash) {
        turn.poll = { hash, since: this.now(), length: text.length };
        await save();
      }
    } else if (!turn.poll || turn.poll.hash !== 'waiting') {
      turn.poll = { hash: 'waiting', since: this.now(), length: 0 };
      await save();
    }
    if (turn.deadline && this.now() > turn.deadline) {
      turn.state = 'timed_out';
      turn.error = `No finished reply within ${Math.round(this.timeoutFor(p, turn) / 60_000)} min. The platform may still be working: retry to keep waiting.`;
      await save();
    }
  }

  private async blockTurn(p: LoopProject, turn: ChatTurn, message: string, kind: NonNullable<ChatTurn['blockKind']>): Promise<void> {
    if (turn.state === 'submitting') {
      // Interrupted between write-ahead and typing by an unreachable page: whether it went out is unknown.
      recordAttempt(turn, 'interrupted', this.now(), message);
      turn.state = 'uncertain';
      turn.error = `${message} The message may or may not have been sent.`;
    } else {
      turn.state = 'blocked';
      turn.error = message;
      turn.blockKind = kind;
    }
    turn.updatedAt = this.now();
    await this.d.repo.putTurn(turn);
    await this.event(p, 'warning', `${SESSION_LABEL[turn.session]}: ${message}`, { session: turn.session });
  }

  private async unblockAll(p: LoopProject): Promise<void> {
    const detail = (await this.d.repo.detail(p.id))!;
    for (const t of detail.turns) {
      if (t.state !== 'blocked') continue;
      t.state = t.submittedAt ? 'submitted' : 'pending';
      if (t.state === 'submitted') t.deadline = this.now() + this.timeoutFor(p, t);
      delete t.error;
      delete t.blockKind;
      t.updatedAt = this.now();
      await this.d.repo.putTurn(t);
      await this.syncAssignment(t);
    }
  }

  private timeoutFor(p: LoopProject, turn: ChatTurn): number {
    return turn.session === 'coordinator' ? p.config.coordinatorTimeoutMs : p.config.researchTimeoutMs;
  }

  /**
   * Records the intent to send a message (#39): the final text, built from the
   * turn's marker, is fingerprinted together with the conversation before
   * anything is stored, so the stored intent is exactly what may be typed.
   */
  private async newTurn(p: LoopProject, session: LoopSessionKey, kind: TurnKind, text: string | ((marker: string) => string), o: { roundId?: string; assignmentId?: string; key?: string; noMarker?: boolean }): Promise<ChatTurn> {
    const url = urlOf(p.config, session);
    if (!url) throw new AgentError('INVALID_STATE', `No ${SESSION_LABEL[session]} conversation is configured.`);
    const id = this.newId();
    const marker = o.noMarker ? undefined : markerFor(o.key ?? id);
    const body = typeof text === 'function' ? text(marker ?? '') : text;
    const turn: ChatTurn = { id, projectId: p.id, session, kind, text: body, url, state: 'pending', attempts: 0, createdAt: this.now(), updatedAt: this.now() };
    if (marker) turn.marker = marker;
    if (o.roundId) turn.roundId = o.roundId;
    if (o.assignmentId) turn.assignmentId = o.assignmentId;
    sealIntent(turn);
    await this.d.repo.putTurn(turn);
    return turn;
  }

  /* ---------------------------- helpers ---------------------------- */

  private async unresolved(p: LoopProject): Promise<LoopAssignment[]> {
    const detail = await this.d.repo.detail(p.id);
    return (detail?.assignments ?? []).filter((a) => a.status !== 'completed');
  }

  /**
   * Delivery gate for "Next" (#8): the last frozen wave (other than
   * `exceptRoundId`, the round now asking) must have a valid receipt for every
   * rostered assignment, each receipt's document must still be in place in
   * Drive, and, when a master register is configured, the register must
   * record every receipt so far. Returns why "Next" must wait, or undefined.
   * Reads only; the register result is stored on the wave.
   */
  private async deliveryGate(p: LoopProject, exceptRoundId?: string): Promise<string | undefined> {
    const detail = (await this.d.repo.detail(p.id, 0))!;
    const wave = lastFrozenWave(detail.rounds, exceptRoundId);
    if (!wave) return undefined; // waves from before #8 keep the status-only barrier
    const policy = p.config.deliveryGate;
    const others = await Promise.all((await this.d.repo.listProjects()).filter((o) => o.id !== p.id).map((o) => this.d.repo.detail(o.id, 0)));
    const otherFiles = claimedFiles(others.filter((x): x is LoopProjectDetail => !!x));
    const res = evaluateWaveReceipts(wave, detail.assignments, policy, otherFiles);
    if (!res.ok) return receiptGateMessage(res.gaps);
    if (this.d.verifier.revalidate) {
      for (const r of res.receipts.filter((x) => x.method === 'drive_api')) {
        const v = await this.d.verifier.revalidate(r);
        const who = `${SESSION_LABEL[r.agent]} (${r.researchId})`;
        if (v.status === 'current') continue;
        if (v.status === 'changed') {
          if (policy?.pinRevision) return `"${NEXT_MESSAGE}" was not sent: ${who}'s document changed after it was verified. Check it again before the next wave.`;
          continue;
        }
        return `"${NEXT_MESSAGE}" was not sent: ${who}: ${v.message}`;
      }
    }
    if (policy?.register) {
      const frozen = new Set(detail.rounds.filter((r) => r.roster).map((r) => r.id));
      const history = detail.assignments.filter((a) => a.receipt && frozen.has(a.roundId)).map((a) => a.receipt!);
      const reg = await checkRegister(this.d.register, policy.register, history, wave.id, p.id);
      wave.reconciliation = reconciliationRecord(reg, this.now());
      await this.d.repo.putRound(wave);
      if (!reg.ok) return registerGateMessage(reg);
    }
    return undefined;
  }

  private async block(p: LoopProject, reason: string): Promise<void> {
    const changed = p.blockedReason !== reason || p.status !== 'awaiting_user';
    p.status = 'awaiting_user';
    p.blockedReason = reason;
    await this.save(p);
    if (changed) {
      await this.event(p, 'error', reason);
      this.d.notify?.(p, reason);
    }
  }

  private async audit(p: LoopProject, turn: ChatTurn, outcome: 'success' | 'failure'): Promise<void> {
    // The private conversation URL is not written to the audit log (#43): origin and a non-reversible reference only.
    await this.d.audit?.({ projectId: p.id, session: turn.session, kind: turn.kind, url: redactedConversationUrl(turn.url), outcome, chars: turn.text.length }).catch(() => undefined);
  }

  private async event(p: LoopProject, level: LoopEventLevel, message: string, extra: { session?: LoopSessionKey; roundId?: string; assignmentId?: string } = {}): Promise<void> {
    await this.d.repo.addEvent({ id: this.newId(), projectId: p.id, at: this.now(), level, message, ...extra });
    this.d.emit?.(p);
  }

  private async project(id: string): Promise<LoopProject> {
    const p = await this.d.repo.getProject(id);
    if (!p) throw new AgentError('NOT_FOUND', 'Research loop not found.');
    return p;
  }

  private async save(p: LoopProject): Promise<void> {
    p.updatedAt = this.now();
    await this.d.repo.putProject(p);
    this.d.emit?.(p);
  }

  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return run;
  }

  private async lockedTurn<T>(turnId: string, fn: (p: LoopProject, t: ChatTurn) => Promise<T>): Promise<T> {
    const t0 = await this.d.repo.getTurn(turnId);
    if (!t0) throw new AgentError('NOT_FOUND', 'Message not found.');
    return this.locked(t0.projectId, async () => {
      const turn = (await this.d.repo.getTurn(turnId))!;
      return fn(await this.project(turn.projectId), turn);
    });
  }

  private async lockedAssignment<T>(id: string, fn: (p: LoopProject, a: LoopAssignment) => Promise<T>): Promise<T> {
    const a0 = await this.d.repo.getAssignment(id);
    if (!a0) throw new AgentError('NOT_FOUND', 'Assignment not found.');
    return this.locked(a0.projectId, async () => {
      const a = (await this.d.repo.getAssignment(id))!;
      return fn(await this.project(a.projectId), a);
    });
  }
}

/* ================================ configuration helpers ================================ */

export function defaultRole(agent: LoopAgent): string {
  return agent === 'perplexity' ? 'Web research with sources' : 'Analysis and synthesis';
}

function urlOf(c: LoopConfig, key: LoopSessionKey): string | undefined {
  return key === 'coordinator' ? c.coordinatorUrl : c.agents[key].url;
}

/** Applies input to a config and validates every field. Throws INVALID_ACTION on bad values. */
export function buildConfig(base: LoopConfig | undefined, input: LoopConfigInput): LoopConfig {
  const invalid = (m: string) => new AgentError('INVALID_ACTION', m);
  const name = (input.projectName ?? base?.projectName ?? '').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 120) throw invalid('Give the project a name (up to 120 characters).');
  const coord = checkLoopConversationUrl('chatgpt', input.coordinatorUrl ?? base?.coordinatorUrl ?? '');
  if ('error' in coord) throw invalid(`Coordinator: ${coord.error}`);
  const agents = {} as LoopConfig['agents'];
  for (const a of LOOP_AGENTS) {
    const prev = base?.agents[a];
    const inp = input[a] ?? {};
    const enabled = inp.enabled ?? prev?.enabled ?? true;
    const role = (inp.role ?? prev?.role ?? defaultRole(a)).trim().slice(0, 500) || defaultRole(a);
    const cfg: LoopConfig['agents'][LoopAgent] = { role, enabled };
    const rawUrl = inp.url !== undefined ? inp.url.trim() : prev?.url;
    if (rawUrl) {
      const r = checkLoopConversationUrl(a, rawUrl);
      if ('error' in r) throw invalid(`${SESSION_LABEL[a]}: ${r.error}`);
      cfg.url = r.url;
      cfg.urlSource = inp.url !== undefined && (!prev?.url || !sameConversation(prev.url, r.url)) ? 'user' : (prev?.urlSource ?? 'user');
    }
    agents[a] = cfg;
  }
  if (!agents.perplexity.enabled && !agents.gemini.enabled) throw invalid('Enable at least one research agent.');
  for (const a of LOOP_AGENTS) {
    if (agents[a].url && sameConversation(agents[a].url, coord.url)) throw invalid(`${SESSION_LABEL[a]} cannot use the coordinator's conversation.`);
  }
  const config: LoopConfig = {
    projectName: name,
    coordinatorUrl: coord.url,
    agents,
    verification: {
      mode: input.verification?.mode ?? base?.verification.mode ?? DEFAULT_VERIFICATION.mode,
      minChars: Math.round(Math.min(100_000, Math.max(1, input.verification?.minChars ?? base?.verification.minChars ?? DEFAULT_VERIFICATION.minChars))),
      publicationTimeoutMs: Math.min(24 * 3_600_000, Math.max(60_000, input.verification?.publicationTimeoutMs ?? base?.verification.publicationTimeoutMs ?? DEFAULT_VERIFICATION.publicationTimeoutMs)),
    },
    researchTimeoutMs: input.researchTimeoutMinutes !== undefined ? clampMinutes(input.researchTimeoutMinutes, 90, 1, 24 * 60) : (base?.researchTimeoutMs ?? DEFAULT_RESEARCH_TIMEOUT),
    coordinatorTimeoutMs: input.coordinatorTimeoutMinutes !== undefined ? clampMinutes(input.coordinatorTimeoutMinutes, 10, 1, 120) : (base?.coordinatorTimeoutMs ?? DEFAULT_COORDINATOR_TIMEOUT),
  };
  if (config.verification.mode !== 'metadata' && config.verification.mode !== 'content') throw invalid('Unknown verification mode.');
  const description = input.description !== undefined ? input.description.trim() : base?.description;
  if (description) config.description = description.slice(0, 5_000);
  if (input.driveFolder !== undefined) {
    if (input.driveFolder.trim()) {
      const id = parseDriveFolder(input.driveFolder);
      if (!id) throw invalid('Google Drive: paste a folder link (https://drive.google.com/drive/folders/…) or a folder id.');
      config.driveFolderId = id;
      config.driveFolderSource = id === base?.driveFolderId ? (base.driveFolderSource ?? 'user') : 'user';
    }
  } else if (base?.driveFolderId) {
    config.driveFolderId = base.driveFolderId;
    if (base.driveFolderSource) config.driveFolderSource = base.driveFolderSource;
  }
  for (const k of ['documentFormat', 'workflowInstructions', 'completionCriteria'] as const) if (base?.[k]) config[k] = base[k];
  const gate = input.deliveryGate !== undefined ? input.deliveryGate : base?.deliveryGate;
  if (gate) {
    const clean: NonNullable<LoopConfig['deliveryGate']> = {};
    if (gate.requiredAgents?.length) clean.requiredAgents = [...new Set(gate.requiredAgents)];
    for (const k of ['requireIndependent', 'requireContent', 'requireContentMarker', 'pinRevision'] as const) if (gate[k] === true) clean[k] = true;
    if (gate.register) clean.register = { spreadsheetId: String(gate.register.spreadsheetId ?? '').trim(), range: String(gate.register.range ?? '').trim() };
    const problem = deliveryGateProblem(clean);
    if (problem) throw invalid(problem);
    if ((clean.requireContent || clean.requireContentMarker) && config.verification.mode !== 'content') throw invalid('Delivery gate: content requirements need the "content" verification mode.');
    config.deliveryGate = clean;
  }
  return config;
}

function describeBrowserError(e: unknown): string {
  const err = toActionError(e);
  switch (err.code) {
    case 'PERMISSION_REQUIRED':
      return `${err.message} Allow access to the AI sites (Research loop → Allow site access).`;
    case 'POLICY_BLOCKED':
      return `Blocked by your domain policy: ${err.message}`;
    default:
      return err.message;
  }
}

function nextAction(d: LoopProjectDetail): string {
  const p = d.project;
  if (p.status === 'completed') return 'Research completed.';
  if (p.status === 'stopped') return 'Stopped.';
  if (p.status === 'paused') return p.blockedReason ? `Paused: ${p.blockedReason}` : 'Paused.';
  if (p.blockedReason) return p.blockedReason;
  switch (p.phase) {
    case 'configured':
      return 'Initialize the project.';
    case 'initializing':
      return 'Waiting for the coordinator to answer the setup message.';
    case 'confirming_config':
      return 'Confirm the configuration proposed by the coordinator.';
    case 'checking_sessions':
      return 'Checking the conversations and the Drive folder.';
    case 'ready':
      return 'Ready to request the next assignments.';
    case 'requesting_next':
      return 'Waiting for the coordinator\'s assignments.';
    case 'completed':
      return 'Research completed.';
    case 'researching': {
      const open = d.assignments.filter((a) => a.roundId === p.currentRoundId && a.status !== 'completed');
      if (!open.length) return 'Ready to request the next assignments.';
      if (open.some((a) => ['prompt_prepared', 'prompt_submitted', 'research_in_progress', 'pending'].includes(a.status))) return 'Waiting for research.';
      if (open.some((a) => a.status === 'waiting_for_publication' || a.status === 'publication_reported')) return 'Waiting for publication and verification.';
      return 'Waiting for you: an agent needs attention.';
    }
  }
}
