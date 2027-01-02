import { awaitingImportedDispatch, canRetryFirstExactRead, firstReplyImportProblem, previewReply, type ReplyImport } from './replyImport';
import { poolLaunchProblem, requiredResearcherIds, proposalProblem, poolBriefing, launchIntentProblem, type PoolLaunchInput } from './poolLaunch';
import { AgentError, toActionError } from '../../shared/types/results';
import { createLogger } from '../../shared/logging/logger';
import type { ChatInspection } from '../../shared/types/messages';
import { DEFAULT_SESSION_TAB_PREFERENCES, planOpenSessions } from './SessionTabPlan';
import { loopSessionTabProjects } from './sessionTabs';
import { answerConfirmation, attachReview, confirmationContext } from './confirmationAnswer';
import { driftWarning, observeLabels } from './labelDrift';
import { ATTENTION_TEXT, attentionKey, blockKindOf, canFocusHumanAttention, sessionHeld, holdSession, holdsOnlyItsSessions, markRepeated, pageAttention, replyHold, sessionHoldReason, tabAttentionKind, type AttentionSession, type AttentionTab, type SessionAttention } from './sessionAttention';
import type { SessionTabAttention } from './SessionTabPlan';
import type { ChatDriver } from './ChatDriver';
import type { ProjectAdmission } from './projectAdmission';
import { exhaustionProposal, localRolloverHolds, rolloverHolds, type LoopIo } from './coordinatorRollover';
import { coordinatorReplyCutOff, noteReplyPage, readWaveReply } from './coordinatorReply';
import { captureConversationUrl } from '../orchestration/adapters/chatgpt';
import type { FolderCheck, PublicationVerifier } from './DriveVerifier';
import { driveAccessDiagnostic } from './driveAccessDiagnostic';
import { nextReadOutage, temporaryReadFailure } from './readOutage';
import { baselineFolders, exactFolderScopeProblem } from './exactDelivery';
import { adaptLegacyRegister, assignmentLabel, deliveryGateProblem, freezeLegacyWave, fromEnvelope, lastFrozenWave, legacyEnvelopeContext, legacyReceipt, legacyRegistry, legacyRoster, legacyWaveInput, receiptOf, requiredLegacyAgents, waveBinding, type LegacyCoordinatorReply } from './legacyPool';
import { claimedFiles, conversationConflict, redactConversationUrls, redactedConversationUrl } from './isolation';
import { deriveOps } from './opsView';
import { DEFAULT_QUOTA_COOLDOWN_MS, MAX_PUBLICATION_FOLLOWUPS, dispatchHold, observeInspection, observePublication, resetBlocked } from './capabilities';
import { detectQuota, MAX_NOTICE_REPLY_CHARS, quietSince } from '../orchestration/adapters/common';
import { findErrorNotice } from '../orchestration/adapters/notices';
import { detectPerplexityQuota } from '../orchestration/adapters/perplexity';
import { acknowledge, intentProblem, mayTypeWithoutConfirmation, previousUserMatches, recordAttempt, sealIntent } from './dispatch';
import { ExactLoop, resolved as exactResolved, submittedMatches, type ExactOwnerAction } from './exactLoop';
import { ExactScheduling, isInUseMessage } from './exactScheduling';
import type { ConversationLease } from '../orchestration/leases';
import { checkLoopConversationUrl, driveFolderUrl, parseDriveFileId, parseDriveFolder, sameConversation } from './identity';
import type { LoopRepository } from './LoopRepository';
import { StepLeases, acquireOrTakeOver, acquiringOwned, claimRecordedLease, findOrphanedDispatch, instanceHolder, isEngineHolder, mutateSchedulerState, newDurabilityStats, refreshInPlace, transientStepError, withSchedulerLock, type DurabilityStats } from './durability';
import { ASSIGNMENT_PROTOCOL, newWaveNonce, nextMessage } from '../orchestration/assignmentProtocol';
import { baselineFolder, evaluateWaveDeliveries, recheckReceipt, verifyDelivery, waveGateMessage, type DeliveryReceipt as PoolReceipt, type DriveReadPort } from '../orchestration/deliveryReceipt';
import { receiptsMessage, receiptAcknowledgementProblem, runRegisterGate, type GateResult, type SheetsReadPort } from '../orchestration/registerGate';
import { hubAccountCheck, hubRegisterProblems, hubVerifyDelivery, withScopeHolds, withdrawReceipt, type HubDeliveryResult, type LoopVerificationHook, type VerificationPass } from './hubGate';
import type { ChangeCheckPlan } from '../verification/changeHints';
import { blockerHold, duplicateHold, scopeHold, type DeliveryHold } from '../orchestration/deliveryHolds';
import { afterVerified, misplacedPointer, readDeliveryPointer, replyDriveLinks } from './deliveryFlow';
import { conversationKeyOf, legacyRegistryProjectId, snapshotRoster, type RegistryProject } from '../orchestration/registry';
import { SCHEDULER_LIMITS, SchedulerError, acquireForPlan, activeCooldown, commitDispatch, emptySchedulerState, enqueueWave, markFinished, planDispatch, planningView, recordQuotaCooldown, withHeldAgents, workItemId, type HeldAgent, type SchedulerState } from '../orchestration/scheduler';
import {
  asVerifyResult,
  briefing,
  leaseTtl,
  legacyReport,
  linkProblem,
  briefingPromptVersion,
  masterPromptVersion,
  pinnedPromptVersion,
  promptPin,
  researcherFollowup,
  researcherPrompt,
  resolvedForBarrier,
  schedulerConfigOf,
  type LoopOrchestrationDeps,
} from './orchestrationLink';
import { FAILED_ASSIGNMENT } from './overview';
import { COORDINATOR_IN_FLIGHT, latestHandoffPosted, neverTyped, readdressUnsent, rolloverCarry, rolloverTrigger, rolloverView, ROLLOVER_STATE_LABEL, type RolloverView } from './rolloverFlow';
import { RolloverError, TERMINAL_ROLLOVER, type RolloverIntent, type RolloverState } from '../orchestration/rollover';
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
  type SessionCheckResult,
  type TurnKind,
  type TurnState,
  isExactMode,
  LOOP_PROTOCOL_MODES,
  EXACT_DISPATCH_MODES,
  MAX_EXACT_MASTER_PROMPT,
} from './types';
import { StopRequestedError, StopSignals, isStopRequested, stoppableChat, stoppedInFlight } from './stopSignals';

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
  /** How long a coordinator reply that looks cut off may stay unchanged before the turn is held for the owner (item 25). */
  cutOffWaitMs: number;
  /**
   * Emergency stop (#265): how long `emergencyStopAll` waits for a project
   * whose step is still busy (a Drive read, say) before it acknowledges it as
   * `stopping`. Nothing is sent meanwhile; the stop completes when the step ends.
   */
  stopAckMs: number;
}

export const DEFAULT_TIMING: LoopTiming = {
  replyQuietMs: 4_000,
  pollIntervalMs: 3_000,
  verifyIntervalMs: 20_000,
  verifyMaxIntervalMs: 5 * 60_000,
  maxTypingAttempts: 3,
  maxCorrections: 1,
  cutOffWaitMs: 2 * 60_000,
  stopAckMs: 2_000,
};

export interface LoopEngineDeps {
  repo: LoopRepository;
  chat: ChatDriver;
  verifier: PublicationVerifier;
  emit?: (project: LoopProject) => void;
  /** Something needs the user (badge, notification). */
  notify?: (project: LoopProject, message: string) => void;
  /** Foregrounds the held session's observed tab when the owner has enabled it. */
  focusAttention?: (tab: AttentionTab) => Promise<void>;
  /** #157: the owner's "Continue by itself" setting for completed human-verification checks. Absent: the owner resumes. */
  autoResumeChallenges?: () => Promise<boolean>;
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
  /**
   * Read-only Sheets access for an unlinked loop's master register (#8, #38),
   * when its delivery gate configures one. Falls back to the pool's
   * `orchestration.sheets`; with neither, a configured register blocks "Next".
   */
  sheets?: SheetsReadPort;
  /**
   * Researcher pools (opt-in, see ./orchestrationLink.ts). Only loops linked
   * to a registry project use it; without it no loop can be linked.
   */
  orchestration?: LoopOrchestrationDeps;
  /**
   * Project-scoped verification (#201, see ./hubGate.ts), for linked loops
   * only. It can only add holds to the delivery and register gates; without
   * it the loop behaves as before.
   */
  verification?: LoopVerificationHook;
  /** Opt-in recovery of exact deliveries (#326, ./recoveryPublisher.ts). Absent: Drive is only read. */
  recovery?: import('./exactLoop').ExactHost['recovery'];
  /**
   * Exact mode (./exactLoop.ts): per-researcher submission folders from the
   * project's verification profile (Session 03, `projectScope.ts`), by
   * researcher ID. Absent or empty: deliveries are attributed in the
   * project's research root by time window.
   */
  exactScope?: (p: LoopProject) => Promise<Readonly<Record<string, string>> | undefined>;
  /**
   * Project admission (audit item 62, see ./projectAdmission.ts): at most
   * `maxActiveProjects` running loops take research steps at once; the others
   * wait in a persisted queue. Absent: every running loop steps.
   */
  admission?: Pick<ProjectAdmission, 'sync' | 'mayStep' | 'clear'> & Partial<Pick<ProjectAdmission, 'view'>>;
}

export const DEFAULT_VERIFICATION = { mode: 'metadata' as const, minChars: 200, publicationTimeoutMs: 30 * 60_000 };
const DEFAULT_RESEARCH_TIMEOUT = 90 * 60_000;
const DEFAULT_COORDINATOR_TIMEOUT = 10 * 60_000;
const RESTART_MESSAGE = 'The extension stopped while sending this message, and the conversation does not show it. It may or may not have been sent: confirm before it is sent again.';
/** Starts the reason of a resume that found a session still held. */
const STILL_HELD = 'Still needs attention:';
const TERMINAL: LoopProject['status'][] = ['completed', 'stopped', 'failed'];
const TAB_WARNING = 'Configuration saved, but some session tabs could not be opened. Check permissions, sign-in and conversation mappings.';
const IN_FLIGHT: TurnState[] = ['submitting', 'submitted', 'uncertain'];
/** Exact mode: a rollover pastes only the owner's saved master prompt, verbatim; without one the loop pauses (owner decision 2026-12-19). */
export const EXACT_ROLLOVER_TEXT =
  'Exact mode: a coordinator rollover pastes your saved master prompt, exactly as you wrote it, into the new ChatGPT conversation, and nothing else. No master prompt is saved for this loop, so the rollover did not start and the loop waits. Save your master prompt in the loop\'s settings (it is stored only on this computer), then start the rollover again.';

/** Rollover refusals (#31) reach the owner as ordinary refusals. */
async function rolloverCall<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof RolloverError) throw new AgentError('INVALID_STATE', e.message);
    throw e;
  }
}

const fnv = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return `${h.toString(16)}:${s.length}`;
};
/** Strong evidence of a new message since the saved attempt, not merely an increased count. */
function newPromptInHistory(turn: ChatTurn, ins: ChatInspection): boolean {
  if (!turn.baseline || ins.userCount !== turn.baseline.userCount + 1) return false;
  if (turn.session !== 'coordinator' && !previousUserMatches(turn.baseline, ins)) return false;
  if (turn.marker) {
    if (!ins.markers.includes(turn.marker)) return false;
    if (turn.session === 'coordinator') return ins.lastUserFingerprint !== undefined
      ? submittedMatches(ins.lastUserText, turn.text, ins.lastUserFingerprint) : ins.lastUserText.includes(turn.marker);
    if (!ins.lastUserText.includes(turn.marker)) return false;
  }
  // A full-message fingerprint detects long-message changes beyond the preview.
  return submittedMatches(ins.lastUserText, turn.text, ins.lastUserFingerprint);
}

const REPLY_UNBOUND = '[COORDINATOR_REPLY_UNBOUND]';
function replyMatchesTurn(turn: ChatTurn, ins: ChatInspection): boolean {
  if (turn.kind !== 'adopt' || turn.session !== 'coordinator') return newPromptInHistory(turn, ins);
  const base = turn.baseline;
  return !!base && ins.userCount === base.userCount &&
    (base.adoptedUserFingerprint === undefined || ins.lastUserFingerprint === base.adoptedUserFingerprint);
}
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
// Claim checks and writes span multiple records. Serialize them across loop
// IDs and extension contexts, with a same-process queue for non-browser ports.
let configurationQueue: Promise<void> = Promise.resolve();
function withConfigurationLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (locks) return locks.request('browser-agent:loop-configuration', fn);
  const run = configurationQueue.then(fn);
  configurationQueue = run.then(() => undefined, () => undefined);
  return run;
}

export class ResearchLoopEngine {
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Stop intents (#265), recorded outside the step lock and read at every side-effect checkpoint. */
  private readonly stops = new StopSignals();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly t: LoopTiming;
  /** This instance's lease holder (one per worker generation, see ./durability.ts). */
  private readonly holderId: string;
  private readonly exactScheduling?: ExactScheduling;
  /** Durable per-project step leases (#174 D1); absent without a lease store. */
  private readonly steps?: StepLeases;
  /** Durability counters for diagnostics and benchmarks. */
  readonly durability: DurabilityStats = newDurabilityStats();

  constructor(private readonly d: LoopEngineDeps) {
    this.now = d.now ?? Date.now;
    this.newId = d.newId ?? (() => crypto.randomUUID());
    this.t = { ...DEFAULT_TIMING, ...d.timing };
    this.holderId = instanceHolder(d.orchestration?.holder ?? 'research-loop');
    if (d.orchestration) {
      this.steps = new StepLeases(d.orchestration.leases, this.holderId, this.now, this.durability);
      this.exactScheduling = new ExactScheduling(d.orchestration, this.holderId, this.now, this.durability, () => this.startableProjects(), () => this.heldAgents());
    }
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
      await this.saveIsolatedConfig(p);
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
      if (p.exactPoolLaunch && (!isExactMode(next) || !sameConversation(next.coordinatorUrl, p.config.coordinatorUrl))) throw new AgentError('INVALID_STATE', 'Stop the approved pool launch before changing protocol or coordinator.');
      // A wave never changes protocol halfway (exact mode).
      if ((next.protocol ?? 'structured') !== (p.config.protocol ?? 'structured') && (await this.unresolved(p)).length) {
        throw new AgentError('INVALID_STATE', 'Finish or stop the open round before changing the coordinator protocol.');
      }
      // An unlinked loop's rollover (#31) owns the coordinator conversation until it ends.
      if (!p.orchestration && localRolloverHolds(p) && !sameConversation(p.config.coordinatorUrl, next.coordinatorUrl)) {
        throw new AgentError('INVALID_STATE', 'A coordinator rollover is in progress: finish or cancel it before changing the coordinator conversation.');
      }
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
      const changedCoordinator = p.config.coordinatorUrl !== next.coordinatorUrl && p.initializedAt;
      // A user explicitly switching from the legacy setup flow to verbatim
      // copying must not resume a queued legacy setup or correction.
      const switchedToExact = !isExactMode(p.config) && isExactMode(next) && (p.phase === 'initializing' || p.phase === 'confirming_config');
      if (switchedToExact) {
        delete p.pendingTurnId;
        delete p.proposed;
        delete p.initializedAt;
        delete p.protocolV2BriefedAt;
        p.corrections = 0;
        p.phase = 'configured';
        p.status = 'draft';
      }
      p.config = next;
      if (input.autoContinue !== undefined) p.autoContinue = input.autoContinue;
      if (input.autoOpenOnSave !== undefined) p.autoOpenOnSave = input.autoOpenOnSave === true;
      delete p.blockedReason;
      await this.saveIsolatedConfig(p);
      if (changedCoordinator) {
        await this.event(p, 'warning', 'The coordinator conversation was changed. The new conversation has not been initialised; use "Initialize again" if it needs the setup message.');
      }
      if (switchedToExact) {
        await this.event(p, 'info', 'Switched to Exact mode before the first wave: the legacy setup is no longer active. Start reads the latest coordinator reply without typing.');
      }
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
    // A linked loop's coordinator generation is the pool's active one (rollover, #31).
    const link = detail.project.orchestration;
    const rp = link && (await this.d.orchestration?.registry.get(link.registryProjectId).catch(() => undefined));
    const folderId = link ? rp?.drive.folderId : detail.project.config.driveFolderId;
    const scheduler = link && this.d.orchestration?.scheduler;
    const state = scheduler ? await scheduler.store.load(scheduler.poolId).catch(() => undefined) : undefined;
    const ops = deriveOps(detail, this.now(), undefined, rp || undefined, { scheduler: state });
    // EXACT MODE HOOK: the roster the owner can assign a held prompt to (labels and IDs only).
    const exactRoster = isExactMode(detail.project.config) ? (await this.exactLoop().roster(detail.project).catch(() => [])).map((r) => ({ id: r.id, label: r.label, provider: r.provider, usable: r.usable, required: r.required })) : undefined;
    const p = detail.project;
    const importRelevant = isExactMode(p.config) && !!p.initializedAt && ['awaiting_user', 'paused'].includes(p.status) &&
      detail.rounds.length <= 1 && !detail.assignments.length;
    const importProblem = importRelevant
      ? firstReplyImportProblem(detail) ?? poolLaunchProblem(p, rp || undefined) ?? launchIntentProblem(p, rp || undefined)
      : undefined;
    return {
      ...(exactRoster && { exactRoster }),
      ...(importRelevant && importProblem && { importReplyProblem: importProblem }),
      ...(importRelevant && !importProblem && rp && { importPoolRevision: rp.revision }),
      ...detail,
      nextAction: nextAction(detail),
      ops,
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

  /** Owner-reviewed launch of a saved pool. No AI-proposed destination is saved.
   * Persist the launch before the existing session-check and dispatch machinery runs. */
  launchPool(id: string, input: PoolLaunchInput): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      const detail = (await this.d.repo.detail(id))!;
      if (!input || !['prepare', 'adopt'].includes(input.mode) || !Number.isInteger(input.waves) || input.waves < 1 || input.waves > 100) {
        throw new AgentError('INVALID_ACTION', 'Choose how to launch and a total of 1–100 waves.');
      }
      if (p.updatedAt !== input.expectedUpdatedAt || p.exactPoolLaunch || p.stopRequestedAt !== undefined ||
        !['draft', 'paused', 'awaiting_user'].includes(p.status) ||
        !['configured', 'initializing', 'confirming_config'].includes(p.phase) || p.currentRoundId || detail.rounds.length || detail.assignments.length ||
        detail.turns.some((t) => IN_FLIGHT.includes(t.state) || (t.state !== 'replied' &&
          (t.submittedAt !== undefined || t.ack || ['sent', 'unclear', 'interrupted', 'found_in_history', 'not_found_after_restart', 'user_sent'].includes(t.attemptLog?.at(-1)?.outcome ?? ''))))) {
        throw new AgentError('INVALID_STATE', 'Launch is only available before the first wave, with no unresolved send. Refresh; resume or reconcile existing work instead.');
      }
      const rp = p.orchestration ? await this.pool(p) : undefined;
      const problem = poolLaunchProblem(p, rp);
      if (problem) throw new AgentError('INVALID_ACTION', problem);
      if (rp!.revision !== input.registryRevision) throw new AgentError('INVALID_STATE', 'The saved researcher pool changed. Review it again.');
      const conflict = proposalProblem(input.proposal, p, rp!);
      if (conflict) throw new AgentError('INVALID_ACTION', conflict);
      await this.assertIsolated(id, p.config, rp!);
      if (await rolloverHolds(p, this.d.orchestration?.rollover)) throw new AgentError('INVALID_STATE', 'Finish the coordinator rollover before launching.');
      p.config = buildConfig(p.config, { projectName: p.config.projectName, coordinatorUrl: p.config.coordinatorUrl, protocol: 'exact', dispatchMode: 'sequential' });
      p.exactPoolLaunch = { registryProjectId: rp!.id, registryRevision: rp!.revision, requiredIds: requiredResearcherIds(rp!),
        ...(input.mode === 'prepare' && { briefing: poolBriefing(rp!) }) };
      p.autoContinue = input.waves > 1;
      p.autoContinueLimit = input.waves - 1;
      p.autoRoundsStarted = 0;
      delete p.pendingTurnId;
      delete p.proposed;
      delete p.protocolV2BriefedAt;
      await this.event(p, 'info', 'Owner approved a bounded Exact launch using the saved roster and destinations.');
      return this.exactInitialize(p);
    });
  }

  /** Sends the one-time setup message to the coordinator. Again only with `reinitialize`. */
  initialize(id: string, opts: { reinitialize?: boolean } = {}): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (TERMINAL.includes(p.status)) throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      if (p.exactPoolLaunch) throw new AgentError('INVALID_STATE', 'Use Resume or Request Next for the approved pool launch; do not initialize it again.');
      if (p.initializedAt && !opts.reinitialize) throw new AgentError('INVALID_STATE', 'This project is already initialised. Use "Initialize again" to send the setup message again.');
      if (p.phase === 'initializing' && p.pendingTurnId) throw new AgentError('INVALID_STATE', 'The setup message is already being handled.');
      if (p.currentRoundId && (await this.unresolved(p)).length) throw new AgentError('INVALID_STATE', 'Finish or stop the current round before initialising again.');
      await this.assertIsolated(p.id, p.config);
      // EXACT MODE HOOK: no setup message is ever typed; initialising only checks the sessions, then the loop starts.
      if (isExactMode(p.config)) return this.exactInitialize(p);
      const turn = await this.newTurn(p, 'coordinator', 'init', (m) => initPrompt(p.config, m), {});
      p.pendingTurnId = turn.id;
      // The setup message describes the v1 format: the next "Next" briefs the coordinator on v2 again (#35).
      delete p.protocolV2BriefedAt;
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
      delete p.proposed;
      await this.saveIsolatedConfig(p);
      await this.event(p, 'success', 'Configuration from the coordinator accepted.');
      await this.d.sessionTabs?.reconcile().catch(() => undefined);
      return this.beginSessionCheck(p);
    });
  }

  /** Explicit local recovery only. Re-check the saved destinations and run normal preflight. */
  importReply(id: string, input: ReplyImport): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      const detail = (await this.d.repo.detail(id))!;
      if (!input || input.expectedUpdatedAt !== p.updatedAt || this.stopping(p))
        throw new AgentError('INVALID_STATE', 'Review the held first wave again. No existing send can be replaced.');
      const recoveryProblem = firstReplyImportProblem(detail);
      if (recoveryProblem) throw new AgentError('INVALID_STATE', `Cannot import the first wave. ${recoveryProblem}`);
      const rp = await this.pool(p);
      const problem = poolLaunchProblem(p, rp) ?? launchIntentProblem(p, rp);
      if (problem || rp.revision !== input.registryRevision)
        throw new AgentError('INVALID_STATE', problem ?? 'The saved researcher pool changed. Review it again.');
      await this.assertIsolated(id, p.config, rp);
      if (await rolloverHolds(p, this.d.orchestration?.rollover))
        throw new AgentError('INVALID_STATE', 'Finish the coordinator rollover before importing.');
      const preview = previewReply(input.reply, await this.exactLoop().roster(p), rp.id);
      if (!preview.prompts) throw new AgentError('INVALID_ACTION', preview.error);
      p.exactPoolLaunch = { registryProjectId: rp.id, registryRevision: rp.revision,
        requiredIds: requiredResearcherIds(rp), pendingReply: input.reply };
      p.config.dispatchMode = 'sequential';
      p.autoContinue = false;
      p.autoContinueLimit = 0;
      p.autoRoundsStarted = 0;
      p.orchestration!.roundAfterCheck = true;
      await this.event(p, 'info', 'Owner approved a local reply for one wave. Checking sessions and Drive before dispatch.');
      return this.beginSessionCheck(p);
    });
  }

  /** Starts (or continues) the loop: checks sessions if needed, then asks the coordinator for assignments. */
  start(id: string): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (TERMINAL.includes(p.status)) throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      // EXACT MODE HOOK: there is no setup message, so "Start" on a new exact project checks the sessions and starts.
      if (!p.initializedAt && isExactMode(p.config)) {
        await this.assertIsolated(p.id, p.config);
        return this.exactInitialize(p);
      }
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
    return this.locked(id, async () => this.resumeHeld(await this.project(id)));
  }

  /**
   * Resume, under the loop's lock: held sessions are checked first, then the
   * loop continues where it stopped. `only`: just these sessions are checked
   * (their challenge is gone); the others stay held. While every remaining
   * hold is a researcher's CAPTCHA, the rest of the wave goes on (#157).
   */
  private async resumeHeld(p: LoopProject, only?: ReadonlySet<string>): Promise<LoopProject> {
    if (p.status !== 'paused' && p.status !== 'awaiting_user' && !(p.status === 'running' && p.attentionHold)) throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
    await this.assertIsolated(p.id, p.config);
    if (!only && !p.currentRoundId && await rolloverHolds(p, this.d.orchestration?.rollover)) {
      throw new AgentError('INVALID_STATE', 'Finish or cancel the coordinator rollover before resuming. Nothing was sent.');
    }
    const retryFirstRead = !only && p.phase === 'ready' && !p.currentRoundId && isExactMode(p.config) &&
      canRetryFirstExactRead((await this.d.repo.detail(p.id))!);
    const before = p.attentionHold?.sessions ?? [];
    // A session that needed the owner (#66) is checked again before anything else happens.
    if (p.attentionHold) {
      const still = await this.recheckAttention(p, only);
      const nothingNew = p.status === 'running' && p.attentionHold?.sessions.length === before.length;
      if (still.length && (nothingNew || !holdsOnlyItsSessions(p))) {
        p.blockedReason = `${STILL_HELD} ${still.join(' ')} Nothing was sent. Fix it, then resume again.`;
        await this.save(p);
        await this.event(p, 'error', p.blockedReason);
        return p;
      }
      if (p.attentionHold) p.attentionHold.reason = sessionHoldReason(p.attentionHold.sessions, true);
      else await this.event(p, 'info', 'The sessions that needed attention check out again.');
    }
    p.status = p.phase === 'confirming_config' ? 'awaiting_user' : 'running';
    if (p.attentionHold) p.blockedReason = p.attentionHold.reason;
    else delete p.blockedReason;
    // An explicit Resume opens a fresh bounded retry window only for a
    // coordinator send known to have failed before clicking. Uncertain or
    // acknowledged turns still require their existing reconciliation path.
    if (!only && (p.phase === 'initializing' || p.phase === 'requesting_next')) {
      const turn = await this.coordinatorTurn(p);
      if (turn?.state === 'failed' && turn.kind !== 'adopt' && !turn.submittedAt && !turn.ack &&
          turn.attemptLog?.at(-1)?.outcome === 'not_sent' && mayTypeWithoutConfirmation(turn)) {
        await this.retryTurn(p, turn, false);
      }
    }
    // Explicit Resume can recover a saved exact wave after a pre-click
    // editor failure. Require agreement from both ledgers. Keep all existing
    // history, leases, identity checks and post-click reconciliation intact.
    if (!only && p.phase === 'researching' && p.currentRoundId && isExactMode(p.config)) {
      const detail = await this.d.repo.detail(p.id);
      for (const a of detail?.assignments ?? []) {
        const x = a.exact;
        if (a.roundId !== p.currentRoundId || a.status !== 'failed' || a.submittedAt || a.artifact ||
            !x || x.skipped || x.hold || x.submitVerified || x.send?.state !== 'not_sent' || x.send.owner) continue;
        const t = detail?.turns.find(turn => turn.id === a.turnIds.at(-1));
        if (!t || t.id !== x.send.turnId || t.assignmentId !== a.id || t.roundId !== a.roundId ||
            t.kind !== 'research' || t.state !== 'failed' || t.submittedAt || t.ack || !t.baseline ||
            t.text !== a.prompt || t.fingerprint !== x.send.fingerprint || t.researcherId !== x.researcherId ||
            t.attemptLog?.at(-1)?.outcome !== 'not_sent' || !mayTypeWithoutConfirmation(t)) continue;
        await this.retryTurn(p, t, false);
        await this.syncAssignment(t, a);
      }
    }
    // Blocked turns (sign-in, CAPTCHA, changed conversation) are checked again from where they stopped.
    resetBlocked(p, this.now());
    await this.unblockAll(p, new Set(before.filter((h) => !sessionHeld(p, h)).map(attentionKey)));
    if (retryFirstRead) {
      await this.event(p, 'info', 'Retrying the first coordinator reply. No coordinator message will be sent.');
      await this.newRound(p);
    }
    await this.save(p);
    if (!retryFirstRead || p.status === 'running') await this.event(p, 'info', p.attentionHold ? `Resumed. ${p.attentionHold.reason}` : 'Resumed.');
    return this.step(p);
  }

  /**
   * Completed human-verification checks (#157): a session held only by one
   * continues through the same path as the owner's Resume, once its bound tab
   * shows the conversation again. `tabId`: only loops held on that tab (it
   * finished loading); without it every held loop (one-minute alarm).
   *
   * Reads the bound tab only: nothing is opened, navigated or typed while
   * looking. Loops the owner paused, holds of any other kind and repeated
   * checks always wait for the owner. Returns the loops where a session continued.
   */
  async checkChallengeHolds(tabId?: number): Promise<string[]> {
    if (!this.d.chat.peek) return [];
    const held = (await this.d.repo.listProjects()).filter((p) => this.challengeTabs(p).some((t) => tabId === undefined || t.tabId === tabId));
    if (!held.length || !(await this.d.autoResumeChallenges?.().catch(() => false))) return [];
    const resumed: string[] = [];
    await Promise.all(
      held.map(({ id }) =>
        this.locked(id, async () => {
          const p = await this.project(id);
          if (!(await this.onlyChallengeLeft(p))) return;
          const gone = await this.challengesGone(p);
          // Some sessions still held: the others continue only where a hold keeps just its own session waiting.
          if (!gone.size || (gone.size < p.attentionHold!.sessions.length && !holdsOnlyItsSessions(p))) return;
          await this.event(p, 'info', 'The human-verification check is gone: continuing by itself.');
          await this.resumeHeld(p, gone);
          resumed.push(id);
        }).catch((e: unknown) => log.warn('challenge check failed', { project: id, error: redactConversationUrls(toActionError(e).message) })),
      ),
    );
    return resumed;
  }

  /** First-time CAPTCHA holds and their bound tabs; empty when the loop waits for anything the owner must resume. */
  private challengeTabs(p: LoopProject): { hold: AttentionSession; tabId: number | undefined }[] {
    const holds = p.attentionHold?.sessions ?? [];
    const isolated = holdsOnlyItsSessions(p);
    if (this.stopping(p) || p.proposed || !(p.status === 'running' ? isolated : p.status === 'awaiting_user' && (isolated || holds.every((h) => h.kind === 'captcha')))) return [];
    return holds.filter((h) => h.kind === 'captcha' && !h.repeated)
      .map((hold) => ({ hold, tabId: hold.researcherId ? p.researcherTabs?.[hold.researcherId] : p.tabs[hold.session] }));
  }

  /** Whether the CAPTCHA is all the loop waits for: no other message needs the owner, and no later problem replaced the reason. */
  private async onlyChallengeLeft(p: LoopProject): Promise<boolean> {
    if (!this.challengeTabs(p).length) return false;
    // The rest of the wave is working: only the held session waits.
    if (p.status === 'running') return true;
    const held = new Set(p.attentionHold!.sessions.map(attentionKey));
    const coordinator = await this.coordinatorTurn(p);
    const latest = coordinator ? [coordinator] : [];
    for (const a of await this.unresolved(p)) {
      if (a.v2 && !a.v2.required) continue;
      const t = await this.d.repo.getTurn(a.turnIds.at(-1) ?? '');
      if (t) latest.push(t);
    }
    if (latest.some((t) => t.state === 'uncertain' || t.state === 'failed' || t.state === 'timed_out' ||
      (t.state === 'blocked' && !(held.has(attentionKey(t)) && (t.blockKind === 'auth' || holdsOnlyItsSessions(p)))))) return false;
    const why = p.blockedReason ?? '';
    // The coordinator's own problem handling words the reason from its message (coordinatorProblem).
    return why === p.attentionHold!.reason || why.startsWith(STILL_HELD) || (held.has('coordinator') && !!coordinator?.error && why.endsWith(coordinator.error));
  }

  /** The held sessions (`attentionKey`) whose bound tab shows the conversation again, without a check. */
  private async challengesGone(p: LoopProject): Promise<Set<string>> {
    const gone = new Set<string>();
    for (const { hold, tabId } of this.challengeTabs(p)) {
      const url = hold.researcherId ? await this.researcherUrl(p, hold.researcherId).catch(() => undefined) : urlOf(p.config, hold.session);
      if (!url || tabId === undefined) continue;
      const ins = await this.d.chat.peek?.(tabId, url, SESSION_PLATFORM[hold.session]).catch(() => undefined);
      if (ins?.composer.found && !ins.blocker && !pageAttention(ins, url, SESSION_LABEL[hold.session])) gone.add(attentionKey(hold));
    }
    return gone;
  }

  async stop(id: string): Promise<LoopProject> {
    // The intent is recorded before the lock is taken (#265): a step already running sends nothing more,
    // and its in-flight page operations stop being awaited, so the lock is released promptly.
    // Recorded synchronously, before any read: a latch on a loop that already ended changes nothing (it is terminal).
    this.stops.request(id);
    return this.finishStop(id);
  }

  /** The stored part of a stop, under the step lock. The stop intent is already recorded. */
  private finishStop(id: string): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (TERMINAL.includes(p.status)) throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      p.status = 'stopped';
      p.stopRequestedAt ??= this.now();
      const round = p.currentRoundId ? await this.d.repo.getRound(p.currentRoundId) : undefined;
      if (round && round.state !== 'completed' && round.state !== 'final') {
        round.state = 'stopped';
        round.finishedAt = this.now();
        await this.d.repo.putRound(round);
      }
      await this.save(p);
      const open = await this.unresolved(p);
      // Researcher pools: the stopped loop gives its conversations and scheduler slots back.
      if (p.orchestration) await this.finishWave(open, { drop: true }).catch((e: unknown) => log.warn('releasing pool work failed', { project: p.id, error: toActionError(e).message }));
      if (isExactMode(p.config)) await this.cleanStoppedExactWork(p);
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
      const open = await this.blocking(p);
      if (open.length) throw new AgentError('INVALID_STATE', `Not yet: ${open.map((a) => `${SESSION_LABEL[a.agent]} (${a.researchId})`).join(', ')} still ${open.length === 1 ? 'has' : 'have'} no verified document.`);
      const round = p.currentRoundId ? await this.d.repo.getRound(p.currentRoundId) : undefined;
      if (round?.state === 'reconciling' && p.blockedReason?.startsWith('[COORDINATOR_WAVE_ACK]')) throw new AgentError('INVALID_STATE', p.blockedReason);
      if (round?.state === 'reconciling') throw new AgentError('INVALID_STATE', `Wave ${round.researchId ?? ''} waits for the master register to record its verified documents. Fix the register, then resume to check it again.`);
      if (awaitingImportedDispatch(p, round)) throw new AgentError('INVALID_STATE', 'An approved reply is saved. Resume it before requesting another wave.');
      if (round && round.state !== 'completed') throw new AgentError('INVALID_STATE', 'The coordinator has already been asked; wait for its reply.');
      const gate = await this.deliveryGate(p);
      if (gate) throw new AgentError('INVALID_STATE', gate);
      // The owner asked: the continuous-mode budget starts again from this round.
      p.autoRoundsStarted = 0;
      p.status = 'running';
      delete p.blockedReason;
      await this.newRound(p);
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
      const exactRound = turn.roundId ? await this.d.repo.getRound(turn.roundId) : undefined;
      if (exactRound?.exact?.source === 'rollover' && !sameConversation(turn.url, p.config.coordinatorUrl)) {
        if (!(await this.exactLoop().rereadLatest(p, exactRound))) return p;
      } else if (turn.state === 'replied' && exactRound?.exact) {
        // EXACT MODE HOOK: no correction is typed; the coordinator's latest finished reply is read again.
        if (!turn.error) throw new AgentError('INVALID_STATE', 'The coordinator has nothing to retry.');
        if (!(await this.exactLoop().rereadLatest(p, exactRound, true))) return p;
      } else if (exactRound?.exact && turn.state === 'blocked' && turn.submittedAt && turn.error?.startsWith(REPLY_UNBOUND)) {
        // The owner wrote in this conversation after the saved prompt, so that prompt can never be the
        // latest again. They checked the exchange and asked: its latest reply is read. Nothing is typed.
        if (!(await this.exactLoop().rereadLatest(p, exactRound, true))) return p;
        turn.state = 'failed';
        turn.error = `Superseded: you asked to read the coordinator's latest reply instead. ${turn.error}`;
        turn.updatedAt = this.now();
        await this.d.repo.putTurn(turn);
      } else if (turn.state === 'replied') {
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
      // The owner acted; the page is checked again before anything is typed (stepTurn).
      this.releaseHold(p, turn);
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
  retryAgent(projectId: string, agent: LoopAgent, opts: { assignmentId?: string; turnId?: string; confirmDuplicate?: boolean } = {}): Promise<LoopProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      const candidates = (await this.unresolved(p)).filter((x) => x.agent === agent && x.roundId === p.currentRoundId && !x.exact?.skipped);
      if (opts.assignmentId === undefined && candidates.length > 1) throw new AgentError('INVALID_STATE', 'Several assignments are waiting. Select the researcher card to retry.');
      const a = opts.assignmentId === undefined ? candidates[0] : candidates.find(x => x.id === opts.assignmentId);
      if (!a) throw new AgentError('INVALID_STATE', `${SESSION_LABEL[agent]} has nothing to retry for that assignment.`);
      const turn = await this.d.repo.getTurn(a.turnIds.at(-1)!);
      if (!turn) throw new AgentError('NOT_FOUND', 'Message not found.');
      if (opts.turnId !== undefined && turn.id !== opts.turnId) throw new AgentError('INVALID_STATE', 'The message changed. Refresh the researcher card before retrying.');
      if (a.exact?.hold) throw new AgentError('INVALID_STATE', 'Resolve the hold in the Exact wave card before retrying.');
      if (a.exact && (turn.state === 'uncertain' || (turn.state === 'failed' && (turn.submittedAt || turn.ack || a.exact.submitVerified || a.exact.send?.state === 'unknown' || a.exact.send?.state === 'sent' || a.exact.send?.state === 'intent')))) {
        throw new AgentError('INVALID_STATE', 'This Exact prompt may already have been delivered. Reconcile its conversation before retrying.');
      }
      // The owner acted on this agent: its blocked capabilities are checked again (#41).
      resetBlocked(p, this.now(), agent);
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
      this.releaseHold(p, turn);
      await this.save(p);
      await this.event(p, 'info', `Retrying ${SESSION_LABEL[agent]} (${a.researchId}).`, { session: agent, assignmentId: a.id });
      return this.step(p);
    });
  }

  /** The owner retried this session: its hold ends. Other researchers' CAPTCHA holds keep their own sessions waiting (#157). */
  private releaseHold(p: LoopProject, turn: ChatTurn): void {
    if (!p.attentionHold) return;
    const was = p.attentionHold.reason;
    p.attentionHold = { ...p.attentionHold, sessions: p.attentionHold.sessions.filter((h) => attentionKey(h) !== attentionKey(turn)) };
    if (holdsOnlyItsSessions(p)) p.blockedReason = p.attentionHold.reason = sessionHoldReason(p.attentionHold.sessions, true);
    else {
      delete p.attentionHold;
      if (p.blockedReason === was) delete p.blockedReason;
    }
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
    // EXACT MODE HOOK: an `adopt` turn typed nothing, so there is nothing to send again.
    if (prev.kind === 'adopt') throw new AgentError('INVALID_STATE', 'Nothing was typed to the coordinator for this wave; use "Ask coordinator again" to read its latest reply again.');
    const turn = await this.newTurn(p, prev.session, prev.kind, (m) => (prev.marker && m ? prev.text.split(prev.marker).join(m) : prev.text), {
      ...(prev.roundId && { roundId: prev.roundId }),
      ...(prev.assignmentId && { assignmentId: prev.assignmentId }),
      key: `${prev.id}:resend`,
      ...(!prev.marker && { noMarker: true }),
      ...(prev.researcherId && { researcherId: prev.researcherId }),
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
      // EXACT MODE HOOK: the extension types nothing of its own into a researcher conversation.
      if (a.exact || isExactMode(p.config)) throw new AgentError('INVALID_STATE', 'Exact mode types only the coordinator\'s prompts: ask the researcher yourself in its conversation, then use "Check Drive".');
      const last = await this.d.repo.getTurn(a.turnIds.at(-1)!);
      if (!last || last.state !== 'replied') throw new AgentError('INVALID_STATE', `Wait for ${SESSION_LABEL[a.agent]} to finish before asking it to publish.`);
      // Bounded remediation (#41): a few short follow-ups for the same assignment, then only the owner acts.
      const asked = (await Promise.all(a.turnIds.map((id) => this.d.repo.getTurn(id)))).filter((t) => t?.kind === 'publication_followup').length;
      if (asked >= MAX_PUBLICATION_FOLLOWUPS) {
        throw new AgentError('INVALID_STATE', `${SESSION_LABEL[a.agent]} was already asked ${asked} times to publish ${a.researchId}. Check its Drive access yourself, then confirm the document or stop the round; it is not asked again automatically.`);
      }
      const problem = a.verification.lastMessage ?? 'the document was not found.';
      const v2 = a.v2;
      const turn = await this.newTurn(p, a.agent, 'publication_followup', (m) => (v2 ? researcherFollowup({ ...a, v2 }, m, problem) : publicationFollowup(a, m, problem)), {
        roundId: a.roundId,
        assignmentId: a.id,
        key: `${a.idempotencyKey}:pub:${a.turnIds.length}`,
        ...(v2 && { researcherId: v2.agentId }),
      });
      a.turnIds.push(turn.id);
      a.status = 'prompt_prepared';
      delete a.deliveryHold;
      a.updatedAt = this.now();
      await this.d.repo.putAssignment(a);
      if (p.status === 'awaiting_user') p.status = 'running';
      await this.save(p);
      await this.event(p, 'info', `Asking ${SESSION_LABEL[a.agent]} to publish ${a.researchId}.`, { session: a.agent, assignmentId: a.id });
      return this.step(p);
    });
  }

  /** Read-only Drive recheck. An explicit Resume is required to release a held loop. */
  verifyNow(id: string): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      // A rejected first round can also have a saved approval in preflight.
      // Verify is read-only even then: never release the hold or dispatch.
      const current = p.currentRoundId ? await this.d.repo.getRound(p.currentRoundId) : undefined;
      const beforeDispatch = current?.state === 'requesting' && current.exact && current.exact.recordedAt === undefined;
      if (beforeDispatch || awaitingImportedDispatch(p, current) || (!p.currentRoundId && !(await this.d.repo.detail(id))?.rounds.length)) {
        const check = await this.checkDriveDestination(p);
        if (!check.ok) throw new AgentError('DATA_SOURCE_ERROR', check.message);
        return p;
      }
      for (const a of await this.unresolved(p)) {
        // M03: "Recheck Drive" also re-runs a delivery held for the owner (misplaced file moved, duplicate removed, package completed).
        const held = a.status === 'manual_intervention' && !!a.deliveryHold && a.deliveryHold.kind !== 'blocker' && !!a.researchDoneAt;
        if (a.status === 'waiting_for_publication' || a.status === 'publication_reported' || (a.status === 'timed_out' && a.researchDoneAt) || held) {
          a.verification.nextAt = this.now();
          if (a.status === 'timed_out' || held) {
            a.status = a.report ? 'publication_reported' : 'waiting_for_publication';
            a.verification.startedAt = this.now();
          }
          await this.d.repo.putAssignment(a);
        }
      }
      await this.verifyPending(p, true);
      return this.project(id);
    });
  }

  /**
   * Fallback when the extension cannot read the document (another account's
   * Drive, an integration-owned file): the user opened it and confirms it.
   * Recorded as user-attested, never as an API verification.
   */
  attestPublication(assignmentId: string, url: string): Promise<LoopProject> {
    return this.lockedAssignment(assignmentId, async (p, a) => {
      if (a.artifact && !a.exact?.documentProblem) throw new AgentError('INVALID_STATE', 'This document is already verified.');
      // EXACT MODE HOOK: the owner's pick only attributes; the document is still checked in Drive.
      if (a.exact) {
        const fileId = parseDriveFileId(url);
        if (!fileId) throw new AgentError('INVALID_ACTION', 'Paste the Google Docs or Drive link of the document.');
        await this.exactLoop().resolve(p, a, { kind: 'pick', fileId });
        if (p.status === 'awaiting_user') p.status = 'running';
        await this.save(p);
        return this.step(p);
      }
      // The register gate (#38) counts only receipts the extension verified itself.
      if (a.v2) throw new AgentError('INVALID_STATE', 'Researcher-pool assignments need a receipt verified in Drive by the extension. Make the document readable to the connected Google account, then use "Check Drive".');
      const last = await this.d.repo.getTurn(a.turnIds.at(-1)!);
      if (!last || last.state !== 'replied') throw new AgentError('INVALID_STATE', `${SESSION_LABEL[a.agent]} has not finished yet.`);
      const fileId = parseDriveFileId(url);
      if (!fileId) throw new AgentError('INVALID_ACTION', 'Paste the Google Docs or Drive link of the document.');
      const detail = (await this.d.repo.detail(p.id))!;
      if (detail.assignments.some((x) => x.id !== a.id && x.artifact?.fileId === fileId)) throw new AgentError('INVALID_ACTION', 'That document already counts for another assignment.');
      a.artifact = { fileId, name: a.expectedFile, mimeType: '', webViewLink: `https://drive.google.com/file/d/${fileId}/view`, modifiedTime: '', method: 'user_attested', content: 'not_checked', verifiedAt: this.now() };
      // Recorded as an owner-attested receipt: projects that require independent verification still block on it (#8).
      const round = await this.d.repo.getRound(a.roundId);
      a.poolReceipt = legacyReceipt(a, a.artifact, waveBinding(round ?? { id: a.roundId, projectId: p.id }), a.submittedAt ?? a.createdAt, this.now());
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

  private saveIsolatedConfig(p: LoopProject): Promise<void> {
    return withConfigurationLock(async () => {
      await this.assertIsolated(p.id, p.config);
      await this.save(p);
    });
  }

  /** Refuses a configuration that shares a conversation with another unfinished project (#43). */
  private async assertIsolated(id: string, config: LoopConfig, linking?: RegistryProject): Promise<void> {
    const projects = await this.d.repo.listProjects();
    // Linked loops type into their pool's conversations, which their own configuration does not list (#36).
    const pools = new Map<string, { session: LoopSessionKey; url: string }[]>();
    const poolOf = (rp: RegistryProject) => rp.researchers.flatMap((r) => (r.conversationUrl ? [{ session: r.provider, url: r.conversationUrl }] : []));
    for (const x of projects) {
      const rp = x.orchestration && !TERMINAL.includes(x.status) ? await this.d.orchestration?.registry.get(x.orchestration.registryProjectId) : undefined;
      if (rp) pools.set(x.id, poolOf(rp));
    }
    if (linking) pools.set(id, poolOf(linking));
    const conflict = conversationConflict(id, config, projects, pools);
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

  /**
   * Stops every unfinished loop at once. Nothing new is sent; work already on the platforms continues there.
   *
   * Every stop intent is recorded first, before any lock is awaited (#265): from then on no project types or
   * sends anything. The stored stops then run concurrently, so one project's slow page never delays another's.
   * A project whose step is still busy after `stopAckMs` is acknowledged as `stopping`; its stop completes when
   * the step ends (it sends nothing meanwhile, and a restart finishes it from `stopRequestedAt`).
   */
  async emergencyStopAll(): Promise<{ stopped: string[]; stopping: string[]; failed: { id: string; error: string }[] }> {
    const stopped: string[] = [];
    const stopping: string[] = [];
    const failed: { id: string; error: string }[] = [];
    const open = (await this.d.repo.listProjects()).filter((p) => !TERMINAL.includes(p.status));
    for (const p of open) this.stops.request(p.id);
    const pending = { done: false as const };
    await Promise.all(
      open.map(async (p) => {
        const done = this.finishStop(p.id).then(async (s) => {
          await this.event(s, 'error', 'Emergency stop: every research loop was stopped by the owner.');
          return s;
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<typeof pending>((r) => (timer = setTimeout(() => r(pending), this.t.stopAckMs)));
        try {
          const r = await Promise.race([done, late]);
          if (r === pending) {
            stopping.push(p.id);
            done.catch((e: unknown) => log.warn('emergency stop completed with an error', { project: p.id, error: redactConversationUrls(toActionError(e).message) }));
          } else stopped.push(p.id);
        } catch (e) {
          // Already finished meanwhile (completed or failed): nothing more could be sent by it anyway.
          failed.push({ id: p.id, error: toActionError(e).message });
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    await this.d.admission?.clear();
    return { stopped, stopping, failed };
  }

  /* ================================ driving ================================ */

  /**
   * One step for every running project (timer, alarm, startup, settle notification).
   * Projects are stepped concurrently (#174): each has its own lock, and what
   * may be sent is still decided by leases, the shared scheduler (compare-and-set),
   * budgets, usage-limit holds and the owner's approvals. One project's slow page
   * or Drive check no longer delays the others.
   */
  async tick(): Promise<void> {
    const projects = await this.d.repo.listProjects();
    const scheduler = this.d.orchestration?.scheduler;
    let schedulerState: Promise<SchedulerState | undefined> | undefined;
    await this.d.admission?.sync(projects, this.now(), (p) =>
      this.waitsForResearcher(p, () => schedulerState ??= scheduler?.store.load(scheduler.poolId) ?? Promise.resolve(undefined)),
    );
    await Promise.all(
      projects.map(async (p) => {
        // A stop requested before a restart (#265) is finished first; the loop takes no other step.
        if (p.stopRequestedAt !== undefined && !TERMINAL.includes(p.status)) {
          this.stops.request(p.id);
          await this.finishStop(p.id).catch((e: unknown) => log.warn('finishing a requested stop failed', { project: p.id, error: redactConversationUrls(toActionError(e).message) }));
          return;
        }
        // A coordinator rollover (#31) is followed whatever the loop's status: the owner may have paused it.
        if (p.orchestration?.rollover && !p.orchestration.rollover.settled) {
          await this.locked(p.id, async () => this.fenced(p.id, async () => this.stepRollover(await this.project(p.id), false))).catch((e: unknown) => log.warn('rollover step failed', { project: p.id, error: redactConversationUrls(toActionError(e).message) }));
        }
        if (p.status !== 'running') return;
        await this.advance(p.id).catch((e: unknown) => log.warn('loop step failed', { project: p.id, error: redactConversationUrls(toActionError(e).message) }));
      }),
    );
  }

  /**
   * A wave yields its slot if all unfinished work requires the owner or has a
   * live cooldown on a turn that has never been submitted. An in-flight send
   * still gets its normal reconciliation and polling.
   */
  private async waitsForResearcher(p: LoopProject, schedulerState: () => Promise<SchedulerState | undefined>): Promise<boolean> {
    if (p.phase !== 'researching' || !p.currentRoundId) return false;
    const detail = await this.d.repo.detail(p.id, 1);
    if (!detail) return false;
    const open = detail.assignments.filter((a) => a.roundId === p.currentRoundId && !a.exact?.skipped && !resolvedForBarrier(a));
    if (!open.length) return false;
    const waiting = open.filter((a) => !FAILED_ASSIGNMENT.includes(a.status));
    if (!waiting.length) return true;
    if (!p.orchestration) return false;
    const state = await schedulerState();
    if (!state?.cooldowns.length) return false;
    const now = this.now();
    return waiting.every((a) => {
      if (a.status !== 'prompt_prepared' || a.submittedAt !== undefined || a.exact?.send?.state === 'unknown') return false;
      const turn = detail.turns.find((t) => t.id === a.turnIds.at(-1));
      const key = turn && conversationKeyOf(turn.url) || a.v2?.conversationKey;
      return !!key && (!turn || turn.state === 'pending' && neverTyped(turn)) && !!activeCooldown(state, key, a.agent, now);
    });
  }

  /** After a restart: running loops continue from their stored state. Interrupted sends are checked on the page. */
  async recover(): Promise<void> {
    const stuck = await this.d.repo.listTurnsByState('submitting');
    if (stuck.length) log.info('loop recovery: messages interrupted while sending', { count: stuck.length });
    if (this.exactScheduling) {
      for (const p of await this.d.repo.listProjects()) {
        if (p.status === 'stopped' && isExactMode(p.config)) await this.cleanStoppedExactWork(p);
      }
    }
    await this.tick();
  }

  private async cleanStoppedExactWork(p: LoopProject): Promise<void> {
    await this.exactScheduling?.finish(p).catch((e: unknown) =>
      log.warn('releasing exact pool work failed', { project: p.id, error: toActionError(e).message }),
    );
  }

  advance(id: string): Promise<LoopProject> {
    return this.locked(id, async () => this.step(await this.project(id)));
  }

  /** Runs `fn` holding the project's durable step lease (#174 D1); skipped while another worker holds it. */
  private fenced<T>(id: string, fn: () => Promise<T>, refused?: () => T): Promise<T | undefined> {
    return this.steps ? this.steps.run(id, fn, () => refused?.()) : fn();
  }

  private async step(p: LoopProject): Promise<LoopProject> {
    if (p.status !== 'running' || this.stopping(p)) return p;
    return (await this.fenced(
      p.id,
      // Read again once the step lease is held: another worker may have stepped the project meanwhile.
      async () => this.stepHeld(refreshInPlace(p, await this.project(p.id))),
      () => {
        this.d.schedule?.(this.t.pollIntervalMs);
        return p;
      },
    ))!;
  }

  private async stepHeld(p: LoopProject): Promise<LoopProject> {
    if (p.status !== 'running' || this.stopping(p)) return p;
    // Project admission (item 62): a queued loop takes no research step until a slot frees.
    if (this.d.admission && !(await this.d.admission.mayStep(p, this.now()))) {
      this.d.schedule?.(this.t.pollIntervalMs);
      return p;
    }
    try {
      if (p.exactPoolLaunch) {
        const problem = launchIntentProblem(p, await this.pool(p).catch(() => undefined));
        if (problem || !isExactMode(p.config)) {
          await this.block(p, problem ?? 'The approved launch requires Exact mode.');
          return p;
        }
      }
      switch (p.phase) {
        case 'ready':
          // Older workers could stop after recording successful preflight and
          // before consuming an approved import. Resume that explicit intent.
          if (isExactMode(p.config) && p.orchestration?.roundAfterCheck && p.exactPoolLaunch?.pendingReply !== undefined) {
            delete p.orchestration.roundAfterCheck;
            await this.newRound(p);
            await this.save(p);
          }
          break;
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
          await this.waitForHeldOnly(p);
          break;
        case 'reconciling':
          await this.stepReconcile(p);
          break;
        default:
          break;
      }
    } catch (e) {
      const err = toActionError(e);
      // The owner stopped the loop mid-step (#265): the stop itself records the outcome; nothing is blocked.
      if (isStopRequested(e)) log.info('loop step ended by a stop', { project: p.id });
      // Another worker changed shared state first (#174 D1, D3): stepped again later, nothing is blocked.
      else if (transientStepError(e, this.durability)) log.info('loop step deferred', { project: p.id, error: redactConversationUrls(err.message) });
      else {
        log.warn('loop step error', { project: p.id, error: redactConversationUrls(err.message) });
        await this.block(p, `Unexpected problem: ${err.message}`);
      }
    }
    if (p.status === 'running' && !this.stopping(p)) this.d.schedule?.(this.t.pollIntervalMs);
    return p;
  }

  /* ---------------------------- stop checkpoints (#265) ---------------------------- */

  /** Whether the owner's stop was requested for this loop, here or (stored) by another worker or before a restart. */
  private stopping(p: Pick<LoopProject, 'id' | 'stopRequestedAt'>): boolean {
    return this.stops.requested(p.id) || p.stopRequestedAt !== undefined;
  }

  /**
   * The checkpoint right before an external side effect (typing, Send, a confirmation answer, a handoff):
   * throws StopRequestedError when the stop was requested in this worker, or is stored (another worker,
   * or a restart) on the project record, read fresh.
   */
  private async checkpoint(id: string): Promise<void> {
    this.stops.checkpoint(id);
    const stored = await this.d.repo.getProject(id);
    if (stored && (stored.stopRequestedAt !== undefined || stored.status === 'stopped')) {
      this.stops.request(id);
      throw new StopRequestedError(false);
    }
  }

  /** The browser driver for one loop's steps: stopped with the loop (see ./stopSignals.ts). */
  private chatOf(id: string): ChatDriver {
    return stoppableChat(this.d.chat, this.stops.signal(id));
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

  /** Read-only destination check shared by preflight and the explicit pre-wave Verify Drive action. */
  private async checkDriveDestination(p: LoopProject): Promise<FolderCheck> {
    const folderId = p.orchestration ? (await this.pool(p).catch(() => undefined))?.drive.folderId : p.config.driveFolderId;
    if (!folderId) return { ok: false, reason: 'missing', message: p.orchestration ? 'The researcher pool has no Google Drive folder.' : 'No Google Drive folder is configured.' };
    // Account binding applies before any Drive read, including a manual preflight.
    if (p.orchestration) {
      const held = await this.accountHold(p, p.orchestration.registryProjectId);
      if (held) return { ok: false, reason: held === 'busy' ? 'error' : 'auth', message: held === 'busy' ? 'Google account verification is busy. Retry shortly.' : held };
    }
    const check = await this.d.verifier.checkFolder(folderId, !!p.orchestration || isExactMode(p.config) || p.config.verification.mode === 'content');
    const exact = isExactMode(p.config);
    if (!check.ok || (!p.orchestration && !exact)) return check;
    // Folder metadata does not establish listing access. Run the same read as the
    // dispatch baseline (root, researcher folders, subfolders) and discard it.
    const port = this.d.orchestration?.drive ?? this.recheckPort();
    if (!port) return { ok: false, reason: 'auth', message: 'Connect Google Drive so the research folder can be listed.' };
    try {
      const scope = (exact && await this.exactLoop().scope(p)) || { rootFolderId: folderId };
      const problem = await exactFolderScopeProblem(port, scope);
      if (problem) return { ok: false, reason: 'error', message: problem };
      const b = await baselineFolder(port, baselineFolders(scope), this.now(), { excludedFolders: scope.excludedFolders });
      if (!b.ok) return { ok: false, reason: b.reason === 'not_found' ? 'missing' : b.reason, message: b.message };
      if (b.baseline.truncated) return { ok: false, reason: 'error', message: 'The Google Drive folder listing is incomplete, so a wave could not be dispatched.' };
      return check;
    } catch (e) {
      const err = toActionError(e);
      return { ok: false, ...driveAccessDiagnostic(err.code, err.details, 'The Google Drive folder listing') };
    }
  }

  /** Opens each conversation, confirms it is the configured one and usable, and checks the Drive folder. */
  private async checkSessions(p: LoopProject): Promise<void> {
    const launchProblem = p.exactPoolLaunch && launchIntentProblem(p, await this.pool(p).catch(() => undefined));
    if (launchProblem) return this.block(p, launchProblem);
    // The hub's queue is full: a wait, not an owner hold. The next step asks again.
    if (p.orchestration && (await this.accountHold(p, p.orchestration.registryProjectId)) === 'busy') return;
    const problems: string[] = [];
    // A linked loop sends research to the pool's researchers, not to its two configured agents.
    const keys: LoopSessionKey[] = p.orchestration ? ['coordinator'] : ['coordinator', ...LOOP_AGENTS];
    for (const key of keys) {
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
    if (p.orchestration) problems.push(...(await this.checkPool(p)));
    const f = await this.checkDriveDestination(p);
    if (!f.ok) problems.push(`Google Drive: ${f.message}`);
    else await this.event(p, 'info', `Google Drive folder "${f.name}" is accessible.`);
    if (problems.length) return this.block(p, problems.join(' '));
    p.phase = 'ready';
    // Keep the durable preflight phase until the approved import has been
    // adopted. An interrupted worker can repeat the read-only checks.
    if (p.exactPoolLaunch?.pendingReply === undefined) await this.save(p);
    await this.event(p, 'success', 'All sessions are accessible.');
    const asked = p.orchestration?.roundAfterCheck === true;
    if (p.orchestration) delete p.orchestration.roundAfterCheck;
    if (p.autoContinue || asked) {
      await this.newRound(p);
      await this.save(p);
    } else p.status = 'awaiting_user';
    await this.save(p);
  }

  /**
   * The pool half of the session check (linked loops): opens every enabled
   * researcher's conversation, by researcher ID, and records what it found.
   * A required researcher that cannot be used stops the check; an optional
   * one is a warning, since the wave barrier does not wait for it. A
   * conversation at its usage limit is usable: its work waits for the
   * cooldown. Returns the problems that block.
   */
  private async checkPool(p: LoopProject): Promise<string[]> {
    let rp: RegistryProject;
    try {
      rp = await this.pool(p);
    } catch (e) {
      return [toActionError(e).message];
    }
    if (rp.archived) return ['The linked researcher pool is archived.'];
    const o = p.orchestration!;
    const checks: Record<string, SessionCheckResult> = {};
    const problems: string[] = [];
    const researchers = rp.researchers.filter((r) => r.enabled && r.conversationUrl);
    if (!researchers.length) problems.push('The researcher pool has no enabled researcher with a conversation.');
    for (const r of researchers) {
      const url = r.conversationUrl!;
      const tabs = (p.researcherTabs ??= {});
      const res = await this.probe(p, r.provider, url, { get: () => tabs[r.id], set: (id) => (tabs[r.id] = id) }, { quotaUsable: true, focusAttention: r.required });
      const message = res.problem ?? (res.inspection?.blocker?.kind === 'rate_limit' ? 'Connected; at its usage limit, so its work waits for the cooldown.' : 'Connected.');
      checks[r.id] = { ok: !res.problem, at: this.now(), message, url };
      if (!res.problem) continue;
      if (r.required) problems.push(`Researcher ${r.label} (${r.id}): ${res.problem}`);
      else await this.event(p, 'warning', `Optional researcher ${r.label} (${r.id}) is not usable: ${res.problem} The wave does not wait for it.`, { session: r.provider });
    }
    o.researcherChecks = checks;
    await this.save(p);
    if (!problems.length) await this.event(p, 'info', `Researcher pool "${rp.name}": ${researchers.filter((r) => checks[r.id]?.ok).length} of ${researchers.length} researcher conversation(s) usable.`);
    return problems;
  }

  /** Enabled pool researchers whose conversation has not passed the session check at its current URL. */
  private async uncheckedResearchers(p: LoopProject): Promise<string[]> {
    const rp = await this.pool(p);
    const checks = p.orchestration?.researcherChecks ?? {};
    return rp.researchers
      .filter((r) => r.enabled && r.conversationUrl)
      .filter((r) => {
        const c = checks[r.id];
        return !c || !c.url || !sameConversation(c.url, r.conversationUrl!) || (!c.ok && r.required);
      })
      .map((r) => r.id);
  }

  private async probe(
    p: LoopProject,
    key: LoopSessionKey,
    url: string,
    tab: { get: () => number | undefined; set: (id: number) => void } = { get: () => p.tabs[key], set: (id) => (p.tabs[key] = id) },
    options: { quotaUsable?: boolean; focusAttention?: boolean; watching?: boolean } = {},
  ): Promise<{ problem?: string; inspection?: ChatInspection; tabId?: number }> {
    try {
      const chat = this.chatOf(p.id);
      const tabId = await chat.open(url, tab.get());
      tab.set(tabId);
      const ins = await chat.inspect(tabId, SESSION_PLATFORM[key], { readyUrl: url });
      const attention = pageAttention(ins, url, SESSION_LABEL[key]);
      if (attention && options.focusAttention !== false) await this.focusHumanAttention(attention.kind, url, { tabId, url: ins.url });
      if (!sameConversation(ins.url, url)) {
        return { problem: attention && attention.kind !== 'wrong_conversation' ? attention.message : `The tab shows ${ins.url}, not the configured conversation.` };
      }
      if (ins.blocker && !(options.quotaUsable && ins.blocker.kind === 'rate_limit')) return { problem: ins.blocker.message };
      if (!ins.composer.found && !(options.watching && (ins.generating || ins.research?.state === 'running' || ins.research?.state === 'done'))) {
        return { problem: '[PROVIDER_COMPOSER_UNVERIFIED] The message box could not be verified. Open the assigned conversation and close any other editors or dialogs.' };
      }
      return { inspection: ins, tabId };
    } catch (e) {
      // A stop is not a session problem (#265): it ends the step, and the stop records the outcome.
      if (isStopRequested(e)) throw e;
      const redirect = this.redirectAttention(e, url, key);
      if (redirect) {
        if (redirect.observed) tab.set(redirect.observed.tabId);
        if (options.focusAttention !== false) await this.focusHumanAttention(redirect.attention.kind, url, redirect.observed);
        return { problem: redirect.attention.message };
      }
      return { problem: describeBrowserError(e) };
    }
  }

  /* ---------------------------- coordinator ---------------------------- */

  private async newRound(p: LoopProject): Promise<void> {
    // A pool conversation that was added, changed or failed since the last check is checked before any wave uses it.
    if (p.orchestration) {
      const unchecked = await this.uncheckedResearchers(p);
      if (unchecked.length) {
        await this.event(p, 'info', `Checking the researcher pool's conversations first (${unchecked.join(', ')} not yet checked).`);
        p.phase = 'checking_sessions';
        // The round was asked for: it starts once the check passes, whatever the continuous-mode setting.
        p.orchestration!.roundAfterCheck = true;
        await this.save(p);
        this.d.schedule?.(0);
        return;
      }
    }
    // EXACT MODE HOOK: the first wave reads the coordinator's latest reply; later ones type exactly "Next".
    if (isExactMode(p.config)) return this.exactLoop().newRound(p);
    const detail = (await this.d.repo.detail(p.id))!;
    const round: LoopRound = { id: this.newId(), projectId: p.id, seq: detail.rounds.length + 1, state: 'requesting', turnIds: [], warnings: [], startedAt: this.now() };
    const text = p.orchestration ? await this.prepareWave(p, round) : await this.prepareLegacyNext(p, round);
    const turn = await this.buildTurn(p, 'coordinator', 'next', text, { roundId: round.id, noMarker: true });
    round.turnIds.push(turn.id);
    await this.saveCoordinatorCheckpoint(p, { currentRoundId: round.id, phase: 'requesting_next', corrections: 0 }, round, turn);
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
    // EXACT MODE HOOK: prompts are extracted verbatim; an unusable reply pauses for the owner (no correction).
    if (round.exact) {
      // An older worker could have adopted an import via manual Next before
      // preflight finished. Recheck the account before any baseline reads.
      if (p.orchestration && awaitingImportedDispatch(p, round)) {
        const held = await this.accountHold(p, p.orchestration.registryProjectId);
        if (held === 'busy') return;
        if (held) return this.block(p, `Google Drive: ${held} Nothing was dispatched.`);
      }
      return this.exactLoop().stepCoordinator(p, round);
    }
    const turn = await this.d.repo.getTurn(round.turnIds.at(-1)!);
    if (!turn) return this.block(p, 'The coordinator message is missing.');
    // The barrier, checked again at the last moment: "Next" never goes out while documents are unverified.
    if (turn.kind === 'next' && turn.state === 'pending') {
      const open = (await this.blocking(p)).filter((a) => a.roundId !== round.id);
      if (open.length) return this.block(p, `"${NEXT_MESSAGE}" was not sent: ${open.length} earlier assignment(s) have no verified document.`);
      // Delivery gate: the pool's own register gate for linked loops (#38), the #8 gate otherwise. Checked before anything is typed.
      if (this.readWaiting(p)) return;
      const gate = p.orchestration
        ? await this.waveHold(p, round)
        : localRolloverHolds(p)
          ? `"${NEXT_MESSAGE}" was not sent: a coordinator rollover is in progress. It is sent once the new coordinator is active or the rollover is cancelled.`
          : await this.deliveryGate(p, round.id);
      if (p.orchestration && gate === 'busy') return;
      if (gate) return typeof gate === 'string' ? this.block(p, gate) : this.waitOrBlock(p, gate.message, true);
      await this.readAnswered(p);
    }
    await this.stepTurn(p, turn);
    if (turn.state === 'blocked' || turn.state === 'uncertain' || turn.state === 'failed' || turn.state === 'timed_out') return this.coordinatorProblem(p, turn);
    if (turn.state !== 'replied' || turn.error) return;

    const detail = (await this.d.repo.detail(p.id))!;
    if (p.orchestration && round.wave) return this.acceptWave(p, round, turn, detail);
    // Protocol v2 for rounds asked for since #35; a round stored under v1 is read with v1 to the end.
    const read = round.protocolV2 ? readWaveReply(turn, p.config.coordinatorUrl, legacyEnvelopeContext(p, detail, round.id, round.protocolV2.nonce, this.now())) : undefined;
    if (read?.kind === 'page') return this.unreadReply(p, round, turn, read.error);
    const parsed: LegacyCoordinatorReply = read
      ? fromEnvelope(read)
      : parseCoordinatorReply(turn.reply ?? '', {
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
    // The coordinator answered in v2: it has had its briefing.
    if (round.protocolV2) p.protocolV2BriefedAt ??= this.now();
    if (parsed.kind === 'complete') return this.finishResearch(p, round, detail, parsed.summary, parsed.deliverables);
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
        idempotencyKey: pa.envelope ? `${p.id}:${pa.envelope.waveId}:${pa.envelope.assignmentId}` : `${p.id}:${pa.researchId}:${pa.agent}:${pa.expectedFile.toLowerCase()}`,
        status: 'prompt_prepared',
        turnIds: [],
        verification: { attempts: 0 },
        ...(pa.envelope && { envelope: pa.envelope }),
        createdAt: this.now(),
        updatedAt: this.now(),
      };
      const turn2 = await this.newTurn(p, pa.agent, 'research', (m) => agentPrompt({ ...pa, role: p.config.agents[pa.agent].role, ...(p.config.documentFormat && { documentFormat: p.config.documentFormat }) }, m), { roundId: round.id, assignmentId: a.id, key: a.idempotencyKey });
      a.turnIds.push(turn2.id);
      await this.d.repo.putAssignment(a);
      dispatched.push(a);
    }
    // Frozen wave (#8), in the pool model: the derived registry's roster snapshot and the dispatched assignments,
    // recorded before any prompt is typed; later config changes do not alter what this wave owes.
    round.poolWave = freezeLegacyWave(p, round, dispatched, this.now());
    await this.d.repo.putRound(round);
    p.phase = 'researching';
    p.corrections = 0;
    await this.save(p);
    const summary = LOOP_AGENTS.map((ag) => `${SESSION_LABEL[ag]} ${parsed.assignments.filter((x) => x.agent === ag).length}`).join(', ');
    await this.event(p, 'success', `Round ${parsed.round} (${parsed.researchId}): ${parsed.assignments.length} assignment(s) — ${summary}.`, { session: 'coordinator', roundId: round.id });
    await this.stepResearch(p);
  }

  private async finishResearch(p: LoopProject, round: LoopRound, detail: LoopProjectDetail, summary: string, deliverables: string[]): Promise<void> {
    const open = detail.assignments.filter((a) => !resolvedForBarrier(a));
    if (open.length) {
      // Not reachable through the barrier, but never discard outstanding work silently.
      p.completion = { at: this.now(), summary, deliverables, flagged: `The coordinator declared the research complete while ${open.length} assignment(s) were unresolved.` };
      round.state = 'rejected';
      await this.d.repo.putRound(round);
      return this.block(p, p.completion.flagged!);
    }
    round.state = 'final';
    round.finishedAt = this.now();
    await this.d.repo.putRound(round);
    p.completion = { at: this.now(), summary, deliverables };
    p.status = 'completed';
    p.phase = 'completed';
    await this.save(p);
    const docs = detail.assignments.filter((a) => a.artifact).length;
    await this.event(p, 'success', `ChatGPT declared the research complete. ${detail.rounds.length - 1} round(s), ${docs} verified document(s).`, { session: 'coordinator', roundId: round.id });
    this.d.notify?.(p, 'Research complete.');
  }

  /**
   * The ChatGPT page was not showing a finished reply when it settled (#32):
   * a usage-limit notice, a plan, an unreadable page. Nothing is read or
   * dispatched, and no correction is typed into it; the owner looks first.
   */
  private async unreadReply(p: LoopProject, round: LoopRound, turn: ChatTurn, error: string): Promise<void> {
    turn.error = error;
    await this.d.repo.putTurn(turn);
    round.state = 'rejected';
    round.error = error;
    await this.d.repo.putRound(round);
    await this.event(p, 'warning', error, { session: 'coordinator', roundId: round.id });
    return this.block(p, `${error} Use "Ask coordinator again" once the conversation is ready.`);
  }

  private async correctOrBlock(p: LoopProject, turn: ChatTurn, error: string, init: boolean): Promise<void> {
    await this.event(p, 'warning', `The coordinator's reply could not be used: ${error}`, { session: 'coordinator' });
    if (p.corrections >= this.t.maxCorrections) return this.block(p, `The coordinator's reply could not be used: ${error} Nothing was dispatched. Use "Ask coordinator again", or correct it in the ChatGPT conversation.`);
    await this.askCorrection(p, turn, error, init);
    await this.save(p);
  }

  private async askCorrection(p: LoopProject, after: ChatTurn, error: string, init = after.kind === 'init' || (after.kind === 'correction' && !after.roundId)): Promise<void> {
    // EXACT MODE HOOK (safety net): no correction is ever typed to the coordinator in exact mode.
    if (isExactMode(p.config)) return this.block(p, `The coordinator's reply could not be used: ${error} Nothing was typed.`);
    p.corrections += 1;
    const r = !init && after.roundId ? await this.d.repo.getRound(after.roundId) : undefined;
    // A v2 round (linked, or unlinked since #35) is corrected in v2 with the same nonce; a v1 round stays v1.
    const v2 = p.orchestration ? (r?.wave && { projectId: r.wave.roster.projectId, nonce: r.wave.nonce }) : r?.protocolV2 && { projectId: legacyRegistryProjectId(p.id), nonce: r.protocolV2.nonce };
    const fix = (m: string) => (init ? initCorrectionPrompt(error, m) : v2 ? waveCorrectionPrompt(error, v2.projectId, v2.nonce, m) : correctionPrompt(error, m));
    const turn = await this.newTurn(p, 'coordinator', 'correction', fix, { ...(after.roundId && { roundId: after.roundId }), key: `${after.id}:fix` });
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
    // EXACT MODE HOOK: strictly sequential dispatch, independent monitoring and Drive attribution.
    if (round.exact) return this.exactLoop().stepResearch(p, round);
    const detail = (await this.d.repo.detail(p.id))!;
    const mine = detail.assignments.filter((a) => a.roundId === round.id);
    if (p.orchestration && round.wave) await this.stepWave(p, mine, detail);
    else {
      // Agents work in parallel; one agent's assignments go one after another into its single conversation.
      await Promise.all(
        LOOP_AGENTS.map(async (agent) => {
          const next = mine.filter((a) => a.agent === agent && a.status !== 'completed').sort((x, y) => x.order - y.order)[0];
          if (next) await this.stepAssignment(p, next, detail);
        }),
      );
    }
    await this.verifyPending(p, false);
    // Synchronisation barrier: the round is over only when every document is verified.
    const after = (await this.d.repo.detail(p.id))!.assignments.filter((a) => a.roundId === round.id);
    // Freed in the step that finished the work: a loop that stops here (paused, held for the owner) has no next step to do it.
    if (p.orchestration && round.wave) await this.finishWave(after.filter((a) => resolvedForBarrier(a)));
    if (!after.length || after.some((a) => !resolvedForBarrier(a))) return;
    if (p.orchestration && round.wave) {
      return this.beginReconcile(p, round, after);
    }
    round.state = 'completed';
    round.finishedAt = this.now();
    await this.d.repo.putRound(round);
    await this.event(p, 'success', `Round ${round.round} (${round.researchId}) complete: all ${after.length} document(s) verified in Google Drive.`, { roundId: round.id });
    await this.afterRound(p);
  }

  /** When only held sessions remain, stop scheduling the wave until one can continue. */
  private async waitForHeldOnly(p: LoopProject): Promise<void> {
    if (p.status !== 'running' || this.stopping(p) || !holdsOnlyItsSessions(p)) return;
    const details = new Map<string, string>();
    for (const a of await this.blocking(p)) {
      const t = await this.d.repo.getTurn(a.turnIds.at(-1) ?? '');
      if (!t || !sessionHeld(p, t)) return;
      if (t.error) details.set(attentionKey(t), t.error);
    }
    const sessions = p.attentionHold!.sessions;
    p.attentionHold!.reason = sessionHoldReason(sessions, false, details);
    await this.block(p, p.attentionHold!.reason);
  }

  /** After a completed round: the next one starts automatically (bounded), or the owner decides. */
  private async afterRound(p: LoopProject): Promise<void> {
    const bounded = p.autoContinueLimit !== undefined && (p.autoRoundsStarted ?? 0) >= p.autoContinueLimit;
    if (p.autoContinue && p.status === 'running' && !bounded) {
      const gate = await this.deliveryGate(p);
      if (gate) {
        p.phase = 'ready';
        return this.block(p, gate);
      }
      const started = p.autoRoundsStarted;
      p.autoRoundsStarted = (started ?? 0) + 1;
      try {
        await this.newRound(p);
      } catch (e) {
        // Nothing was asked: the failed attempt does not use up an automatic round.
        if (started === undefined) delete p.autoRoundsStarted;
        else p.autoRoundsStarted = started;
        throw e;
      }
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
      // The lease as stored: the send check may have renewed or taken it over in this step (#174 D1).
      const stored = a.v2 ? (await this.d.repo.getAssignment(a.id))?.v2 : undefined;
      if (stored && a.v2) a.v2.lease = stored.lease;
      if (a.v2 && !a.v2.lease) delete a.v2.lease;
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
        if (!turn.poll || turn.poll.hash === 'waiting') {
          if (a.status !== 'research_in_progress') return set('prompt_submitted');
          return;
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
        // v2 assignments (pools, and unlinked waves since #35) read the v2 delivery report; v1 ones the v1 report.
        const v2 = a.v2 ?? a.envelope;
        let report = v2 ? undefined : parsePublicationReport(turn.reply ?? '');
        // M03: a JSON receipt, else a Drive link in prose (a pointer only), else a stated blocker.
        const ptr = readDeliveryPointer(turn, v2?.assignmentId ?? a.researchId, {
          v2: !!v2,
          hasJsonReport: !!report,
          ...(v2 && { binding: { waveId: v2.waveId, ...(a.v2 && { agentId: a.v2.agentId }) } }),
        });
        delete a.deliveryHold;
        if (ptr.problem) {
          if (v2) delete v2.report;
          delete a.report;
          a.verification.startedAt = this.now();
          a.verification.nextAt = this.now();
          return set('waiting_for_publication', ptr.problem, 'warning', `${who}: ${ptr.problem} Checking the assigned Google Drive folder independently.`);
        }
        if (v2 && ptr.report) {
          v2.report = ptr.report;
          report = legacyReport(ptr.report);
        } else if (!v2 && !report && ptr.report) report = legacyReport(ptr.report);
        if (report) a.report = report;
        if (report?.status === 'failed') return set('failed', 'The agent reported that it could not publish the document.', 'error', `${who} reported that it could not publish. Ask it to publish, or retry.`);
        if (ptr.blocker) {
          a.deliveryHold = blockerHold(who, ptr.blocker.message, this.now());
          this.d.notify?.(p, `${who}: delivery blocker reported.`);
          return set('manual_intervention', `${a.deliveryHold.message} ${a.deliveryHold.instructions}`, 'warning', `${a.deliveryHold.message} ${a.deliveryHold.instructions}`);
        }
        a.verification.startedAt = this.now();
        a.verification.nextAt = this.now();
        if (ptr.freeText) return set('publication_reported', undefined, 'info', `${who} finished without a delivery receipt; its reply has ${ptr.described}. A link is only a pointer: checking Google Drive…`);
        return set(report ? 'publication_reported' : 'waiting_for_publication', undefined, 'info', report ? `${who} finished and reported its document${report.url ? ` (${report.url})` : ''}. Checking Google Drive…` : `${who} finished but did not report a document. Checking Google Drive…`);
      }
    }
  }

  /** Checks Drive for assignments whose research is done and whose document is not verified yet. */
  private async verifyPending(p: LoopProject, force: boolean): Promise<void> {
    // EXACT MODE HOOK: exact assignments are attributed by read-only Drive search (./exactDelivery.ts).
    if (isExactMode(p.config)) return this.exactLoop().verify(p, force);
    const detail = (await this.d.repo.detail(p.id))!;
    // One file proves one assignment in one project (#43): other projects' documents never count here.
    const others = await Promise.all((await this.d.repo.listProjects()).filter((o) => o.id !== p.id).map((o) => this.d.repo.detail(o.id, 0)));
    const claimed = claimedFiles([detail, ...others.filter((x): x is LoopProjectDetail => !!x)]);
    const isOpen = (a: LoopAssignment) => !a.artifact && (a.status === 'waiting_for_publication' || a.status === 'publication_reported');
    const isDue = (a: LoopAssignment) => force || !a.verification.nextAt || a.verification.nextAt <= this.now();
    // Linked loops (#174, #244): one verification pass (folder metadata read once), and the Drive changes feed as a
    // HINT of which assignments to check. The hint never verifies and never marks anything missing: an assignment it
    // does not name is not checked on this pass, which is not counted as a check (no attempt, no publication timeout).
    // The owner's "check now" (force) checks every open assignment and does not consume the feed.
    const hook = p.orchestration ? this.d.verification : undefined;
    let pass: VerificationPass | undefined;
    let plan: ChangeCheckPlan | undefined;
    if (hook && detail.assignments.some((a) => a.v2 && isOpen(a) && isDue(a))) {
      const rp = await this.pool(p);
      pass = hook.beginPass?.(rp.id);
      if (!force && hook.planCheck) {
        try {
          plan = await hook.planCheck(rp.id, detail.assignments.filter((a) => a.v2 && isOpen(a)).map((a) => ({ assignmentId: a.v2!.assignmentId, researcherId: a.v2!.agentId })));
        } catch {
          plan = undefined; // no plan: a full check, as before
        }
      }
    }
    const named = plan?.mode === 'hint' ? new Set(plan.assignmentIds) : undefined;
    const counts = { checked: 0, skipped: 0 };
    let finished = false;
    try {
      // False: the pass stopped early (Drive unreachable or not authorised) and the loop is blocked.
      finished = await this.verifyAssignments(p, detail, claimed, { isOpen, isDue, named, counts });
    } finally {
      const folderReads = pass?.stats?.();
      pass?.end();
      if (pass && p.orchestration) {
        p.orchestration.driveCheck = {
          at: this.now(),
          mode: plan?.mode ?? 'full',
          ...((plan?.reason ?? (force ? 'forced' : plan ? undefined : 'not_planned')) && { reason: plan?.reason ?? (force ? 'forced' : 'not_planned') }),
          checked: counts.checked,
          skipped: counts.skipped,
          changesRead: plan?.changesRead ?? 0,
          changesMatched: plan?.changesMatched ?? 0,
          ...(folderReads && { folderReads }),
        };
      }
    }
    // The next token is kept only once every planned check ran (a pass that stopped early reads the same changes again).
    if (finished && plan) await plan.commit().catch(() => false);
    if (pass) await this.save(p);
  }

  /** The delivery checks of one pass (`verifyPending`). False when it stopped early (the loop is blocked). */
  private async verifyAssignments(p: LoopProject, detail: LoopProjectDetail, claimed: string[], o: { isOpen: (a: LoopAssignment) => boolean; isDue: (a: LoopAssignment) => boolean; named: Set<string> | undefined; counts: { checked: number; skipped: number } }): Promise<boolean> {
    for (const a of detail.assignments) {
      if (!o.isOpen(a)) continue;
      const hinted = !!o.named && !!a.v2 && o.named.has(a.v2.assignmentId);
      // A change the feed reported is checked now, whatever the backoff.
      if (!o.isDue(a) && !hinted) continue;
      if (o.named && a.v2 && !hinted) {
        // Not named by the hint: not checked now, and not counted as a check (no attempt; the timeout is only decided
        // by a check that looked). A full check (at the latest every 5th) looks at it again.
        o.counts.skipped++;
        a.verification.nextAt = this.now() + Math.min(this.t.verifyMaxIntervalMs, this.t.verifyIntervalMs * 2 ** Math.min(6, Math.max(0, a.verification.attempts - 1)));
        await this.d.repo.putAssignment(a);
        continue;
      }
      if (a.v2) o.counts.checked++;
      const turn = detail.turns.find((t) => t.id === a.turnIds[0]);
      const notBefore = a.submittedAt ?? turn?.submittedAt ?? a.createdAt;
      const res: HubDeliveryResult = a.v2 ? await this.checkReceipt(p, a, detail, notBefore, claimed) : await this.d.verifier.verify({ assignment: a, ...(a.report && { report: a.report }), notBefore, settings: p.config.verification, claimed });
      if (res.status === 'busy') {
        // Nothing was checked (the hub's queue is full): a transient wait like a failed read ('retry'), never "not found".
        // The publication timeout does not run on it: the time spent waiting is added back to the check's start.
        const waitedFrom = a.verification.lastAt ?? this.now();
        if (a.verification.startedAt !== undefined) a.verification.startedAt += Math.max(0, this.now() - waitedFrom);
        a.verification.lastAt = this.now();
        a.verification.lastMessage = res.message;
        a.verification.nextAt = this.now() + this.t.verifyMaxIntervalMs;
        await this.d.repo.putAssignment(a);
        continue;
      }
      a.verification.attempts += 1;
      a.verification.lastAt = this.now();
      const outage = res.status === 'error' && res.temporary ? nextReadOutage(a.verification.readOutage, this.now()) : undefined;
      const outageStarts = outage?.attempts === 1;
      if (outage) a.verification.readOutage = outage;
      else delete a.verification.readOutage;
      const who = `${SESSION_LABEL[a.agent]} (${a.researchId})`;
      // M03: duplicates, package parts and misplaced files hold the assignment for the owner.
      const prevHold = a.deliveryHold;
      delete a.deliveryHold;
      let hold: Awaited<ReturnType<typeof this.deliveryHoldFor>>;
      try {
        hold = await this.deliveryHoldFor(a, res, detail, notBefore, claimed, a.v2 ? `${a.v2.agentId} (${a.v2.assignmentId})` : who);
      } catch (e) {
        // A failed M03 check (package parts, pointer) never leaves the hub's receipt behind as evidence.
        await this.dropReceipt(p, a, res.status === 'verified' ? res.receipt : undefined);
        throw e;
      }
      // Linked loops: a receipt the hub recorded but the loop does not accept (held, retried, not verified) leaves the ledger and the assignment.
      if (hold || res.status !== 'verified') await this.dropReceipt(p, a, res.status === 'verified' ? res.receipt : undefined);
      if (hold === 'retry') {
        a.verification.nextAt = this.now() + this.t.verifyMaxIntervalMs;
        await this.d.repo.putAssignment(a);
        continue;
      }
      if (hold) {
        await this.holdDelivery(p, a, hold);
        continue;
      }
      if (res.status === 'verified' && prevHold?.kind === 'misplaced' && prevHold.misplaced) {
        a.reconciled = { at: this.now(), by: 'owner', fileName: prevHold.misplaced.fileName, expectedFolderName: prevHold.misplaced.expectedFolderName };
        await this.event(p, 'success', `${a.v2 ? `${a.v2.agentId} (${a.v2.assignmentId})` : who}: '${prevHold.misplaced.fileName}' is now in '${prevHold.misplaced.expectedFolderName}' (moved by you) and passed the Drive check.`, { session: a.agent, assignmentId: a.id });
      }
      if (res.status === 'verified') {
        if (res.artifact.method === 'drive_api' && observePublication(p, a.agent, { kind: 'verified', fileName: res.artifact.name }, this.now())) await this.save(p);
        a.artifact = res.artifact;
        if (a.v2) {
          if (res.receipt) a.v2.receipt = res.receipt;
        } else a.poolReceipt = legacyReceipt(a, res.artifact, waveBinding(detail.rounds.find((r) => r.id === a.roundId) ?? { id: a.roundId, projectId: p.id }), notBefore, this.now());
        a.status = 'publication_verified';
        await this.event(p, 'success', `${who}: document "${res.artifact.name}" verified in Google Drive (${res.artifact.webViewLink}).${res.notes.length ? ` ${res.notes.join(' ')}` : ''}`, { session: a.agent, assignmentId: a.id });
        this.complete(a);
        claimed.push(res.artifact.fileId);
        await this.d.repo.putAssignment(a);
        continue;
      }
      a.verification.lastMessage = res.message;
      if (res.status === 'error' && outage) {
        // Google did not answer: nothing is known about the document. Checked again shortly; the other assignments go on.
        a.verification.nextAt = Math.min(outage.nextAt, this.now() + this.t.verifyMaxIntervalMs);
        await this.d.repo.putAssignment(a);
        if (outageStarts) await this.event(p, 'info', `${who}: ${res.message} Google may be unreachable for a moment; checking again automatically.`, { session: a.agent, assignmentId: a.id });
        return false;
      }
      if (res.status === 'error') {
        a.verification.nextAt = this.now() + this.t.verifyMaxIntervalMs;
        await this.d.repo.putAssignment(a);
        // F: Drive itself is unreachable or not authorised: stop advancing and ask the user.
        await this.block(p, `Google Drive: ${res.message}`);
        return false;
      }
      const startedAt = a.verification.startedAt ?? this.now();
      const backoff = Math.min(this.t.verifyMaxIntervalMs, this.t.verifyIntervalMs * 2 ** Math.min(6, a.verification.attempts - 1));
      a.verification.nextAt = this.now() + backoff;
      if (this.now() - startedAt >= p.config.verification.publicationTimeoutMs || res.status === 'ambiguous') {
        if (res.status !== 'ambiguous' && observePublication(p, a.agent, { kind: 'not_found', reported: !!a.report, message: res.message }, this.now())) await this.save(p);
        a.status = res.status === 'ambiguous' ? 'manual_intervention' : 'timed_out';
        a.error = res.status === 'ambiguous' ? res.message : `No verified document after ${Math.round(p.config.verification.publicationTimeoutMs / 60_000)} min: ${res.message}`;
        if (res.status === 'ambiguous') a.deliveryHold = duplicateHold(who, res.message, this.now());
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
    return true;
  }

  /**
   * M03: the owner hold a Drive result calls for, `'retry'` when a read failed
   * and the check runs again later, or undefined. Verified pool deliveries
   * are checked for duplicates and declared package parts (recorded on
   * success); a rejected pointer to a file outside the authorized folder is a
   * reconciliation hold (never accepted in place, never moved).
   */
  private async deliveryHoldFor(a: LoopAssignment, res: Exclude<HubDeliveryResult, { status: 'busy' }>, detail: LoopProjectDetail, notBefore: number, claimed: string[], who: string): Promise<DeliveryHold | 'retry' | undefined> {
    // Project-scoped verification (linked loops): its own reason, never a duplicate-deliverable hold.
    if (res.scopeHold && res.status === 'ambiguous') return scopeHold(who, res.scopeHold, res.message, this.now());
    if (res.status === 'verified' && a.v2 && res.receipt && this.d.orchestration) {
      const turn = detail.turns.find((t) => t.id === a.turnIds.at(-1));
      const r = await afterVerified(this.orch().drive, {
        a,
        receipt: res.receipt,
        label: who,
        dispatchedAt: notBefore,
        ...(detail.rounds.find((x) => x.id === a.roundId)?.wave?.baseline && { baseline: detail.rounds.find((x) => x.id === a.roundId)!.wave!.baseline! }),
        // Package parts of this project's other assignments count as claimed too (one file proves one assignment).
        claimed: [...claimed, ...detail.assignments.filter((x) => x.id !== a.id).flatMap((x) => x.v2?.package?.parts.map((y) => y.fileId) ?? [])],
        references: turn ? readDeliveryPointer(turn, a.v2.assignmentId, { v2: true, binding: { agentId: a.v2.agentId, waveId: a.v2.waveId } }).references : [],
        sheets: this.orch().sheets,
        now: this.now(),
      });
      if (r.ok) {
        if (r.parts) a.v2.package = { parts: r.parts, checkedAt: this.now() };
        return undefined;
      }
      if ('retry' in r) {
        a.verification.lastMessage = r.retry;
        return 'retry';
      }
      return r.hold;
    }
    if (res.status === 'rejected') return misplacedPointer(a.v2 ? this.orch().drive : this.recheckPort(), a, who, this.now());
    return undefined;
  }

  /**
   * Linked loops: withdraws from the hub's ledger the receipt it recorded for
   * a delivery the loop did not accept, and any receipt still stored on the
   * assignment (which would otherwise be re-seeded after a restart). Local
   * only, idempotent; no Google request. Unlinked loops have no ledger.
   */
  private async dropReceipt(p: LoopProject, a: LoopAssignment, recorded: PoolReceipt | undefined): Promise<void> {
    const hook = p.orchestration ? this.d.verification : undefined;
    await withdrawReceipt(hook, recorded);
    if (a.v2?.receipt) {
      await withdrawReceipt(hook, a.v2.receipt);
      delete a.v2.receipt;
    }
  }

  private async holdDelivery(p: LoopProject, a: LoopAssignment, hold: DeliveryHold): Promise<void> {
    a.deliveryHold = hold;
    a.status = 'manual_intervention';
    a.error = `${hold.message} ${hold.instructions}`;
    a.verification.lastMessage = hold.message;
    a.updatedAt = this.now();
    await this.d.repo.putAssignment(a);
    await this.event(p, 'warning', `${hold.message} ${hold.instructions} "${NEXT_MESSAGE}" is held until this passes.`, { session: a.agent, assignmentId: a.id });
    this.d.notify?.(p, hold.message);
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
  private async stepTurn(p: LoopProject, turn: ChatTurn, beforeTyping?: () => Promise<boolean>): Promise<void> {
    const platform = SESSION_PLATFORM[turn.session];
    const researcher = turn.session !== 'coordinator';
    // Stopped with the loop (#265): no page operation of this step is awaited past the owner's stop.
    const chat = this.chatOf(p.id);
    const save = async () => {
      turn.updatedAt = this.now();
      await this.d.repo.putTurn(turn);
    };
    if (!['pending', 'submitting', 'submitted'].includes(turn.state)) return;
    // Held for a human-verification check while the rest of the wave goes on (#157): its page is left alone.
    if (sessionHeld(p, turn)) return;
    // Coordinator rollover (#31): nothing new is typed for a linked loop while one is in progress.
    if (turn.state === 'pending' && (await rolloverHolds(p, this.d.orchestration?.rollover))) return;
    // Paused by the owner for this one session (tab control centre): nothing new is typed into it.
    if (turn.state === 'pending' && p.sessionPauses?.[turn.researcherId ?? turn.session]) {
      if (turn.error !== SESSION_PAUSED_TEXT) {
        turn.error = SESSION_PAUSED_TEXT;
        await save();
      }
      if (turn.researcherId && p.orchestration) await this.yieldSlot(turn);
      return;
    }

    let tabId: number;
    let ins: ChatInspection;
    try {
      // Pool researchers share a provider, so their tabs are kept by researcher ID.
      const known = turn.researcherId ? p.researcherTabs?.[turn.researcherId] : p.tabs[turn.session];
      tabId = await chat.open(turn.url, known);
      if (known !== tabId) {
        if (turn.researcherId) (p.researcherTabs ??= {})[turn.researcherId] = tabId;
        else p.tabs[turn.session] = tabId;
        await this.save(p);
      }
      // Waiting for a reply: ask the page to report when it settles, so the loop is stepped at once (#174).
      ins = await chat.inspect(tabId, platform, turn.state === 'submitted' ? { settleMs: this.t.replyQuietMs } : undefined);
    } catch (e) {
      // The page could not be reached: nothing was typed, so the turn keeps its state unless the user must act.
      const err = toActionError(e);
      if (err.code === 'INVALID_STATE' && err.details?.conversationChanged) {
        const redirect = this.redirectAttention(e, turn.url, turn.session);
        if (redirect) {
          if (redirect.observed) {
            if (turn.researcherId) (p.researcherTabs ??= {})[turn.researcherId] = redirect.observed.tabId;
            else p.tabs[turn.session] = redirect.observed.tabId;
          }
          return this.needsObservedAttention(p, turn, redirect.attention, redirect.observed);
        }
        return this.blockTurn(p, turn, describeBrowserError(e), 'conversation');
      }
      if (err.code === 'PERMISSION_REQUIRED') return this.blockTurn(p, turn, describeBrowserError(e), 'auth');
      if (err.code === 'POLICY_BLOCKED' || err.code === 'RESTRICTED_PAGE') return this.blockTurn(p, turn, describeBrowserError(e), 'other');
      if (turn.state === 'submitted' && turn.deadline && this.now() > turn.deadline) {
        turn.state = 'timed_out';
        turn.error = `No reply within the time limit, and the page could not be read: ${err.message}`;
        await save();
      }
      return;
    }
    // Needs the owner (#66): another page, conversation or account stops the turn before anything else is read.
    const attention = pageAttention(ins, turn.url, SESSION_LABEL[turn.session]);
    if (attention && (attention.kind === 'wrong_account' || !sameConversation(ins.url, turn.url))) {
      return this.needsObservedAttention(p, turn, attention, { tabId, url: ins.url });
    }
    // Pool researchers' usage limits are kept per conversation in the shared scheduler (below), not per provider,
    // and a sign-in or CAPTCHA on one pool conversation is that researcher's (#66), not the whole provider's.
    const pooled = !!turn.researcherId && !!p.orchestration;
    const seen = pooled && (ins.blocker?.kind === 'rate_limit' || attention) ? { composer: ins.composer } : ins;
    if (observeInspection(p, turn.session, seen, this.now())) await this.save(p);
    if (attention) return this.needsObservedAttention(p, turn, attention, { tabId, url: ins.url });
    // A full coordinator conversation (#31) only proposes a rollover to the owner; it never starts one.
    const boundReply = turn.state === 'submitted' && replyMatchesTurn(turn, ins);
    const full = exhaustionProposal(p, turn, turn.session === 'coordinator' && turn.state === 'submitted' && !boundReply
      ? { ...ins, lastAssistantText: '' } : ins, this.now());
    if (full) {
      await this.save(p);
      return this.blockTurn(p, turn, full, 'other');
    }
    const newProviderReply = researcher && turn.state === 'submitted' && !!turn.baseline &&
      ins.assistantCount > turn.baseline.assistantCount && newPromptInHistory(turn, ins) &&
      !ins.generating && (!ins.research || ins.research.state === 'done');
    const quota = !researcher ? undefined : platform === 'perplexity'
      ? detectPerplexityQuota(ins, newProviderReply)
      : detectQuota(ins, newProviderReply);
    if (pooled) {
      // A usage-limit notice (banner, or a short new reply that is the notice) cools the conversation down (#33, #34, #36).
      if (quota) await this.coolDown(p, turn, { ...quota, evidence: '[PROVIDER_LIMIT] Provider usage limit reached. Wait for the cooldown before retrying.' });
      if (turn.state === 'pending') {
        const hold = await this.cooldownHold(turn);
        if (hold) {
          if (turn.error !== hold) {
            turn.error = hold;
            await save();
          }
          await this.yieldSlot(turn);
          return;
        }
      }
    }

    if (turn.state === 'submitting') {
      // Interrupted while sending (worker or browser restart). The page decides.
      const seen = newPromptInHistory(turn, ins);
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
      if (researcher && ins.research?.state === 'running') return;
      if (researcher && ins.research?.state === 'plan') {
        const hold = replyHold(ins, { label: SESSION_LABEL[turn.session], session: turn.session });
        if (hold.action === 'hold') return this.needsAttention(p, turn, hold.attention);
      }
      // A coordinator rollover (#31): nothing new goes to the old coordinator; the message moves to the new one on activation.
      if (turn.session === 'coordinator' && p.orchestration && (await this.d.orchestration?.rollover?.isFrozen(p.orchestration.registryProjectId))) {
        return this.blockTurn(p, turn, 'A coordinator rollover is in progress: this message waits for the new coordinator, or for a rollback.', 'other');
      }
      if (ins.blocker) return this.blockTurn(p, turn, `The page shows a problem, so nothing was sent: ${ins.blocker.message}`, 'other');
      const retrying = turn.baseline && ['not_sent', 'cancelled'].includes(turn.attemptLog?.at(-1)?.outcome ?? '');
      const recovered = retrying && newPromptInHistory(turn, ins);
      // A known pre-click failure may have been followed by a manual Send.
      // If history changed in any other way, don't overwrite or send again.
      if (retrying && !recovered && (ins.userCount !== turn.baseline!.userCount ||
          ins.assistantCount !== turn.baseline!.assistantCount || (!!turn.marker && ins.markers.includes(turn.marker)))) {
        turn.state = 'uncertain';
        turn.error = 'Conversation history changed since the previous attempt. Check whether this prompt was sent before retrying.';
        recordAttempt(turn, 'unclear', this.now());
        await save();
        return;
      }
      if (recovered || (turn.marker && ins.markers.includes(turn.marker))) {
        // Already in the conversation (e.g. state lost before it was recorded): never type it twice.
        recordAttempt(turn, 'found_in_history', this.now());
        acknowledge(turn, 'found_in_history', this.now());
        turn.state = 'submitted';
        turn.baseline ??= { userCount: ins.userCount - 1, assistantCount: Math.min(ins.assistantCount, ins.userCount - 1) };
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
      const refusal = intentProblem(turn, turn.researcherId ? await this.researcherUrl(p, turn.researcherId) : urlOf(p.config, turn.session));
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
      // Researcher pools (#36): the conversation's lease must still be ours, checked right before sending.
      const fenced = await this.fenceProblem(p, turn);
      if (fenced) {
        if (turn.error !== fenced) {
          turn.error = fenced;
          await save();
          await this.event(p, 'warning', `${SESSION_LABEL[turn.session]}: ${fenced}`, { session: turn.session });
        }
        return;
      }
      const scheduler = p.orchestration && isExactMode(p.config) ? this.exactScheduling : undefined;
      const grant = await scheduler?.beforeTyping(p, turn);
      const lease = grant?.lease;
      if (grant && !lease) {
        // A conversation in use elsewhere is shown to the owner, once; waiting for a slot or a cooldown is not a problem.
        if (grant.refused ? turn.error !== grant.refused : isInUseMessage(turn.error)) {
          if (grant.refused) turn.error = grant.refused;
          else delete turn.error;
          await save();
          if (grant.refused) await this.event(p, 'warning', `${SESSION_LABEL[turn.session]}: ${grant.refused}`, { session: turn.session });
        }
        return;
      }
      try {
        if (beforeTyping && !(await beforeTyping())) return;
        await this.sendPendingTurn(p, turn, { chat, ins, tabId, save, ...(lease && { lease }) });
      } finally {
        if (lease && turn.session === 'coordinator') await scheduler?.release(lease);
      }
      return;
    }

    // submitted: wait for a finished reply.
    const base = turn.baseline ?? { userCount: 0, assistantCount: 0 };
    const text = ins.lastAssistantText;
    // A reply count alone is not evidence that the reply answers the saved prompt.
    const newQuietAnswer = ins.assistantCount > base.assistantCount && !ins.generating && ins.quietMs >= Math.min(this.t.replyQuietMs, 2_000);
    if (!researcher && !boundReply && newQuietAnswer && ins.lastUserText && text.trim()) {
      return this.blockTurn(p, turn, `${REPLY_UNBOUND} The newest reply could not be tied to the submitted prompt. Check the latest exchange in the saved conversation. ${turn.roundId && isExactMode(p.config) ? 'To use its latest reply, select "Ask coordinator again" (nothing is typed).' : 'Then resume to read again.'}`, 'other');
    }
    const hasReply = boundReply && ins.assistantCount > base.assistantCount && text.trim().length > 0;
    const researching = researcher && ins.research?.state === 'running';
    const providerError = researcher && (ins.blocker?.kind === 'error' || quota ||
      (newProviderReply && text.length <= MAX_NOTICE_REPLY_CHARS && findErrorNotice(text)));
    // Milestone 03: a new, quiet reply that asks for confirmation or was stopped is never read as finished.
    // It is held for the owner on the #66 attention path (replyHold is the single decision); nothing is typed.
    if (boundReply && (ins.assistantCount > base.assistantCount || (researcher && ins.research?.state === 'plan')) &&
        !researching && !ins.generating && !ins.blocker && !providerError && ins.quietMs >= Math.min(this.t.replyQuietMs, 2_000)) {
      // #33: a confirmation is parsed and compared with the approved assignment (policy context); auto_exact answers once.
      const policy = ins.confirmation ? await confirmationContext(this.d.repo, p, turn, platform) : undefined;
      const label = SESSION_LABEL[turn.session];
      const hold = replyHold(ins, { label, session: turn.session, ...(turn.researcherId && { researcherId: turn.researcherId }), ...(turn.assignmentId && { assignmentId: turn.assignmentId }), ...(policy && { confirmation: policy }) });
      // Checkpoint (#265): no confirmation is answered once the owner's stop was requested.
      if (hold.action === 'confirm') await this.checkpoint(p.id);
      const held =
        hold.action === 'confirm'
          ? await answerConfirmation({ repo: this.d.repo, chat: this.chatOf(p.id), now: this.now, event: (level, m) => this.event(p, level, m, { session: turn.session, ...(turn.assignmentId && { assignmentId: turn.assignmentId }) }) }, turn, tabId, platform, label, ins.confirmation!.text, hold)
          : hold.action === 'hold'
            ? hold.attention
            : undefined;
      if (hold.action === 'confirm' && !held) return;
      if (held) {
        await this.needsAttention(p, turn, held);
        if (attachReview(p, turn, held.review)) await this.save(p);
        return;
      }
    }
    const stoppedByError = researcher
      ? providerError && ins.quietMs >= this.t.replyQuietMs
      : ins.blocker && (ins.blocker.kind === 'error' || ins.blocker.kind === 'rate_limit') && turn.poll && this.now() - turn.poll.since >= this.t.replyQuietMs;
    if (!ins.generating && stoppedByError) {
      turn.state = 'failed';
      turn.error = researcher
        ? quota ? '[PROVIDER_LIMIT] The provider reached its usage limit. Wait and check the existing conversation before retrying.'
          : '[PROVIDER_REPLY_ERROR] The provider could not finish this reply. Check the existing conversation before retrying.'
        : `${SESSION_LABEL[turn.session]} returned an error: ${ins.blocker!.message}`;
      await save();
      return;
    }
    if (hasReply && !ins.generating && !ins.blocker && (!researcher || (!researching && ins.research?.state !== 'plan' && !providerError))) {
      const links = replyDriveLinks(ins);
      const hash = fnv(researcher ? JSON.stringify([text, links]) : ins.codeBlocks?.length ? JSON.stringify([text, ins.codeBlocks]) : text);
      // The page has not changed for `quietMs`, so this text has been there at least that long (#174):
      // the quiet window may start then instead of at this step. The rule itself is unchanged.
      // Only for the first text seen or the same text: a text that changed since the last step starts now.
      const pageSince = quietSince(this.now(), ins.quietMs);
      if (turn.poll?.hash === hash && pageSince < turn.poll.since) {
        turn.poll.since = pageSince;
      } else if (turn.poll?.hash !== hash) {
        turn.poll = { hash, since: !turn.poll || turn.poll.hash === 'waiting' || turn.poll.hash === 'researching' ? pageSince : this.now(), length: text.length };
        await save();
      }
      if (turn.poll.hash === hash && this.now() - turn.poll.since >= this.t.replyQuietMs && ins.quietMs >= Math.min(this.t.replyQuietMs, 2_000)) {
        // A cut-off coordinator reply (item 25): wait a bounded time for it to go on, then hold for the owner.
        // No correction is typed, nothing partial is read; resume reads the page again.
        const cut = turn.session === 'coordinator' ? coordinatorReplyCutOff(ins) : undefined;
        if (cut) return this.now() - turn.poll.since < this.t.cutOffWaitMs ? undefined : this.blockTurn(p, turn, cut, 'other');
        // The ChatGPT adapter's view of the page, kept to read the reply as a wave (#32).
        if (turn.session === 'coordinator') turn.replyPage = noteReplyPage(ins, turn.url, base, turn.poll.since, this.now(), this.t.replyQuietMs);
        // EXACT MODE HOOK: the reply's code blocks as the page holds them (exact text) for prompt extraction.
        if (turn.session === 'coordinator' && ins.codeBlocks?.length) turn.replyBlocks = ins.codeBlocks;
        // Model/mode labels are evidence; a drift from the first-seen label warns and never blocks (Milestone 03).
        const labels = observeLabels((p.labelBaselines ??= {}), turn.researcherId ?? turn.session, ins, this.now());
        if (labels.labels) turn.pageLabels = labels.labels;
        turn.state = 'replied';
        turn.reply = text;
        if (links.length) turn.replyLinks = links;
        turn.repliedAt = this.now();
        delete turn.poll;
        await save();
        if (labels.changed) await this.save(p);
        await this.event(p, 'info', `${SESSION_LABEL[turn.session]} finished its reply (${text.length} characters).`, { session: turn.session, ...(turn.roundId && { roundId: turn.roundId }) });
        for (const d of labels.warnings) await this.event(p, 'warning', driftWarning(turn.researcherId ?? SESSION_LABEL[turn.session], d), { session: turn.session, ...(turn.assignmentId && { assignmentId: turn.assignmentId }) });
        return;
      }
    } else {
      const progress = researcher && boundReply && (ins.generating || researching);
      const hash = progress ? 'researching' : 'waiting';
      if (turn.poll?.hash !== hash) {
        turn.poll = { hash, since: this.now(), length: 0 };
        await save();
      }
    }
    if (turn.deadline && this.now() > turn.deadline) {
      turn.state = 'timed_out';
      turn.error = !boundReply && ins.assistantCount > base.assistantCount
        ? '[PROVIDER_REPLY_UNBOUND] The newest reply could not be tied to the assigned prompt. Check the conversation before resuming.'
        : `No finished reply within ${Math.round(this.timeoutFor(p, turn) / 60_000)} min. The platform may still be working: retry to keep waiting.`;
      await save();
    }
  }

  /**
   * A session needs the owner (#66): signed out, CAPTCHA, another account or
   * another page. Nothing is typed into it. The turn is blocked (an interrupted
   * send becomes uncertain, never retyped) and:
   *  - the coordinator or a required researcher holds the loop until the owner
   *    resumes, and resume checks the session again first;
   *  - an optional pool researcher is only a warning (#120): its assignment is
   *    set aside so the wave barrier does not wait for it.
   */
  private async sendPendingTurn(
    p: LoopProject,
    turn: ChatTurn,
    page: { chat: ChatDriver; ins: ChatInspection; tabId: number; save: () => Promise<void>; lease?: ConversationLease },
  ): Promise<void> {
    const { chat, ins, tabId, save, lease } = page;
    const platform = SESSION_PLATFORM[turn.session];
    const researcher = turn.session !== 'coordinator';
    // Checkpoint (#265): nothing is typed once the owner's stop was requested.
    await this.checkpoint(p.id);
    // Write-ahead: recorded before anything is typed.
    turn.baseline = {
      userCount: ins.userCount,
      assistantCount: ins.assistantCount,
      ...(researcher && ins.lastUserText && ins.lastUserFingerprint && { lastUserFingerprint: ins.lastUserFingerprint }),
    };
    turn.state = 'submitting';
    turn.attempts += 1;
    delete turn.error;
    await save();
    // The owner stopped the loop before Send (#265): the text may be in the box, but nothing went out.
    const cancelled = async () => {
      recordAttempt(turn, 'cancelled', this.now(), 'stopped by the owner before Send');
      turn.state = 'pending';
      turn.error = 'Stopped by you before Send was pressed. Nothing was sent.';
      await save();
      await this.audit(p, turn, 'failure');
    };
    let typed;
    try {
      typed = await chat.insert(tabId, platform, turn.text, turn.url);
    } catch (e) {
      if (isStopRequested(e)) return cancelled();
      typed = { verified: false, error: toActionError(e) };
    }
    if (!typed.verified) {
      // Nothing was sent: Send is clicked only after the whole text is confirmed in the box.
      recordAttempt(turn, 'not_sent', this.now(), 'typing not verified');
      // A transport timeout does not cancel the page's pending edit. Avoid
      // automatically replaying a write or inventing a zero-length readback.
      const editorFailure = (turn.kind === 'research' || turn.session === 'coordinator') && 'error' in typed;
      turn.state = editorFailure || turn.attempts >= this.t.maxTypingAttempts ? 'failed' : 'pending';
      if ('error' in typed) {
        turn.error = typed.error.code === 'TIMEOUT'
          ? 'Draft verification timed out. Text may already be in the editor. Check the draft before retrying. Nothing was sent.'
          : `Draft verification failed. ${typed.error.message} Nothing was sent.`;
      } else {
        turn.error = `Draft mismatch (read ${typed.length}, expected ${typed.expected} characters). Review the draft before retrying. Nothing was sent.`;
      }
      await save();
      await this.audit(p, turn, 'failure');
      return;
    }
    if (researcher) {
      let ready: ChatInspection | undefined;
      try {
        ready = await chat.inspect(tabId, platform);
      } catch (e) {
        if (isStopRequested(e)) return cancelled();
      }
      const changed = !ready || !sameConversation(ready.url, turn.url) ||
        ready.userCount !== ins.userCount || ready.assistantCount !== ins.assistantCount ||
        ready.lastUserText !== ins.lastUserText || ready.lastUserFingerprint !== ins.lastUserFingerprint;
      if (changed) {
        recordAttempt(turn, 'cancelled', this.now(), 'research conversation or transcript changed before Send');
        turn.state = 'uncertain';
        turn.error = '[PROVIDER_THREAD_CHANGED] The conversation could not be rechecked before Send. Nothing was clicked. Review the conversation and the draft before retrying.';
        await save();
        return;
      }
    }
    if (turn.session === 'coordinator') {
      const current = await chat.inspect(tabId, platform).catch(() => undefined);
      if (!current || !sameConversation(current.url, turn.url) || current.generating || current.blocker ||
          current.userCount !== ins.userCount || current.assistantCount !== ins.assistantCount ||
          current.lastUserFingerprint !== ins.lastUserFingerprint || current.lastUserText !== ins.lastUserText ||
          current.lastAssistantText !== ins.lastAssistantText) {
        recordAttempt(turn, 'not_sent', this.now());
        return this.blockTurn(p, turn, '[COORDINATOR_CHANGED_BEFORE_SEND] Review the latest exchange and draft in the saved conversation, then resume. Nothing was sent.', 'other');
      }
    }
    // The step lease (#174 D1) is checked again right before Send: a worker that lost it sends nothing.
    const lost = (await this.steps?.lost(p.id)) ?? (lease && !(await this.exactScheduling!.valid(lease))
      ? 'The conversation lease expired or changed while the message was being prepared.' : undefined);
    if (lost) {
      recordAttempt(turn, 'not_sent', this.now(), lost);
      turn.state = 'pending';
      turn.error = `${lost} Nothing was sent.`;
      await save();
      return;
    }
    // Checkpoint (#265), the last one before Send: a stop requested while the text was typed sends nothing.
    try {
      await this.checkpoint(p.id);
    } catch (e) {
      if (isStopRequested(e)) return cancelled();
      throw e;
    }
    const verifyPosted = async () => {
      const observed = await this.d.chat.inspect(tabId, platform).catch(() => undefined);
      return !!observed && (!researcher || !observed.blocker) && sameConversation(observed.url, turn.url) && newPromptInHistory(turn, observed);
    };
    try {
      const sent = await chat.submit(tabId, platform, turn.text, turn.url);
      if (sent.sent === 'verified') {
        turn.state = 'submitted';
        recordAttempt(turn, 'sent', this.now());
        acknowledge(turn, 'send_verified', this.now());
      } else {
        // A read only, so it is not stopped: it can still show that the message went out.
        const seen = await verifyPosted();
        turn.state = seen ? 'submitted' : 'uncertain';
        recordAttempt(turn, seen ? 'sent' : 'unclear', this.now());
        if (seen) acknowledge(turn, 'page_confirmed', this.now());
        if (!seen) turn.error = researcher
          ? '[PROVIDER_SEND_UNCONFIRMED] The newest message could not confirm Send. Check the conversation before sending again.'
          : 'Send was clicked, but the conversation did not show the message. It may or may not have been sent: check the conversation before sending again.';
      }
    } catch (e) {
      // Stopped while Send was being pressed (#265): it may or may not have gone out, so it is reconciled, never resent.
      if (stoppedInFlight(e)) {
        turn.state = 'uncertain';
        recordAttempt(turn, 'unclear', this.now(), 'stopped by the owner while Send was being pressed');
        turn.error = 'You stopped the loop while Send was being pressed. It may or may not have been sent: check the conversation before sending again.';
        await save();
        await this.audit(p, turn, 'failure');
        await this.event(p, 'warning', `${SESSION_LABEL[turn.session]}: ${turn.error}`, { session: turn.session });
        return;
      }
      if (isStopRequested(e)) return cancelled();
      const err = toActionError(e);
      // Refusals before the click (box changed, button disabled or missing) sent nothing.
      if (researcher && err.code === 'TIMEOUT') {
        const seen = await verifyPosted();
        turn.state = seen ? 'submitted' : 'uncertain';
        recordAttempt(turn, seen ? 'found_in_history' : 'unclear', this.now(), 'Provider Send confirmation timed out.');
        if (seen) acknowledge(turn, 'page_confirmed', this.now());
        else turn.error = '[PROVIDER_SEND_TIMEOUT] Confirmation timed out and the newest message could not prove Send. Check the conversation before retrying.';
      } else {
        const beforeClick = err.code === 'INVALID_STATE' || err.code === 'TARGET_NOT_FOUND' || err.code === 'TARGET_NOT_INTERACTABLE';
        turn.state = beforeClick ? (turn.attempts >= this.t.maxTypingAttempts ? 'failed' : 'pending') : 'uncertain';
        recordAttempt(turn, beforeClick ? 'not_sent' : 'unclear', this.now(), err.message);
        turn.error = beforeClick ? `${err.message} Nothing was sent.` : `Sending was interrupted (${err.message}). It may or may not have been sent: check the conversation before sending again.`;
      }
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
  }

  private async needsAttention(p: LoopProject, turn: ChatTurn, a: SessionAttention): Promise<void> {
    const optional = await this.optionalResearcher(p, turn);
    if (optional && turn.state !== 'submitting') {
      turn.state = 'failed';
      turn.error = `${a.message} Optional researcher ${turn.researcherId}: set aside, so the wave does not wait for it.${turn.submittedAt ? '' : ' Nothing was sent.'}`;
      turn.updatedAt = this.now();
      await this.d.repo.putTurn(turn);
      await this.event(p, 'warning', `${SESSION_LABEL[turn.session]}: ${turn.error}`, { session: turn.session, ...(turn.assignmentId && { assignmentId: turn.assignmentId }) });
      return;
    }
    await this.blockTurn(p, turn, a.message, blockKindOf(a.kind));
    const held = markRepeated({ session: turn.session, ...(turn.researcherId && { researcherId: turn.researcherId }), kind: a.kind }, p.challengeClears, this.now());
    const who = turn.researcherId ? `Researcher ${turn.researcherId}` : SESSION_LABEL[turn.session];
    const reason = `${who} ${ATTENTION_TEXT[a.kind]}: ${a.message} The loop waits; nothing more is typed into that conversation. Fix it, then resume: it is checked again first.`;
    p.attentionHold = { at: this.now(), reason, sessions: holdSession(p.attentionHold?.sessions, held) };
    if (await this.holdOnlySessions(p, new Map([[attentionKey(turn), a.message]]))) return;
    // The coordinator's own problem handling sets the loop's state (coordinatorProblem).
    if (turn.session === 'coordinator') return this.save(p);
    return this.block(p, reason);
  }

  /** In an active research wave, only the affected researcher waits. */
  private async holdOnlySessions(p: LoopProject, details?: ReadonlyMap<string, string>): Promise<boolean> {
    if (p.status !== 'running' || !holdsOnlyItsSessions(p)) return false;
    const reason = sessionHoldReason(p.attentionHold!.sessions, true, details);
    p.attentionHold!.reason = reason;
    p.blockedReason = reason;
    await this.save(p);
    await this.event(p, 'error', reason);
    this.d.notify?.(p, reason);
    return true;
  }

  private async needsObservedAttention(p: LoopProject, turn: ChatTurn, attention: SessionAttention, observed?: AttentionTab): Promise<void> {
    await this.needsAttention(p, turn, attention);
    const held = p.attentionHold?.sessions.some((s) => s.session === turn.session && s.researcherId === turn.researcherId && s.kind === attention.kind);
    if (held) await this.focusHumanAttention(attention.kind, turn.url, observed);
  }

  private async focusHumanAttention(kind: SessionAttention['kind'], expectedUrl: string, observed?: AttentionTab): Promise<void> {
    if (observed && canFocusHumanAttention(expectedUrl, observed.url, kind)) {
      await this.d.focusAttention?.(observed).catch(() => undefined);
    }
  }

  private redirectAttention(error: unknown, expectedUrl: string, session: LoopSessionKey): { attention: SessionAttention; observed?: AttentionTab } | undefined {
    const err = toActionError(error);
    if (err.code !== 'INVALID_STATE' || !err.details?.conversationChanged) return undefined;
    const { tabId, url } = err.details;
    if (typeof url !== 'string') return undefined;
    const attention = pageAttention({ url }, expectedUrl, SESSION_LABEL[session]);
    if (attention?.kind !== 'captcha' && attention?.kind !== 'signed_out') return undefined;
    const observed = typeof tabId === 'number' && canFocusHumanAttention(expectedUrl, url, attention.kind) ? { tabId, url } : undefined;
    return { attention, observed };
  }

  /** Whether the turn is for a pool researcher the wave does not wait for. */
  private async optionalResearcher(p: LoopProject, turn: ChatTurn): Promise<boolean> {
    if (!p.orchestration || !turn.researcherId || !turn.assignmentId) return false;
    const a = await this.d.repo.getAssignment(turn.assignmentId);
    return !!a?.v2 && !a.v2.required;
  }

  /**
   * A session tab of a running loop was noticed leaving its conversation or
   * showing a sign-in or CAPTCHA (#117 session tab state, between steps). The
   * loop stops before its next step can type into it: the coordinator and
   * required researchers hold the loop, an optional researcher is a warning.
   * The page is checked again before any message is typed in all cases.
   */
  sessionNeedsAttention(projectId: string, sessionId: string, attention: SessionTabAttention, observed?: AttentionTab): Promise<LoopProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      const kind = tabAttentionKind(attention);
      if (p.status !== 'running' || !kind) return p;
      let held: AttentionSession;
      let who: string;
      let expectedUrl: string | undefined;
      if (sessionId === 'coordinator') {
        held = { session: 'coordinator', kind };
        who = SESSION_LABEL.coordinator;
        expectedUrl = p.config.coordinatorUrl;
      } else if (p.orchestration) {
        const r = (await this.pool(p).catch(() => undefined))?.researchers.find((x) => x.id === sessionId);
        if (!r?.enabled || !r.conversationUrl) return p;
        if (!r.required) {
          await this.event(p, 'warning', `Optional researcher ${r.label} (${r.id}) ${ATTENTION_TEXT[kind]}. The wave does not wait for it; nothing is typed into it until its page checks out again.`, { session: r.provider });
          return p;
        }
        held = { session: r.provider, researcherId: r.id, kind };
        who = `Researcher ${r.label} (${r.id})`;
        expectedUrl = r.conversationUrl;
      } else if ((LOOP_AGENTS as readonly string[]).includes(sessionId) && p.config.agents[sessionId as LoopAgent].enabled) {
        held = { session: sessionId as LoopAgent, kind };
        who = SESSION_LABEL[sessionId as LoopAgent];
        expectedUrl = p.config.agents[sessionId as LoopAgent].url;
      } else return p;
      const reason = `${who} ${ATTENTION_TEXT[kind]} (noticed in its tab). The loop waits; nothing more is typed into that conversation. Fix it, then resume: it is checked again first.`;
      p.attentionHold = { at: this.now(), reason, sessions: holdSession(p.attentionHold?.sessions, markRepeated(held, p.challengeClears, this.now())) };
      if (!(await this.holdOnlySessions(p))) await this.block(p, reason);
      if (expectedUrl) await this.focusHumanAttention(kind, expectedUrl, observed);
      return p;
    });
  }

  /**
   * Owner pause for one session (tab control centre): the loop keeps running,
   * but nothing new is typed into this conversation until the owner resumes
   * it. A required session therefore holds its wave; replies already on their
   * way are still read. Stored with the project, locally.
   */
  pauseSession(projectId: string, sessionId: string): Promise<LoopProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      if (!(await this.sessionIdsOf(p)).includes(sessionId)) throw new AgentError('INVALID_ACTION', 'That session is not configured in this project.');
      if (p.sessionPauses?.[sessionId]) return p;
      p.sessionPauses = { ...p.sessionPauses, [sessionId]: { at: this.now() } };
      await this.save(p);
      await this.event(p, 'info', `Session ${sessionLabelOf(sessionId)} paused by the owner: nothing new is typed into it until it is resumed.`);
      return p;
    });
  }

  /** Ends an owner pause for one session. The page is still checked before anything is typed. */
  resumeSession(projectId: string, sessionId: string): Promise<LoopProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      if (!p.sessionPauses?.[sessionId]) return p;
      const next = { ...p.sessionPauses };
      delete next[sessionId];
      if (Object.keys(next).length) p.sessionPauses = next;
      else delete p.sessionPauses;
      await this.save(p);
      await this.event(p, 'info', `Session ${sessionLabelOf(sessionId)} resumed by the owner.`);
      this.d.schedule?.(0);
      return p;
    });
  }

  /** The planner's session IDs of a project: the fixed roster, or the pool's coordinator and researchers. */
  private async sessionIdsOf(p: LoopProject): Promise<string[]> {
    if (!p.orchestration) return ['coordinator', ...LOOP_AGENTS];
    const pool = await this.pool(p).catch(() => undefined);
    return ['coordinator', ...(pool?.researchers.map((r) => r.id) ?? [])];
  }

  /** Checks every held session again (#66), or `only` these (the others stay held). Returns the problems still there; an empty list releases the hold. */
  private async recheckAttention(p: LoopProject, only?: ReadonlySet<string>): Promise<string[]> {
    const problems: string[] = [];
    let left: AttentionSession[] = [];
    for (const h of p.attentionHold?.sessions ?? []) {
      if (only && !only.has(attentionKey(h))) {
        left = holdSession(left, h);
        continue;
      }
      const url = h.researcherId ? await this.researcherUrl(p, h.researcherId).catch(() => undefined) : urlOf(p.config, h.session);
      const who = h.researcherId ? `Researcher ${h.researcherId}` : SESSION_LABEL[h.session];
      // A researcher that was disabled or removed meanwhile gets nothing; the engine refuses its turns anyway.
      if (!url) {
        if (!h.researcherId) problems.push(`${who}: no conversation is configured.`);
        continue;
      }
      const tabs = (p.researcherTabs ??= {});
      const tab = h.researcherId ? { get: () => tabs[h.researcherId!], set: (id: number) => (tabs[h.researcherId!] = id) } : undefined;
      const r = await this.probe(p, h.session, url, tab, { quotaUsable: !!h.researcherId, watching: h.kind === 'provider_confirmation' });
      // A provider confirmation or stopped reply (Milestone 03) holds until the page no longer shows it.
      const still = !r.problem && r.inspection && (h.kind === 'provider_confirmation' || h.kind === 'interrupted') ? replyHold(r.inspection, { label: who, session: h.session, ...(h.researcherId && { researcherId: h.researcherId }) }) : undefined;
      const problem = r.problem ?? (still?.action === 'hold' ? still.attention.message : undefined);
      if (problem) {
        problems.push(`${who}: ${problem}`);
        left = holdSession(left, h);
      } else if (h.kind === 'captcha') p.challengeClears = { ...p.challengeClears, [attentionKey(h)]: this.now() };
    }
    if (left.length) p.attentionHold = { ...p.attentionHold!, sessions: left };
    else delete p.attentionHold;
    return problems;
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

  /** Blocked turns go on, except those of sessions still held. `released` sessions' sent turns get their full time again. */
  private async unblockAll(p: LoopProject, released: ReadonlySet<string>): Promise<void> {
    const detail = (await this.d.repo.detail(p.id))!;
    for (const t of detail.turns) {
      if (sessionHeld(p, t) || (t.state !== 'blocked' && !(t.state === 'submitted' && released.has(attentionKey(t))))) continue;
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
  private async newTurn(p: LoopProject, session: LoopSessionKey, kind: TurnKind, text: string | ((marker: string) => string), o: { roundId?: string; assignmentId?: string; key?: string; noMarker?: boolean; researcherId?: string }): Promise<ChatTurn> {
    const turn = await this.buildTurn(p, session, kind, text, o);
    await this.d.repo.putTurn(turn);
    return turn;
  }

  private async buildTurn(p: LoopProject, session: LoopSessionKey, kind: TurnKind, text: string | ((marker: string) => string), o: Parameters<ResearchLoopEngine['newTurn']>[4]): Promise<ChatTurn> {
    const url = o.researcherId ? await this.researcherUrl(p, o.researcherId) : urlOf(p.config, session);
    if (!url) throw new AgentError('INVALID_STATE', o.researcherId ? `Researcher ${o.researcherId} has no enabled conversation in the pool.` : `No ${SESSION_LABEL[session]} conversation is configured.`);
    const id = this.newId();
    const marker = o.noMarker ? undefined : markerFor(o.key ?? id);
    const body = typeof text === 'function' ? text(marker ?? '') : text;
    const turn: ChatTurn = { id, projectId: p.id, session, kind, text: body, url, state: 'pending', attempts: 0, createdAt: this.now(), updatedAt: this.now() };
    if (marker) turn.marker = marker;
    if (o.roundId) turn.roundId = o.roundId;
    if (o.assignmentId) turn.assignmentId = o.assignmentId;
    if (o.researcherId) turn.researcherId = o.researcherId;
    sealIntent(turn);
    return turn;
  }

  /* ---------------------------- exact mode (./exactLoop.ts) ---------------------------- */

  private exactHost?: ExactLoop;

  /** The exact-mode steps, with the engine's own private steps lent to them. */
  private exactLoop(): ExactLoop {
    return (this.exactHost ??= new ExactLoop({
      repo: this.d.repo,
      chat: this.d.chat,
      now: () => this.now(),
      newId: () => this.newId(),
      replyQuietMs: this.t.replyQuietMs,
      verifyIntervalMs: this.t.verifyIntervalMs,
      verifyMaxIntervalMs: this.t.verifyMaxIntervalMs,
      newTurn: (p, session, kind, text, o) => this.newTurn(p, session, kind, text, o),
      stepTurn: (p, turn, beforeTyping) => this.stepTurn(p, turn, beforeTyping),
      finishDispatch: async (p, turns) => this.exactScheduling?.finish(p, turns),
      syncAssignment: (turn, a) => this.syncAssignment(turn, a),
      coordinatorProblem: (p, turn) => this.coordinatorProblem(p, turn),
      afterRound: (p) => this.afterRound(p),
      event: (p, level, message, extra) => this.event(p, level, message, extra),
      block: (p, reason) => this.block(p, reason),
      waitOrBlock: (p, reason, temporary) => this.waitOrBlock(p, reason, temporary),
      readWaiting: (p) => this.readWaiting(p),
      readAnswered: (p) => this.readAnswered(p),
      save: (p) => this.save(p),
      notify: (p, message) => this.d.notify?.(p, message),
      pool: async (p) => (p.orchestration ? this.pool(p) : undefined),
      drive: (p) => (p.orchestration ? (this.d.orchestration?.drive ?? this.recheckPort()) : this.recheckPort()),
      // A write (#326): never while paused ("Check Drive" stays read-only), after Stop, or once another worker holds the step.
      ...(this.d.recovery && {
        recovery: async (p, scope) => {
          if (p.status !== 'running' || this.stopping(p)) return undefined;
          const ports = await this.d.recovery!(p, scope);
          return ports && {
            ...ports,
            checkpoint: async () => {
              await this.checkpoint(p.id);
              await this.steps?.assertHeld(p.id);
            },
          };
        },
      }),
      sheets: (p) => (p.orchestration ? this.d.orchestration?.sheets : (this.d.sheets ?? this.d.orchestration?.sheets)),
      deliveryScope: async (p) => {
        const suppliedFolders = await this.d.exactScope?.(p);
        const projectId = p.orchestration?.registryProjectId;
        const verifier = projectId ? await this.d.verification?.verifierFor(projectId) : undefined;
        const account = await verifier?.accountOk();
        if (account && !account.ok) throw new AgentError('AUTH_REQUIRED', account.message);
        const excludedFolders = new Set(
          (await this.d.repo.listProjects()).flatMap((loop) => loop.id !== p.id && !loop.orchestration && loop.config.driveFolderId ? [loop.config.driveFolderId] : []),
        );
        const reserved = await verifier?.excludedDeliveryFolders?.() ??
          (await this.d.orchestration?.registry.list() ?? []).flatMap((project) => [
            ...project.drive.libraryFolderIds,
            ...(project.id !== projectId && project.drive.folderId ? [project.drive.folderId] : []),
          ]);
        for (const id of reserved) excludedFolders.add(id);
        return {
          excludedFolders,
          submissionFolders: suppliedFolders ?? verifier?.submissionFolders(),
          ...(verifier && { policy: verifier.deliveryPolicy() }),
        };
      },
      claimed: async (p, exceptRoundId) => {
        const all = await Promise.all((await this.d.repo.listProjects()).map((o) => this.d.repo.detail(o.id, o.id === p.id ? undefined : 0)));
        const details = all.filter((x): x is LoopProjectDetail => !!x);
        return new Set(claimedFiles(details.map((d) => ({
          assignments: exceptRoundId && d.project.id === p.id ? d.assignments.filter((a) => a.roundId !== exceptRoundId) : d.assignments,
        }))));
      },
      coordinatorHold: async (p) => {
        if (p.orchestration ? await this.d.orchestration?.rollover?.isFrozen(p.orchestration.registryProjectId) : localRolloverHolds(p)) return `"${NEXT_MESSAGE}" was not sent: a coordinator rollover is in progress.`;
        return undefined;
      },
    }));
  }

  /** Exact mode: nothing is typed to set up; the sessions are checked and the loop starts. */
  private async exactInitialize(p: LoopProject): Promise<LoopProject> {
    p.initializedAt ??= this.now();
    p.corrections = 0;
    delete p.proposed;
    delete p.pendingTurnId;
    if (p.orchestration) p.orchestration.roundAfterCheck = true;
    await this.event(p, 'info', p.exactPoolLaunch?.briefing && !p.currentRoundId ? 'Checking sessions before the one-time approved coordinator preparation.' : 'Exact mode: checking sessions, then reading the coordinator\'s latest reply.', { session: 'coordinator' });
    return this.beginSessionCheck(p);
  }

  /**
   * Exact mode: the owner settles one held assignment (assign a researcher,
   * skip it, confirm the submitted message, or pick its Drive document).
   * Only that assignment changes; the rest of the wave proceeds.
   */
  exactResolve(assignmentId: string, action: ExactOwnerAction): Promise<LoopProject> {
    return this.lockedAssignment(assignmentId, async (p, a) => {
      await this.exactLoop().resolve(p, a, action);
      if (p.status === 'awaiting_user') {
        p.status = 'running';
        delete p.blockedReason;
      }
      await this.save(p);
      return this.step(p);
    });
  }

  /* ---------------------------- coordinator rollover (#31) ---------------------------- */

  /** The loop's current or last coordinator rollover, for the side panel; null when there is none. */
  async rolloverStatus(id: string): Promise<RolloverView | null> {
    const p = await this.project(id);
    const run = p.orchestration?.rollover;
    const i = run && (await this.d.orchestration?.rollover?.get(run.intentId));
    return i ? rolloverView(i) : null;
  }

  /**
   * Starts a coordinator rollover for a linked loop: dispatch of "Next" and of
   * the receipts is frozen; work already sent to researchers continues. Open
   * assignments and used wave IDs are carried over to the new coordinator.
   */
  rolloverBegin(id: string): Promise<RolloverView> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (!p.orchestration) throw new AgentError('INVALID_STATE', 'Coordinator rollover is for loops linked to a researcher pool.');
      if (TERMINAL.includes(p.status)) throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      // EXACT MODE HOOK: the handoff is the owner's saved master prompt, verbatim; without one the loop pauses and says why.
      const exact = isExactMode(p.config);
      if (exact && !p.config.exactMasterPrompt?.trim()) {
        if (p.status === 'running') await this.block(p, EXACT_ROLLOVER_TEXT);
        throw new AgentError('INVALID_STATE', EXACT_ROLLOVER_TEXT);
      }
      const r = this.rollover();
      const rp = await this.pool(p);
      const detail = (await this.d.repo.detail(p.id))!;
      const coord = detail.turns.filter((t) => t.session === 'coordinator').sort((a, b) => a.createdAt - b.createdAt);
      if (coord.some((t) => COORDINATOR_IN_FLIGHT.includes(t.state))) {
        throw new AgentError('INVALID_STATE', 'A message to the coordinator is still outstanding. Wait for its reply, or resolve it, before starting a rollover.');
      }
      const carry = rolloverCarry(detail.rounds, detail.assignments);
      // EXACT MODE HOOK: no prompt-library version is pinned; the owner's own master prompt is pasted as it is.
      const version = exact ? undefined : await masterPromptVersion(this.orch(), rp.id, this.now());
      const trigger = rolloverTrigger(coord.at(-1));
      const i = await rolloverCall(() => r.begin(rp.id, trigger, { ...carry, ...(version && promptPin(version)) }));
      p.orchestration.rollover = { intentId: i.id };
      await this.save(p);
      await this.event(
        p,
        'warning',
        `Coordinator rollover started (${trigger === 'context_exhausted' ? 'the conversation is full' : 'you asked for it'}). No "${NEXT_MESSAGE}" and no receipts go to the coordinator until the new one is activated or the rollover is rolled back; ${carry.pending.length} open assignment(s) are carried over. Start a new ChatGPT conversation, send it any first message, then capture it here.`,
        { session: 'coordinator' },
      );
      return rolloverView(i);
    });
  }

  /**
   * Captures the new coordinator conversation: it is opened, must show exactly
   * that ChatGPT conversation, signed in, with a message box, and must not be
   * used by any project or loop. The handoff (master prompt and recovery
   * summary) is then fixed and fingerprinted; nothing is typed yet.
   */
  rolloverCapture(id: string, url: string): Promise<RolloverView> {
    return this.locked(id, async () => {
      const { p, run, r, i } = await this.rolloverRun(id, 'requested', 'conversation_captured');
      if (typeof url !== 'string' || !conversationKeyOf(url)?.startsWith('chatgpt:')) throw new AgentError('INVALID_ACTION', 'Paste the link of an existing ChatGPT conversation (a /c/… link).');
      await this.assertIsolated(p.id, { ...p.config, coordinatorUrl: url });
      const tabId = await this.d.chat.open(url, run.tabId);
      run.tabId = tabId;
      await this.save(p);
      const ins = await this.d.chat.inspect(tabId, 'chatgpt');
      if (!sameConversation(ins.url, url)) throw new AgentError('INVALID_STATE', 'The tab does not show that conversation. Open it, then capture it again.');
      if (ins.blocker) throw new AgentError('INVALID_STATE', `The new conversation shows a problem: ${ins.blocker.message}`);
      if (!ins.composer.found) throw new AgentError('INVALID_STATE', 'The message box of the new conversation was not found (is the page fully loaded and signed in?).');
      // The address the page shows, through the ChatGPT adapter's capture rule (#32): an existing conversation, captured once.
      const cap = captureConversationUrl(undefined, ins.url);
      if (cap.kind !== 'captured') throw new AgentError('INVALID_STATE', 'The tab does not show an existing ChatGPT conversation. Open it, then capture it again.');
      await rolloverCall(() => r.captureConversation(i.id, cap.url));
      const rp = await this.pool(p);
      // EXACT MODE HOOK: the owner's saved master prompt, verbatim (no recovery summary, marker or nonce).
      if (isExactMode(p.config)) {
        const master = p.config.exactMasterPrompt;
        if (!master?.trim()) throw new AgentError('INVALID_STATE', EXACT_ROLLOVER_TEXT);
        const ready = await rolloverCall(() => r.prepareHandoff(i.id, master, { verbatim: true }));
        await this.event(p, 'info', `New coordinator conversation captured. Your saved master prompt (${master.length} characters, exactly as written) is ready; send it when you are ready.`, { session: 'coordinator' });
        return rolloverView(ready);
      }
      const version = await pinnedPromptVersion(this.orch(), rp.id, i.promptVersionId, this.now());
      const prompt = briefing(version, rp, snapshotRoster(rp, 'rollover', this.now()), []);
      const ready = await rolloverCall(() => r.prepareHandoff(i.id, prompt));
      await this.event(p, 'info', `New coordinator conversation captured. The handoff (${ready.handoff!.text.length} characters: master prompt and recovery summary) is ready; send it when you are ready.`, { session: 'coordinator' });
      return rolloverView(ready);
    });
  }

  /**
   * Types the prepared handoff into the new conversation, only on the owner's
   * request. A handoff whose marker is already there is never typed twice; an
   * unclear send is checked on the page, never re-sent blindly.
   */
  rolloverSend(id: string): Promise<RolloverView> {
    return this.locked(id, async () => (await this.fenced(id, () => this.sendRollover(id), () => {
      throw new AgentError('INVALID_STATE', 'Another worker is checking this rollover. Try again once it finishes.');
    }))!);
  }

  private async sendRollover(id: string): Promise<RolloverView> {
    const { p, run, r, i } = await this.rolloverRun(id, 'handoff_prepared');
    // Nothing is sent for a stopped loop (#265).
    if (p.status === 'stopped' || this.stopping(p)) throw new AgentError('INVALID_STATE', 'The loop was stopped, so the handoff was not sent.');
    const url = i.newUrl!;
    const tabId = await this.d.chat.open(url, run.tabId);
    run.tabId = tabId;
    const ins = await this.d.chat.inspect(tabId, 'chatgpt');
    if (!sameConversation(ins.url, url)) throw new AgentError('INVALID_STATE', 'The tab does not show the captured conversation, so nothing was sent.');
    let out: RolloverIntent;
    // EXACT MODE HOOK: a verbatim master prompt carries no marker; the page's newest user message (after the write-ahead counts) shows it.
    const shown = (x: ChatInspection) => latestHandoffPosted(x, i.handoff!.text) && (!run.baseline || x.userCount === run.baseline.userCount + 1);
    if (shown(ins)) {
      out = await rolloverCall(() => r.recordSubmit(i.id, 'sent'));
      run.baseline = { userCount: ins.userCount - 1, assistantCount: Math.min(ins.assistantCount, ins.userCount - 1) };
      delete run.poll;
      await this.save(p);
      await this.event(p, 'warning', 'The handoff was already in the new conversation, so it was not sent again. Waiting for the confirmation.', { session: 'coordinator' });
      this.d.schedule?.(this.t.pollIntervalMs);
      return rolloverView(out);
    }
    if (ins.blocker) throw new AgentError('INVALID_STATE', `The new conversation shows a problem, so nothing was sent: ${ins.blocker.message}`);
    if (ins.generating) throw new AgentError('INVALID_STATE', 'The new conversation is still writing a reply; send the handoff once it has finished.');
    if (!ins.composer.found) throw new AgentError('INVALID_STATE', 'The message box of the new conversation was not found, so nothing was sent.');
    const text = await rolloverCall(() => r.handoffText(i.id));
    // Persist both the evidence baseline and the possible send before touching the composer.
    run.baseline = { userCount: ins.userCount, assistantCount: ins.assistantCount };
    delete run.poll;
    await this.save(p);
    await rolloverCall(() => r.recordSubmit(i.id, 'unclear'));
    const typed = await this.d.chat.insert(tabId, 'chatgpt', text, url).catch((e: unknown) => ({ verified: false, length: 0, expected: text.length, error: toActionError(e).message }));
    if (!typed.verified) {
      await rolloverCall(() => r.recordSubmit(i.id, 'not_sent'));
      throw new AgentError('INVALID_STATE', `The handoff could not be typed completely (${typed.length} of ${typed.expected} characters). Nothing was sent.`);
    }
    // Checkpoint (#265), right before Send: a stop requested while the handoff was typed sends nothing.
    try {
      await this.steps?.assertHeld(p.id);
      await this.checkpoint(p.id);
    } catch (e) {
      if (!isStopRequested(e)) throw e;
      await rolloverCall(() => r.recordSubmit(i.id, 'not_sent'));
      throw new AgentError('INVALID_STATE', 'The loop was stopped before Send, so the handoff was not sent.');
    }
    // Other owner controls may have cancelled or confirmed this intent while the tab was typing.
    if ((await r.get(i.id))?.state !== 'submit_uncertain') {
      throw new AgentError('INVALID_STATE', 'The rollover changed before Send, so the handoff was not sent.');
    }
    let shownAfterSend: boolean;
    try {
      const sent = await this.d.chat.submit(tabId, 'chatgpt', text, url);
      const again = sent.sent === 'verified' ? undefined : await this.d.chat.inspect(tabId, 'chatgpt').catch(() => undefined);
      shownAfterSend = sent.sent === 'verified' || (!!again && shown(again));
    } catch (e) {
      const err = toActionError(e);
      const beforeClick = err.code === 'INVALID_STATE' || err.code === 'TARGET_NOT_FOUND' || err.code === 'TARGET_NOT_INTERACTABLE';
      if (beforeClick) {
        await rolloverCall(() => r.recordSubmit(i.id, 'not_sent'));
        throw new AgentError('INVALID_STATE', `${err.message} Nothing was sent.`);
      }
      shownAfterSend = false;
    }
    out = await rolloverCall(() => r.recordSubmit(i.id, shownAfterSend ? 'sent' : 'unclear'));
    await this.save(p);
    if (out.state === 'handoff_submitted') await this.event(p, 'info', 'Handoff sent to the new coordinator. Waiting for its confirmation (project ID and nonce).', { session: 'coordinator' });
    else await this.event(p, 'warning', 'Send was clicked, but the new conversation did not show the handoff. It is checked on the page before anything is sent again.', { session: 'coordinator' });
    this.d.schedule?.(this.t.pollIntervalMs);
    return rolloverView(out);
  }

  /** Checks the new conversation now (the background also does, about every minute). */
  rolloverCheck(id: string): Promise<RolloverView | null> {
    return this.locked(id, async () => {
      await this.fenced(id, async () => this.stepRollover(await this.project(id), true));
      return this.rolloverStatus(id);
    });
  }

  /** Abandons the rollover: the old coordinator stays active and "Next" may be sent to it again. */
  rolloverRollback(id: string): Promise<RolloverView> {
    return this.locked(id, async () => {
      const { p, r, i } = await this.rolloverRun(id);
      const out = await rolloverCall(() => r.rollback(i.id, 'The owner rolled the rollover back.'));
      await this.settleRollover(p, out);
      return rolloverView(out);
    });
  }

  private rollover(): NonNullable<LoopOrchestrationDeps['rollover']> {
    const r = this.orch().rollover;
    if (!r) throw new AgentError('INVALID_STATE', 'Coordinator rollover is not available here.');
    return r;
  }

  private async rolloverRun(id: string, ...states: RolloverState[]) {
    const p = await this.project(id);
    const run = p.orchestration?.rollover;
    const r = this.rollover();
    const i = run && (await r.get(run.intentId));
    if (!run || !i || TERMINAL_ROLLOVER.includes(i.state)) throw new AgentError('INVALID_STATE', 'No coordinator rollover is in progress.');
    if (states.length && !states.includes(i.state)) throw new AgentError('INVALID_STATE', `Not now: the rollover is at "${ROLLOVER_STATE_LABEL[i.state]}".`);
    return { p, run, r, i };
  }

  /**
   * One look at the new conversation: reconciles an unclear send by its
   * marker, verifies a finished reply, and activates once verified. `owner`:
   * the owner asked, so a page that cannot be read is an error, not a retry.
   */
  private async stepRollover(p: LoopProject, owner: boolean): Promise<void> {
    const run = p.orchestration?.rollover;
    const r = this.d.orchestration?.rollover;
    if (!run || run.settled || !r) return;
    let i = await r.get(run.intentId);
    if (!i) return;
    if (i.state === 'submit_uncertain' || i.state === 'handoff_submitted') {
      let ins: ChatInspection;
      try {
        const tabId = await this.d.chat.open(i.newUrl!, run.tabId);
        run.tabId = tabId;
        ins = await this.d.chat.inspect(tabId, 'chatgpt');
        if (!sameConversation(ins.url, i.newUrl!)) throw new AgentError('INVALID_STATE', 'The tab does not show the new coordinator conversation.');
      } catch (e) {
        if (owner) throw e;
        return;
      }
      if (i.state === 'submit_uncertain') {
        // EXACT MODE HOOK: a verbatim master prompt is reconciled by the page's newest user message, never re-sent blindly.
        const base = run.baseline;
        const shown = latestHandoffPosted(ins, i.handoff?.text ?? '') && (!base || ins.userCount === base.userCount + 1);
        i = await rolloverCall(() => (i!.handoff?.verbatim ? r.reconcileVerbatim(i!.id, shown ? 'shown' : 'unclear') : r.reconcileSubmit(i!.id, shown ? ins.markers : [])));
        if (i.state === 'submit_uncertain') {
          this.d.schedule?.(this.t.pollIntervalMs);
          return;
        }
        run.baseline ??= { userCount: ins.userCount - 1, assistantCount: Math.min(ins.assistantCount, ins.userCount - 1) };
        await this.event(p, 'info', 'The handoff is in the new conversation. Waiting for its confirmation.', { session: 'coordinator' });
        await this.save(p);
      } else {
        const base = run.baseline ?? { userCount: 0, assistantCount: 0 };
        const text = ins.lastAssistantText;
        const masterPresent = latestHandoffPosted(ins, i.handoff?.text ?? '') && ins.userCount === base.userCount + 1;
        if (masterPresent && ins.assistantCount > base.assistantCount && text.trim() && !ins.generating && !ins.blocker && !coordinatorReplyCutOff(ins)) {
          const hash = fnv(text);
          if (run.poll?.hash === hash && this.now() - run.poll.since >= this.t.replyQuietMs && ins.quietMs >= Math.min(this.t.replyQuietMs, 2_000)) {
            // EXACT MODE HOOK: the new coordinator's finished reply to the verbatim master prompt confirms it (no coordinator_ready object is asked for).
            i = await rolloverCall(() => (i!.handoff?.verbatim ? r.acceptVerbatim(i!.id) : r.verify(i!.id, text)));
            delete run.poll;
            if (i.state === 'handoff_submitted') {
              // A reply that is not the confirmation: the next reply is checked, up to the limit.
              run.poll = { hash: `rejected:${hash}`, since: this.now() };
              await this.event(p, 'warning', `The new coordinator's reply is not a valid confirmation: ${i.error} (attempt ${i.verifyAttempts}). Regenerate or correct the reply to the handoff in that conversation, or roll back.`, { session: 'coordinator' });
            }
          } else if (run.poll?.hash !== hash && run.poll?.hash !== `rejected:${hash}`) run.poll = { hash, since: this.now() };
        }
        await this.save(p);
      }
    }
    if (i.state === 'verified') i = await rolloverCall(() => r.activate(i!.id));
    if (TERMINAL_ROLLOVER.includes(i.state)) return this.settleRollover(p, i);
    if (i.state === 'handoff_submitted' || i.state === 'submit_uncertain') this.d.schedule?.(this.t.pollIntervalMs);
  }

  /**
   * Applies the end of a rollover to the loop, once. Activated: new messages go
   * to the new coordinator, which already has the briefing; coordinator
   * messages never typed anywhere move to it. Researcher conversations and
   * wave IDs are unchanged.
   */
  private async settleRollover(p: LoopProject, i: RolloverIntent): Promise<void> {
    const run = p.orchestration?.rollover;
    if (!run || run.settled) return;
    run.settled = true;
    if (i.state === 'rolled_back') {
      await this.save(p);
      await this.event(p, 'warning', `Coordinator rollover rolled back: ${i.error ?? 'no reason given'}. The current coordinator stays active.`, { session: 'coordinator' });
      await this.d.sessionTabs?.reconcile().catch(() => undefined);
      this.d.notify?.(p, 'The coordinator rollover was rolled back; the current coordinator stays active.');
      if (p.status === 'running') this.d.schedule?.(0);
      return;
    }
    p.config.coordinatorUrl = i.newUrl!;
    delete p.sessionChecks.coordinator;
    if (run.tabId !== undefined) p.tabs.coordinator = run.tabId;
    else delete p.tabs.coordinator;
    if (p.capabilities?.coordinator) delete p.capabilities.coordinator;
    p.orchestration!.briefedGeneration = i.oldGeneration + 1;
    let moved = 0;
    // EXACT MODE HOOK: nothing queued for the old coordinator is typed to the new one; the open wave reads the new coordinator's reply.
    if (isExactMode(p.config)) await this.exactLoop().afterRollover(p);
    else for (const t of (await this.d.repo.detail(p.id))!.turns) {
      if (t.session !== 'coordinator' || !readdressUnsent(t, i.newUrl!)) continue;
      t.updatedAt = this.now();
      await this.d.repo.putTurn(t);
      moved++;
    }
    await this.save(p);
    const gen = i.oldGeneration + 1;
    await this.event(p, 'success', `Coordinator generation ${gen} is active: new messages go to the new conversation${moved ? `, including ${moved} message(s) that had not been sent yet` : ''}. Researcher conversations and wave IDs are unchanged.${p.status === 'running' ? '' : ' Resume the loop to continue.'}`, { session: 'coordinator' });
    await this.d.sessionTabs?.reconcile().catch(() => undefined);
    this.d.notify?.(p, `Coordinator generation ${gen} is active.`);
    if (p.status === 'running') this.d.schedule?.(0);
  }

  /* ---------------------------- researcher pools (opt-in) ---------------------------- */

  /**
   * Links the loop to a researcher-pool registry project, or unlinks it with
   * `null`. Only between waves: a wave never changes protocol halfway. The
   * first "Next" after linking briefs the coordinator on the v2 protocol.
   */
  linkRegistry(id: string, registryProjectId: string | null): Promise<LoopProject> {
    return this.locked(id, async () => {
      const p = await this.project(id);
      if (p.status === 'running') throw new AgentError('INVALID_STATE', 'Pause the loop before changing its researcher pool.');
      if (p.exactPoolLaunch) throw new AgentError('INVALID_STATE', 'Stop the approved pool launch before changing its researcher pool.');
      if (TERMINAL.includes(p.status)) throw new AgentError('INVALID_STATE', `The loop is ${p.status}.`);
      const detail = (await this.d.repo.detail(p.id))!;
      const round = p.currentRoundId ? detail.rounds.find((r) => r.id === p.currentRoundId) : undefined;
      const busy = (round && !['completed', 'final', 'stopped'].includes(round.state)) || detail.assignments.some((a) => a.status !== 'completed') || detail.turns.some((t) => t.state === 'pending' || t.state === 'blocked' || IN_FLIGHT.includes(t.state));
      if (busy) throw new AgentError('INVALID_STATE', 'Finish or stop the open round first: a wave never changes protocol halfway.');
      if (p.orchestration && (await this.d.orchestration?.rollover?.isFrozen(p.orchestration.registryProjectId))) throw new AgentError('INVALID_STATE', 'A coordinator rollover is in progress: activate or roll it back first.');
      if (!p.orchestration && localRolloverHolds(p)) throw new AgentError('INVALID_STATE', 'A coordinator rollover is in progress: finish or cancel it before linking a researcher pool.');
      // The roster changes either way: the next "Next" briefs the coordinator again (#35).
      if (registryProjectId === null) {
        if (!p.orchestration) return p;
        delete p.orchestration;
        delete p.protocolV2BriefedAt;
        delete p.researcherTabs;
        await this.save(p);
        await this.event(p, 'info', 'Unlinked from the researcher pool: the loop uses its two configured agents again.');
        return p;
      }
      const o = this.orch();
      const rp = await o.registry.get(registryProjectId);
      const problem = linkProblem(rp, p.config.coordinatorUrl, sameConversation);
      if (problem) throw new AgentError('INVALID_ACTION', problem);
      if (rp!.legacy && rp!.legacy.loopProjectId !== p.id) throw new AgentError('INVALID_ACTION', 'That pool was migrated from another research loop.');
      await withConfigurationLock(async () => {
        const other = (await this.d.repo.listProjects()).find((x) => x.id !== p.id && x.orchestration?.registryProjectId === registryProjectId);
        if (other) throw new AgentError('INVALID_ACTION', 'That pool already drives another research loop.');
        // Re-read inside the same critical section used by configuration saves.
        const current = await o.registry.get(registryProjectId);
        if (!current || current.revision !== rp!.revision) throw new AgentError('INVALID_STATE', 'The saved pool changed. Review it before linking.');
        await this.assertIsolated(p.id, p.config, current);
        p.orchestration = { registryProjectId, linkedAt: this.now() };
        delete p.protocolV2BriefedAt;
        await this.save(p);
      });
      const n = rp!.researchers.filter((r) => r.enabled && r.conversationUrl).length;
      await this.event(p, 'info', `Linked to the researcher pool "${rp!.name}" (${n} researcher(s)). The next "${NEXT_MESSAGE}" briefs the coordinator on the ${ASSIGNMENT_PROTOCOL} protocol.`);
      return p;
    });
  }

  private orch(): LoopOrchestrationDeps {
    if (!this.d.orchestration) throw new AgentError('INVALID_STATE', 'Researcher pools are not available here.');
    return this.d.orchestration;
  }

  private async pool(p: LoopProject): Promise<RegistryProject> {
    const rp = p.orchestration ? await this.orch().registry.get(p.orchestration.registryProjectId) : undefined;
    if (!rp) throw new AgentError('NOT_FOUND', 'The linked researcher-pool project no longer exists.');
    return rp;
  }

  /** The researcher's conversation now, if it is enabled; a changed or disabled one refuses the send. */
  private async researcherUrl(p: LoopProject, researcherId: string): Promise<string | undefined> {
    const r = (await this.pool(p)).researchers.find((x) => x.id === researcherId);
    return r?.enabled ? r.conversationUrl : undefined;
  }

  /**
   * The "Next" of an unlinked loop (#35): protocol v2 with a fresh nonce, and
   * the same briefing linked loops get (rendered master prompt with the
   * derived pool of two, by researcher ID, never URLs) until the coordinator
   * has answered a v2 "Next".
   */
  private async prepareLegacyNext(p: LoopProject, round: LoopRound): Promise<string> {
    const nonce = newWaveNonce(this.d.orchestration?.random);
    round.protocolV2 = { nonce };
    const next = nextMessage(nonce);
    if (p.protocolV2BriefedAt) return next;
    const now = this.now();
    const rp = legacyRegistry(p, now, requiredLegacyAgents(p));
    return `${nonceLine(nonce)}\n${briefing(await masterPromptVersion(this.d.orchestration ?? {}, rp.id, now), rp, legacyRoster(p, 'briefing', now), [])}\n\n${next}`;
  }

  /** The v2 "Next" (with the protocol briefing when this coordinator generation has not had it). Freezes the roster. */
  private async prepareWave(p: LoopProject, round: LoopRound): Promise<string> {
    const o = this.orch();
    const rp = await this.pool(p);
    if (rp.archived) throw new AgentError('INVALID_STATE', 'The linked researcher pool is archived.');
    // After a coordinator rollover (#31) the registry's active generation is the conversation to use.
    if (!sameConversation(rp.coordinator.active.conversationUrl, p.config.coordinatorUrl)) {
      p.config.coordinatorUrl = rp.coordinator.active.conversationUrl;
      await this.event(p, 'warning', `The coordinator is now generation ${rp.coordinator.active.generation}; new messages go to the active coordinator conversation.`, { session: 'coordinator' });
    }
    const roster = snapshotRoster(rp, `pending-${round.seq}`, this.now());
    if (!roster.agents.length) throw new AgentError('INVALID_STATE', 'The researcher pool has no enabled researcher with a conversation.');
    const nonce = newWaveNonce(o.random);
    round.wave = { nonce, roster };
    const next = nextMessage(nonce);
    if (p.orchestration!.briefedGeneration === rp.coordinator.active.generation) return next;
    return `${nonceLine(nonce)}\n${briefing(await briefingPromptVersion(o, rp, this.now()), rp, roster, [])}\n\n${next}`;
  }

  /** Why the v2 "Next" must wait, or undefined. `temporary`: only because Google did not answer a read. */
  private async waveHold(p: LoopProject, round: LoopRound): Promise<string | { message: string; temporary: true } | undefined> {
    const rp = await this.pool(p);
    if (await this.d.orchestration?.rollover?.isFrozen(rp.id)) return `"${NEXT_MESSAGE}" was not sent: a coordinator rollover is in progress. It is sent once the new coordinator is activated or the rollover is rolled back.`;
    const detail = (await this.d.repo.detail(p.id, 0))!;
    const open = detail.rounds.find((r) => r.id !== round.id && r.state === 'reconciling');
    if (open) return `"${NEXT_MESSAGE}" was not sent: the master register does not yet record wave ${open.researchId ?? ''}.`;
    const previous = detail.rounds.find((r) => r.seq === round.seq - 1 && r.state === 'completed');
    const wave = previous?.wave;
    if (!previous || !wave?.waveId) return undefined;
    const held = await this.accountHold(p, rp.id);
    if (held) return held;
    // The verified wave may have changed while Next was pending or while the browser was closed.
    const pass = this.d.verification?.beginPass?.(rp.id);
    try {
      const mine = detail.assignments.filter((a) => a.roundId === previous.id && a.v2);
      const gate = await this.readPoolRegister(p, rp, wave.waveId, mine);
      wave.gate = { open: gate.open, at: this.now(), problems: gate.problems.map((problem) => problem.message) };
      await this.d.repo.putRound(previous);
      if (gate.open) return undefined;
      const message = `"${NEXT_MESSAGE}" was not sent: wave ${wave.waveId} could not be reconciled in Drive and the register. ${wave.gate.problems.slice(0, 3).join(' ')} Restore the verified delivery or correct the register, then select Resume.`;
      return onlyTemporary(gate) ? { message, temporary: true } : message;
    } finally {
      pass?.end();
    }
  }

  /** Validates the coordinator's v2 reply and records the wave (idempotent: safe to repeat after a crash). */
  private async acceptWave(p: LoopProject, round: LoopRound, turn: ChatTurn, detail: LoopProjectDetail): Promise<void> {
    const o = this.orch();
    const rp = await this.pool(p);
    const wave = round.wave!;
    const own = detail.assignments.filter((a) => a.roundId === round.id && a.v2);
    const earlier = detail.rounds.filter((r) => r.id !== round.id && r.wave?.waveId);
    const parsed = readWaveReply(turn, p.config.coordinatorUrl, {
      roster: wave.roster,
      expectedNonce: wave.nonce,
      authorizedFolderIds: rp.drive.folderId ? [rp.drive.folderId] : [],
      usedWaveIds: earlier.map((r) => r.wave!.waveId!),
      usedAssignmentIds: detail.assignments.filter((a) => a.roundId !== round.id && a.v2).map((a) => a.v2!.assignmentId),
      lastWave: Math.max(0, ...earlier.map((r) => r.wave!.wave ?? 0)),
    });
    if (parsed.kind === 'page') return this.unreadReply(p, round, turn, parsed.error);
    for (const w of parsed.warnings) await this.event(p, 'warning', `Coordinator reply: ${w}`, { session: 'coordinator', roundId: round.id });
    if (parsed.kind === 'invalid') {
      turn.error = parsed.error;
      await this.d.repo.putTurn(turn);
      round.state = 'rejected';
      round.error = parsed.error;
      await this.d.repo.putRound(round);
      return this.correctOrBlock(p, turn, parsed.error, false);
    }
    // The coordinator answered in v2: this generation has its briefing.
    p.orchestration!.briefedGeneration = rp.coordinator.active.generation;
    round.coordinatorReply = turn.reply!;
    round.warnings = parsed.warnings;
    delete round.error;
    if (parsed.kind === 'complete') return this.finishResearch(p, round, detail, parsed.summary, parsed.deliverables);

    const env = parsed.envelope;
    // Every researcher must still be reachable before anything is recorded.
    for (const a2 of env.assignments) {
      if (!(await this.researcherUrl(p, a2.agentId))) return this.block(p, `Researcher ${a2.agentId} was disabled or lost its conversation after the wave was planned. Nothing was dispatched: re-enable it, or ask the coordinator again.`);
    }
    // Drive before dispatch (#37): a document that already existed never counts as delivered.
    if (!wave.baseline) {
      if (this.readWaiting(p)) return;
      // Linked loops: the project's account binding is checked first, so nothing is read under another account.
      const held = await this.accountHold(p, rp.id);
      if (held === 'busy') return; // the hub's queue is full: the reply is read again on the next step
      if (held) return this.block(p, `Google Drive: ${held} Nothing was dispatched.`);
      try {
        const problem = await exactFolderScopeProblem(o.drive, { rootFolderId: rp.drive.folderId! });
        if (problem) return this.block(p, `Google Drive: ${problem} Nothing was dispatched.`);
      } catch (e) {
        const error = toActionError(e);
        const diagnostic = driveAccessDiagnostic(error.code, error.details, 'The Google Drive project folder');
        return this.waitOrBlock(p, `Google Drive: ${diagnostic.message} Nothing was dispatched.`, temporaryReadFailure(error));
      }
      const b = await baselineFolder(o.drive, [rp.drive.folderId!], this.now());
      if (!b.ok) return this.waitOrBlock(p, `Google Drive: ${b.message} Nothing was dispatched.`, !!b.temporary);
      if (b.baseline.truncated) return this.block(p, 'Google Drive: the pre-dispatch folder listing is incomplete. Nothing was dispatched.');
      await this.readAnswered(p);
      wave.baseline = b.baseline;
    }
    wave.waveId = env.waveId;
    wave.wave = env.wave;
    wave.roster = { ...wave.roster, waveId: env.waveId };
    round.researchId = env.waveId;
    round.round = env.wave;
    round.state = 'dispatching';
    await this.d.repo.putRound(round);
    await this.mutateScheduler((st) => {
      try {
        return enqueueWave(st, env, wave.roster, this.now());
      } catch (e) {
        if (e instanceof SchedulerError && e.code === 'duplicate') return st;
        throw e;
      }
    });
    const roster = new Map(wave.roster.agents.map((x) => [x.agentId, x]));
    let order = own.length;
    for (const a2 of env.assignments) {
      if (own.some((x) => x.v2!.assignmentId === a2.assignmentId)) continue;
      const r = rp.researchers.find((x) => x.id === a2.agentId)!;
      const a: LoopAssignment = {
        id: this.newId(),
        projectId: p.id,
        roundId: round.id,
        agent: a2.provider,
        order: order++,
        researchId: env.waveId,
        round: env.wave,
        objective: a2.objective,
        prompt: a2.prompt,
        deliverables: a2.deliverables,
        driveFolderId: a2.driveFolderId,
        expectedFile: a2.expectedFile,
        completionRequirements: a2.completionRequirements,
        idempotencyKey: `${p.id}:${env.waveId}:${a2.assignmentId}`,
        status: 'prompt_prepared',
        turnIds: [],
        verification: { attempts: 0 },
        v2: { assignmentId: a2.assignmentId, agentId: a2.agentId, waveId: env.waveId, required: a2.required, evidenceIds: a2.evidenceIds, conversationKey: roster.get(a2.agentId)!.conversationKey, workItemId: workItemId(rp.id, env.waveId, a2.assignmentId), ...(a2.requiredDeliverables && { requiredDeliverables: a2.requiredDeliverables }) },
        createdAt: this.now(),
        updatedAt: this.now(),
      };
      const t = await this.newTurn(p, a2.provider, 'research', (m) => researcherPrompt({ ...a2, waveId: env.waveId, wave: env.wave }, r, m, p.config.documentFormat), { roundId: round.id, assignmentId: a.id, key: a.idempotencyKey, researcherId: a2.agentId });
      a.turnIds.push(t.id);
      await this.d.repo.putAssignment(a);
    }
    // The wave's assignments, frozen once recorded (#8): later additions or losses block its gate.
    if (!wave.assignmentIds) {
      wave.assignmentIds = env.assignments.map((a) => a.assignmentId);
      await this.d.repo.putRound(round);
    }
    p.phase = 'researching';
    p.corrections = 0;
    await this.save(p);
    const people = new Set(env.assignments.map((a) => a.agentId)).size;
    await this.event(p, 'success', `Wave ${env.waveId} (${env.wave}): ${env.assignments.length} assignment(s) for ${people} researcher(s). They start as the scheduler allows.`, { session: 'coordinator', roundId: round.id });
    await this.stepResearch(p);
  }

  /** One step of a pool wave: free finished conversations, start what the scheduler allows, advance what runs. */
  private async stepWave(p: LoopProject, mine: LoopAssignment[], detail: LoopProjectDetail): Promise<void> {
    const o = this.orch();
    const rp = await this.pool(p);
    const ttl = leaseTtl(p.config.researchTimeoutMs);
    await this.finishWave(mine.filter((a) => resolvedForBarrier(a)));
    // A rollover (#31) freezes new dispatch; work already sent continues.
    if (p.status === 'running' && !(await o.rollover?.isFrozen(rp.id))) await this.startWork(p, rp, mine, ttl);
    const started = (a: LoopAssignment) => {
      const t = detail.turns.find((x) => x.id === a.turnIds.at(-1));
      return !!a.v2?.dispatched || (!!t && t.state !== 'pending');
    };
    const live = mine.filter((a) => a.v2 && !resolvedForBarrier(a) && started(a));
    const byResearcher = new Map<string, LoopAssignment[]>();
    for (const a of live) byResearcher.set(a.v2!.agentId, [...(byResearcher.get(a.v2!.agentId) ?? []), a]);
    await Promise.all(
      [...byResearcher.values()].map(async (list) => {
        for (const a of list.sort((x, y) => x.order - y.order)) {
          await this.stepAssignment(p, a, detail);
          await this.renewLease(a, ttl);
        }
      }),
    );
  }

  /** Pool researchers of every project that wait for a human-verification check (#157): never planned ahead of one that can start. */
  private async heldAgents(): Promise<HeldAgent[]> {
    return (await this.d.repo.listProjects()).flatMap((x) =>
      x.orchestration ? (x.attentionHold?.sessions ?? []).flatMap((h) => (h.kind === 'captcha' && h.researcherId ? [{ projectId: x.orchestration!.registryProjectId, agentId: h.researcherId }] : [])) : [],
    );
  }

  /** Registry projects whose loop is stepped now: running and, with project admission, holding a slot. */
  private async startableProjects(): Promise<ReadonlySet<string>> {
    const admitted = this.d.admission?.view ? new Set((await this.d.admission.view()).active.map((e) => e.projectId)) : undefined;
    return new Set((await this.d.repo.listProjects()).flatMap((x) => (x.orchestration && x.status === 'running' && (!admitted || admitted.has(x.id)) ? [x.orchestration.registryProjectId] : [])));
  }

  private async startWork(p: LoopProject, rp: RegistryProject, mine: LoopAssignment[], ttlMs: number): Promise<void> {
    const o = this.orch();
    const now = this.now();
    const waiting = new Map(mine.filter((a) => a.v2 && !a.v2.dispatched && !a.v2.finished && !resolvedForBarrier(a)).map((a) => [a.v2!.workItemId, a]));
    if (!waiting.size) return;
    // Serialised with this worker's other scheduler changes (#174 D3); other workers are caught by the compare-and-set.
    const started = await withSchedulerLock(o.scheduler.store, o.scheduler.poolId, async () => {
      let state = (await o.scheduler.store.load(o.scheduler.poolId)) ?? emptySchedulerState();
      let live = await o.leases.live(now);
      // A worker that stopped between taking leases and recording the dispatch left them behind (#174 D2).
      const orphans = await findOrphanedDispatch({ projectId: rp.id, mine, waiting: [...waiting.values()], state, live, isEngine: this.isEngine, getTurn: (id) => this.d.repo.getTurn(id), stats: this.durability });
      if (orphans.release.length || orphans.requeue.length) log.info('loop recovery: dispatch left by a stopped worker reclaimed; nothing had been sent', { project: p.id, leases: orphans.release.length, slots: orphans.requeue.length });
      for (const l of orphans.release) await o.leases.release(l.conversationKey, l.fencingToken, now);
      for (const id of orphans.requeue) state = markFinished(state, id, { requeue: true });
      if (orphans.release.length) live = live.filter((l) => !orphans.release.includes(l));
      // Projects that are not stepped now never stand in line before this one; waiting exact prompts take their turn.
      const startable = await this.startableProjects();
      const view = planningView({ ...state, queue: [...state.queue, ...(this.exactScheduling?.contenders() ?? [])] }, (pid) => pid === rp.id || startable.has(pid), live, now);
      const plan = planDispatch(withHeldAgents(view, await this.heldAgents()), schedulerConfigOf(o), now, live);
      const take = plan.start.filter((it) => it.projectId === rp.id && waiting.has(it.id));
      const got = take.length ? (await acquireForPlan({ start: take, deferred: [] }, acquiringOwned(o.leases, o.registry), this.holder(), now, ttlMs)).started : [];
      if (!got.length && !orphans.requeue.length) return [];
      try {
        await o.scheduler.store.save(got.length ? commitDispatch(state, got.map((x) => x.item), now, schedulerConfigOf(o)) : state, o.scheduler.poolId);
      } catch (e) {
        // Another worker changed the schedule first: give the leases back and plan again next step.
        for (const x of got) await o.leases.release(x.item.conversationKey, x.lease.fencingToken, now);
        log.info('scheduler changed concurrently; dispatch planned again', { project: p.id, error: toActionError(e).message });
        return [];
      }
      return got;
    });
    for (const x of started) {
      const a = waiting.get(x.item.id)!;
      a.v2!.lease = { fencingToken: x.lease.fencingToken, expiresAt: x.lease.expiresAt };
      a.v2!.dispatched = true;
      a.updatedAt = now;
      await this.d.repo.putAssignment(a);
    }
  }

  private async renewLease(stale: LoopAssignment, ttlMs: number): Promise<void> {
    if (!stale.v2?.lease || stale.v2.finished) return;
    const now = this.now();
    if (stale.v2.lease.expiresAt - now > ttlMs / 2) return;
    // The stored record: the send check may have renewed or taken the lease over in this step.
    const a = (await this.d.repo.getAssignment(stale.id)) ?? stale;
    const lease = a.v2?.lease;
    if (!lease || a.v2!.finished) return;
    const r = await claimRecordedLease(this.orch().leases, { conversationKey: a.v2!.conversationKey, holder: this.holder(), fencingToken: lease.fencingToken, now, ttlMs }, this.durability);
    if (r.ok) a.v2!.lease = { fencingToken: r.lease.fencingToken, expiresAt: r.lease.expiresAt };
    else delete a.v2!.lease;
    a.updatedAt = now;
    await this.d.repo.putAssignment(a);
  }

  /**
   * Why a pool research message must not be typed now (#36): the fencing token
   * is checked against the lease store right before the send. A lost lease is
   * taken again only if the conversation is free; otherwise nothing is sent.
   */
  private async fenceProblem(p: LoopProject, turn: ChatTurn): Promise<string | undefined> {
    // Every message, coordinator included: only the holder of the project's step lease writes ahead and sends (#174 D1).
    await this.steps?.assertHeld(p.id);
    if (!p.orchestration || !turn.researcherId || !turn.assignmentId) return undefined;
    const a = await this.d.repo.getAssignment(turn.assignmentId);
    if (!a?.v2) return undefined;
    const o = this.orch();
    const now = this.now();
    const key = a.v2.conversationKey;
    if (a.v2.lease) {
      // Ours, or recorded here by an earlier worker generation: renewed or taken over with a higher token (#174 D1, D2).
      const c = await claimRecordedLease(o.leases, { conversationKey: key, fencingToken: a.v2.lease.fencingToken, holder: this.holder(), now, ttlMs: leaseTtl(p.config.researchTimeoutMs) }, this.durability);
      if (c.ok) {
        if (c.lease.fencingToken !== a.v2.lease.fencingToken) {
          a.v2.lease = { fencingToken: c.lease.fencingToken, expiresAt: c.lease.expiresAt };
          await this.d.repo.putAssignment(a);
        }
        return undefined;
      }
    }
    const rp = await this.pool(p);
    const r = await acquireOrTakeOver(o.leases, { conversationKey: key, projectId: rp.id, agentId: a.v2.agentId, holder: this.holder(), now, ttlMs: leaseTtl(p.config.researchTimeoutMs) }, this.isEngine, this.durability, o.registry);
    if (!r.ok) {
      if (a.v2.lease) {
        delete a.v2.lease;
        await this.d.repo.putAssignment(a);
      }
      return `The conversation of ${a.v2.agentId} is in use elsewhere (${r.reason}); nothing was sent. It is tried again later.`;
    }
    a.v2.lease = { fencingToken: r.lease.fencingToken, expiresAt: r.lease.expiresAt };
    delete a.v2.finished;
    await this.d.repo.putAssignment(a);
    return undefined;
  }

  /**
   * Records a usage-limit cooldown for a pool researcher's conversation in the
   * shared scheduler, so no new work is planned for it until the time the page
   * gave (or the default). When another conversation on the same account is
   * already cooling down (in any project sharing the scheduler), the limit is
   * the account's: every pool conversation on that account, in every project,
   * waits too. The first deadline is kept while the notice stays up.
   */
  private async coolDown(p: LoopProject, turn: ChatTurn, q: { evidence: string; retryAfterMs?: number }): Promise<void> {
    const key = conversationKeyOf(turn.url);
    if (!key) return;
    const now = this.now();
    const until = now + Math.min(Math.max(q.retryAfterMs ?? DEFAULT_QUOTA_COOLDOWN_MS, 60_000), SCHEDULER_LIMITS.maxCooldownMs);
    const siblings = (await this.pool(p)).researchers.filter((r) => r.provider === turn.session && r.conversationUrl).map((r) => conversationKeyOf(r.conversationUrl)!);
    let added: 'conversation' | 'account' | undefined;
    await this.mutateScheduler((st) => {
      const r = recordQuotaCooldown(st, { conversationKey: key, until, reason: q.evidence, accountReason: `Same account as ${turn.researcherId}: ${q.evidence}` }, now, siblings);
      added = r.scope;
      return r.state;
    });
    if (!added) return;
    const when = new Date(until).toISOString().slice(11, 16);
    const message =
      added === 'account'
        ? `${turn.researcherId} is at its usage limit too, so the limit is the account's: every ${SESSION_LABEL[turn.session]} researcher on that account waits until about ${when} UTC.`
        : `${turn.researcherId} is at its usage limit: no new work goes to its conversation until about ${when} UTC (${q.evidence}).`;
    await this.event(p, 'warning', message, { session: turn.session, ...(turn.assignmentId && { assignmentId: turn.assignmentId }) });
    this.d.notify?.(p, message);
  }

  /**
   * A pool assignment that has not been sent and must wait for a cooldown
   * gives its scheduler slot and lease back, so other conversations can use
   * them; the scheduler starts it again once the cooldown has passed.
   */
  private async yieldSlot(turn: ChatTurn): Promise<void> {
    const a = turn.assignmentId ? await this.d.repo.getAssignment(turn.assignmentId) : undefined;
    if (!a?.v2?.dispatched || a.v2.finished || turn.submittedAt || a.turnIds.length > 1) return;
    const id = a.v2.workItemId;
    await this.mutateScheduler((st) => markFinished(st, id, { requeue: true }));
    if (a.v2.lease) await this.orch().leases.release(a.v2.conversationKey, a.v2.lease.fencingToken, this.now());
    delete a.v2.lease;
    delete a.v2.dispatched;
    a.updatedAt = this.now();
    await this.d.repo.putAssignment(a);
  }

  /** Why a pool message must wait for a usage-limit cooldown, or undefined. */
  private async cooldownHold(turn: ChatTurn): Promise<string | undefined> {
    const o = this.orch();
    const key = conversationKeyOf(turn.url);
    const now = this.now();
    const st = await o.scheduler.store.load(o.scheduler.poolId);
    const c = st && key ? activeCooldown(st, key, turn.session, now) : undefined;
    if (!c) return undefined;
    return `${turn.researcherId} is at its usage limit until about ${new Date(c.until).toISOString().slice(11, 16)} UTC. Nothing new is sent to it before then.`;
  }

  /** Releases the leases and scheduler slots of finished (or, with `drop`, abandoned) pool assignments. */
  private async finishWave(list: LoopAssignment[], opts: { drop?: boolean } = {}): Promise<void> {
    const todo = list.filter((a) => a.v2 && !a.v2.finished);
    if (!todo.length) return;
    const o = this.orch();
    const now = this.now();
    const ids = new Set(todo.map((a) => a.v2!.workItemId));
    await this.mutateScheduler((st) => {
      let next = st;
      for (const id of ids) next = markFinished(next, id);
      if (opts.drop) next = { ...next, queue: next.queue.filter((it) => !ids.has(it.id)) };
      return next;
    });
    for (const a of todo) {
      if (a.v2!.lease) await o.leases.release(a.v2!.conversationKey, a.v2!.lease.fencingToken, now);
      delete a.v2!.lease;
      a.v2!.finished = true;
      a.updatedAt = now;
      await this.d.repo.putAssignment(a);
    }
  }

  /** The receipt check for one pool assignment, in the verifier's result shape. */
  private async checkReceipt(p: LoopProject, a: LoopAssignment, detail: LoopProjectDetail, dispatchedAt: number, claimed: string[]): Promise<HubDeliveryResult> {
    const rp = await this.pool(p);
    const baseline = detail.rounds.find((r) => r.id === a.roundId)?.wave?.baseline;
    if (!baseline || !rp.drive.folderId) return { status: 'error', message: 'The wave has no Drive baseline; nothing can be verified.', auth: false };
    const v2 = a.v2!;
    const base = {
      waveId: v2.waveId,
      assignment: { assignmentId: v2.assignmentId, agentId: v2.agentId, expectedFile: a.expectedFile, driveFolderId: a.driveFolderId, evidenceIds: v2.evidenceIds },
      ...(v2.report && { report: v2.report }),
      dispatchedAt,
      baseline,
      minChars: p.config.verification.minChars,
      now: this.now,
    };
    // Linked loops: the hub runs Session 02's check itself, with the same claimed files and minChars, then adds its scope holds.
    // It is the only Drive read path for the delivery (no second direct call); it records a verified, in-scope receipt.
    const hook = p.orchestration ? this.d.verification : undefined;
    if (hook) return hubVerifyDelivery(hook, rp.id, { ...base, claimedFileIds: claimed });
    const check = await verifyDelivery(this.orch().drive, {
      ...base,
      projectId: rp.id,
      authorizedFolderIds: [rp.drive.folderId],
      // Files already proving other assignments, here or in another loop (#43), never count again.
      receipts: claimed.map((fileId) => ({ fileId, assignmentId: '' })),
    });
    return asVerifyResult(check);
  }

  /** Every document of the wave is verified: the receipts go to the coordinator, then the register gate decides. */
  private async beginReconcile(p: LoopProject, round: LoopRound, after: LoopAssignment[]): Promise<void> {
    const wave = round.wave!;
    if (wave.receiptsTurnId) {
      // Recover rounds saved before the project, including records from older builds.
      p.phase = 'reconciling';
      round.state = 'reconciling';
      await this.save(p);
    } else {
      const rp = await this.pool(p);
      const receipts = after.filter((a) => a.v2?.receipt).map((a) => a.v2!.receipt!);
      const missing = after.filter((a) => a.v2 && !a.v2.receipt).map((a) => a.v2!.assignmentId);
      const body = receiptsMessage(rp.id, wave.waveId!, receipts, { requireAcknowledgement: true }) + (missing.length ? `\nNot delivered (optional researchers, do not record): ${missing.join(', ')}.` : '');
      const turn = await this.buildTurn(p, 'coordinator', 'receipts', (m) => `[Browser Agent · ref ${m}]\n${body}`, { roundId: round.id, key: `${round.id}:receipts` });
      wave.receiptsTurnId = turn.id;
      round.turnIds.push(turn.id);
      round.state = 'reconciling';
      await this.saveCoordinatorCheckpoint(p, { phase: 'reconciling' }, round, turn);
    }
    await this.event(p, 'success', `Wave ${wave.waveId}: every required document is verified in Google Drive. Sending the verified receipts to the coordinator.`, { roundId: round.id });
    await this.stepReconcile(p);
  }

  private async stepReconcile(p: LoopProject): Promise<void> {
    const round = p.currentRoundId ? await this.d.repo.getRound(p.currentRoundId) : undefined;
    const turnId = round?.wave?.receiptsTurnId;
    const turn = turnId ? await this.d.repo.getTurn(turnId) : undefined;
    if (!round || !turn) return this.block(p, 'The verified receipts message is missing.');
    if (turn.state === 'pending' && (await this.d.orchestration?.rollover?.isFrozen((await this.pool(p)).id))) {
      return this.block(p, 'A coordinator rollover is in progress: the verified receipts wait for the new coordinator.');
    }
    await this.stepTurn(p, turn);
    if (turn.state === 'blocked' || turn.state === 'uncertain' || turn.state === 'failed' || turn.state === 'timed_out') return this.coordinatorProblem(p, turn);
    if (turn.state !== 'replied') return;
    if (receiptAcknowledgementProblem(turn, (await this.pool(p)).id, round.wave!.waveId!)) {
      turn.state = 'submitted';
      delete turn.reply;
      delete turn.replyBlocks;
      delete turn.replyPage;
      delete turn.repliedAt;
      turn.deadline = this.now() + this.timeoutFor(p, turn);
      turn.updatedAt = this.now();
      await this.d.repo.putTurn(turn);
      return this.block(p, '[COORDINATOR_WAVE_ACK] The coordinator did not acknowledge the verified receipts for this project and wave. Regenerate or correct the reply to that receipts message in the saved conversation, then resume. The receipts will not be resent.');
    }
    await this.runGate(p, round);
  }

  /**
   * Linked loops: the hub's account check for the registry project, with no
   * Google request. A message when the project must not be read now (bound to
   * another or an unknown account, or its scope cannot be loaded), `'busy'`
   * while the hub's queue is full, undefined when reads may go ahead.
   */
  private async accountHold(p: LoopProject, registryProjectId: string): Promise<string | 'busy' | undefined> {
    const hook = p.orchestration ? this.d.verification : undefined;
    if (!hook) return undefined;
    const c = await hubAccountCheck(hook, registryProjectId);
    return c.status === 'ok' ? undefined : c.status === 'busy' ? 'busy' : c.message;
  }

  /** The master register gate (#38), read-only. Open: the round is complete. Closed: "Next" waits for the owner. */
  private async runGate(p: LoopProject, round: LoopRound): Promise<void> {
    if (this.readWaiting(p)) return;
    const rp = await this.pool(p);
    // Linked loops: the gate's reads share one verification pass (#174), dropped when the gate ends.
    const pass = p.orchestration ? this.d.verification?.beginPass?.(rp.id) : undefined;
    try {
      await this.runGateIn(p, round, rp);
    } finally {
      pass?.end();
    }
  }

  private async runGateIn(p: LoopProject, round: LoopRound, rp: Awaited<ReturnType<ResearchLoopEngine['pool']>>): Promise<void> {
    const wave = round.wave!;
    const detail = (await this.d.repo.detail(p.id))!;
    const mine = detail.assignments.filter((a) => a.roundId === round.id && a.v2);
    // Linked loops: the account binding before any read (the direct gate reads Sheets and Drive, the hub's gate Sheets).
    const held = await this.accountHold(p, rp.id);
    if (held === 'busy') return; // the hub's queue is full: the gate runs again on the next step
    if (held) return this.block(p, `The master register was not checked for wave ${wave.waveId}: ${held} "${NEXT_MESSAGE}" stays blocked; resume once the bound account is connected.`);
    // The unified wave gate (#8): roster, frozen assignments, binding, staleness, folder and duplicates (file and text) across waves and projects.
    const others = await Promise.all((await this.d.repo.listProjects()).filter((x) => x.id !== p.id).map((x) => this.d.repo.detail(x.id, 0)));
    const waveCheck = evaluateWaveDeliveries({
      projectId: rp.id,
      waveId: wave.waveId!,
      roster: wave.roster,
      ...(wave.assignmentIds && { frozenAssignmentIds: wave.assignmentIds }),
      assignments: mine.map((a) => ({ assignmentId: a.v2!.assignmentId, agentId: a.v2!.agentId, label: `${a.v2!.agentId} (${a.v2!.assignmentId})`, required: a.v2!.required, driveFolderId: a.driveFolderId, dispatchedAt: a.submittedAt ?? a.createdAt, ...(a.v2!.receipt && { receipt: a.v2!.receipt, recordedFileId: a.artifact?.fileId ?? '' }) })),
      projectDeliveries: detail.assignments.filter((a) => a.roundId !== round.id && a.v2?.receipt).map((a) => ({ assignmentId: a.v2!.assignmentId, fileId: a.v2!.receipt!.fileId, label: `${a.v2!.agentId} (${a.v2!.assignmentId})`, ...(a.v2!.receipt!.textFingerprint && { textFingerprint: a.v2!.receipt!.textFingerprint }) })),
      otherClaimedFiles: claimedFiles(others.filter((x): x is LoopProjectDetail => !!x)),
      policy: { requireIndependent: true, requireContent: true, requireMarker: true },
    });
    const register = await this.readPoolRegister(p, rp, wave.waveId!, mine);
    const g: GateResult = waveCheck.ok ? register : { ...register, open: false, problems: [...waveCheck.gaps.map((x) => ({ kind: 'unverified_receipt' as const, message: x.message, ...(x.assignmentId && { assignmentId: x.assignmentId }) })), ...register.problems] };
    wave.gate = { open: g.open, at: this.now(), problems: g.problems.map((x) => x.message) };
    if (!g.open) {
      await this.d.repo.putRound(round);
      const first = wave.gate.problems.slice(0, 3).join(' ');
      return this.waitOrBlock(p, `The master register does not record wave ${wave.waveId} yet: ${first}${wave.gate.problems.length > 3 ? ` (+${wave.gate.problems.length - 3} more)` : ''} "${NEXT_MESSAGE}" stays blocked. Fix the register or ask the coordinator, then resume to check again.`, onlyTemporary(g));
    }
    delete p.readOutage;
    p.orchestration!.registerSnapshot = g.snapshot;
    round.state = 'completed';
    round.finishedAt = this.now();
    await this.d.repo.putRound(round);
    await this.event(p, 'success', `Wave ${wave.waveId} complete: the master register records every verified document.`, { roundId: round.id });
    await this.afterRound(p);
  }

  private async readPoolRegister(p: LoopProject, rp: RegistryProject, waveId: string, mine: LoopAssignment[]): Promise<GateResult> {
    const { sheets, drive: drivePort } = this.orch();
    const input = {
      waveId,
      receipts: mine.flatMap((a) => a.v2?.receipt ? [a.v2.receipt] : []),
      requiredAssignmentIds: mine.flatMap((a) => a.v2?.required ? [a.v2.assignmentId] : []),
      ...(p.orchestration?.registerSnapshot && { previousSnapshot: p.orchestration.registerSnapshot }),
      requireContentVerification: true,
    };
    const register = await runRegisterGate({ ...input, projectId: rp.id, drive: rp.drive, sheets, drivePort });
    const scoped = this.d.verification ? await hubRegisterProblems(this.d.verification, rp.id, input) : [];
    return withScopeHolds(register, scoped);
  }

  /** Compare-and-set update of the shared scheduler state (#174 D3): serialised here, jittered retries across workers, transient on exhaustion. */
  private async mutateScheduler(fn: (s: SchedulerState) => SchedulerState): Promise<void> {
    const o = this.orch();
    await mutateSchedulerState(o.scheduler.store, o.scheduler.poolId, fn, { stats: this.durability });
  }

  private holder(): string {
    return this.holderId;
  }

  /** Whether a lease holder is an engine worker generation (this one or an earlier one). */
  private readonly isEngine = (holder: string) => isEngineHolder(holder, this.d.orchestration?.holder ?? 'research-loop');

  /* ---------------------------- helpers ---------------------------- */

  private async unresolved(p: LoopProject): Promise<LoopAssignment[]> {
    const detail = await this.d.repo.detail(p.id);
    return (detail?.assignments ?? []).filter((a) => a.status !== 'completed');
  }

  /** Assignments that hold "Next" back (an optional pool researcher's definitive failure does not). */
  private async blocking(p: LoopProject): Promise<LoopAssignment[]> {
    const detail = await this.d.repo.detail(p.id);
    return (detail?.assignments ?? []).filter((a) => !resolvedForBarrier(a) && !(a.exact && exactResolved(a)));
  }

  /**
   * Delivery gate for "Next" of an unlinked loop (#8), on the unified pool
   * model (see ./legacyPool.ts): the last frozen wave (other than
   * `exceptRoundId`, the round now asking) must pass `evaluateWaveDeliveries`,
   * each Drive-verified receipt's document must still pass `recheckReceipt`,
   * and, when a master register is configured, `runRegisterGate` must open
   * for the wave with every earlier receipt still recorded. Waves frozen
   * before the unification (#100 `roster`/`receipt`) are converted with
   * their original binding. Returns why "Next" must wait, or undefined.
   * Reads only; the register result is stored on the wave.
   */
  private async deliveryGate(p: LoopProject, exceptRoundId?: string): Promise<string | undefined> {
    // Linked pools gate their own waves (receipts + register, see runGate and waveHold).
    if (p.orchestration) return undefined;
    const detail = (await this.d.repo.detail(p.id, 0))!;
    const wave = lastFrozenWave(detail.rounds, exceptRoundId);
    if (!wave) return undefined; // rounds from before #8 keep the status-only barrier
    const policy = p.config.deliveryGate;
    const others = await Promise.all((await this.d.repo.listProjects()).filter((o) => o.id !== p.id).map((o) => this.d.repo.detail(o.id, 0)));
    const input = legacyWaveInput(wave, detail.assignments, policy, claimedFiles(others.filter((x): x is LoopProjectDetail => !!x)))!;
    const res = evaluateWaveDeliveries(input);
    if (!res.ok) return waveGateMessage(res.gaps);
    const label = (assignmentId: string) => {
      const a = detail.assignments.find((x) => x.id === assignmentId);
      return a ? assignmentLabel(a) : assignmentId;
    };
    const port = this.recheckPort();
    if (port) {
      for (const r of res.receipts.filter((x) => x.method === 'drive_api')) {
        const v = await this.recheckLegacy(r, port);
        if (v.status === 'valid') continue;
        if (v.status === 'changed') {
          if (policy?.pinRevision) return `"${NEXT_MESSAGE}" was not sent: ${label(r.assignmentId)}'s document changed after it was verified. Check it again before the next wave.`;
          continue;
        }
        return `"${NEXT_MESSAGE}" was not sent: ${label(r.assignmentId)}: ${v.message}`;
      }
    }
    if (policy?.register) {
      const first = !wave.reconciliation;
      const g = await this.legacyRegisterGate(p, detail, wave.id, input.projectId, input.waveId, res.receipts);
      wave.reconciliation = { at: this.now(), ok: g.open, rows: g.snapshot.length, checked: res.receipts.length, problems: g.problems.slice(0, 20).map((x) => x.message) };
      await this.d.repo.putRound(wave);
      if (!g.open) {
        // Manual relay (unlinked coordinators were not briefed on the receipts protocol): the text to give the coordinator, IDs only.
        if (first) await this.event(p, 'info', `Give the coordinator the verified receipts to record in the master register:\n${receiptsMessage(input.projectId, input.waveId, res.receipts)}`, { roundId: wave.id });
        const shown = g.problems.slice(0, 5).map((x) => x.message);
        const more = g.problems.length > shown.length ? ` (+${g.problems.length - shown.length} more)` : '';
        return `"${NEXT_MESSAGE}" was not sent: the master register does not reconcile with the verified receipts. ${shown.join(' ')}${more} Ask the coordinator to record the receipts, then request Next again.`;
      }
      p.registerSnapshot = g.snapshot;
      await this.save(p);
    }
    return undefined;
  }

  /** Read-only Drive access for re-checking receipts: the verifier's own, else the pool's. */
  private recheckPort(): DriveReadPort | undefined {
    return this.d.verifier.readPort?.() ?? this.d.orchestration?.drive;
  }

  /**
   * `recheckReceipt` for a legacy receipt. Receipts stored before the
   * unification only know Drive's modifiedTime (`m:` revision keys): a
   * "changed" verdict on one of those is confirmed against modifiedTime, as
   * the #100 gate did, so a Drive version field alone never reads as a change.
   */
  private async recheckLegacy(r: PoolReceipt, port: DriveReadPort): ReturnType<typeof recheckReceipt> {
    const v = await recheckReceipt(r, port, { checkContent: !!r.contentFingerprint });
    if (v.status !== 'changed' || !r.revisionKey.startsWith('m:')) return v;
    try {
      const f = await port.fileMeta(r.fileId);
      if (Date.parse(f.modifiedTime ?? '') === Date.parse(r.revision.modifiedTime)) return { status: 'valid', notes: [] };
    } catch {
      /* the verdict stands */
    }
    return v;
  }

  /** The unified register gate for an unlinked loop's wave (#8): read-only, fails closed. */
  private async legacyRegisterGate(p: LoopProject, detail: LoopProjectDetail, roundId: string, projectId: string, waveId: string, receipts: PoolReceipt[]): Promise<GateResult> {
    const reg = p.config.deliveryGate!.register!;
    const sheets = this.d.sheets ?? this.d.orchestration?.sheets;
    if (!sheets) return { open: false, problems: [{ kind: 'access_denied', message: 'The master register is configured but Google Sheets read access is not set up.' }], snapshot: [] };
    const frozen = new Set(detail.rounds.filter((r) => r.poolWave || r.roster).map((r) => r.id));
    const history = detail.assignments.filter((a) => a.roundId !== roundId && frozen.has(a.roundId)).flatMap((a) => {
      const r = receiptOf(a);
      return r ? [r] : [];
    });
    // Owner decision (PR #123): unlinked loops accept the legacy register format too, mapped into the unified check.
    const known = detail.assignments.flatMap((a) => {
      const r = receiptOf(a);
      return r ? [{ fileId: r.fileId, assignmentId: r.assignmentId, waveId: r.waveId, researchId: a.researchId, agent: a.agent, round: a.round }] : [];
    });
    const read: SheetsReadPort = {
      getValues: async (id, range) => {
        const values = await sheets.getValues(id, range);
        return adaptLegacyRegister(values, known, this.now(), { loopProjectId: p.id, projectId }) ?? values;
      },
    };
    return runRegisterGate({
      projectId,
      waveId,
      receipts,
      requiredAssignmentIds: receipts.map((r) => r.assignmentId),
      ...(p.registerSnapshot && { previousSnapshot: p.registerSnapshot }),
      // The wave gate already applied the project's independence and content policy.
      requireContentVerification: false,
      historyReceipts: history,
      drive: { registerSpreadsheetId: reg.spreadsheetId, registerRange: reg.range, libraryFolderIds: [] },
      sheets: read,
    });
  }

  /** Whether a gate's Google reads failed a moment ago and the next attempt is not due yet. */
  private readWaiting(p: LoopProject): boolean {
    return !!p.readOutage && this.now() < p.readOutage.nextAt;
  }

  private async readAnswered(p: LoopProject): Promise<void> {
    if (!p.readOutage) return;
    delete p.readOutage;
    await this.save(p);
  }

  /** A temporary Google read failure waits and is read again (./readOutage.ts); anything else, or one that lasts, asks the owner. Nothing advances either way. */
  private async waitOrBlock(p: LoopProject, reason: string, temporary: boolean): Promise<void> {
    const outage = temporary ? nextReadOutage(p.readOutage, this.now()) : undefined;
    if (!outage) return this.block(p, reason);
    p.readOutage = outage;
    await this.save(p);
    if (outage.attempts === 1) await this.event(p, 'info', `Google did not answer a check. Nothing is sent meanwhile; it is checked again automatically.`);
  }

  private async block(p: LoopProject, reason: string): Promise<void> {
    delete p.readOutage;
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

  /**
   * Stores the loop's next step together with its round and message. `next` reaches the in-memory loop only once
   * all three are stored: a failed save is followed by `block()`, which stores the loop, and it must never point
   * at a round or message that does not exist.
   */
  private async saveCoordinatorCheckpoint(p: LoopProject, next: Partial<Pick<LoopProject, 'currentRoundId' | 'phase' | 'corrections'>>, round: LoopRound, turn: ChatTurn): Promise<void> {
    this.stampProject(p);
    await this.d.repo.putCoordinatorCheckpoint({ ...p, ...next }, round, turn);
    Object.assign(p, next);
    this.d.emit?.(p);
  }

  private async save(p: LoopProject): Promise<void> {
    this.stampProject(p);
    await this.d.repo.putProject(p);
    this.d.emit?.(p);
  }

  private stampProject(p: LoopProject): void {
    // A step that was running when the stop was requested keeps the stored intent (#265).
    if (this.stops.requested(p.id)) p.stopRequestedAt ??= this.now();
    p.updatedAt = this.now();
  }

  /**
   * Runs `fn` under this loop's step lock, for the coordinator rollover
   * (./coordinatorRollover.ts), which re-points a linked loop after a new
   * coordinator generation is activated. `save` and `event` are the engine's own.
   */
  withLoop<T>(id: string, fn: (p: LoopProject, io: LoopIo) => Promise<T>): Promise<T> {
    return this.locked(id, async () =>
      fn(await this.project(id), {
        save: (p) => this.save(p),
        event: (p, level, message) => this.event(p, level, message, { session: 'coordinator' }),
        reconcileTabs: async () => void (await this.d.sessionTabs?.reconcile().catch(() => undefined)),
        stopped: () => this.checkpoint(id).then(() => false, (e: unknown) => {
          if (isStopRequested(e)) return true;
          throw e;
        }),
      }),
    );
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

/**
 * The nonce tag at the start of a long coordinator message (#32): ChatPage
 * reports only the first 500 characters of the last user message, and the
 * adapter reads a reply only when that text carries this round's tag.
 */
function nonceLine(nonce: string): string {
  return `[bia nonce ${nonce}]`;
}

function waveCorrectionPrompt(error: string, projectId: string, nonce: string, marker: string): string {
  return [
    `[Browser Agent · ref ${marker}]`,
    nonceLine(nonce),
    `Your last reply could not be used: ${error}`,
    `Nothing was sent to the researchers. Reply again with exactly one ${ASSIGNMENT_PROTOCOL} JSON object in a \`\`\`json code block for project ${projectId}: "research_assignments" (a new wave_id, a higher wave, researcher IDs from the roster) or "research_complete". Copy the nonce ${nonce}.`,
  ].join('\n');
}

function urlOf(c: LoopConfig, key: LoopSessionKey): string | undefined {
  return key === 'coordinator' ? c.coordinatorUrl : c.agents[key].url;
}

/** Applies input to a config and validates every field. Throws INVALID_ACTION on bad values. */
const SESSION_PAUSED_TEXT = 'Paused by the owner for this session: nothing new is typed into it until it is resumed.';
const sessionLabelOf = (sessionId: string): string => (sessionId in SESSION_LABEL ? SESSION_LABEL[sessionId as LoopSessionKey] : sessionId);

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
  // Exact mode (./exactLoop.ts): kept from the base unless the input sets it.
  const protocol = input.protocol ?? base?.protocol;
  if (protocol !== undefined) {
    if (!(LOOP_PROTOCOL_MODES as readonly string[]).includes(protocol)) throw invalid('Unknown coordinator protocol.');
    config.protocol = protocol;
  }
  const mode = input.dispatchMode ?? base?.dispatchMode;
  if (mode !== undefined) {
    if (!(EXACT_DISPATCH_MODES as readonly string[]).includes(mode)) throw invalid(`Unknown dispatch mode: use ${EXACT_DISPATCH_MODES.map((m) => `"${m}"`).join(', ')}.`);
    config.dispatchMode = mode;
  }
  // The owner's exact-mode master prompt (rollover): kept verbatim, local only; null or empty removes it.
  const master = input.exactMasterPrompt === undefined ? base?.exactMasterPrompt : input.exactMasterPrompt;
  if (typeof master === 'string' && master.trim()) {
    if (master.length > MAX_EXACT_MASTER_PROMPT) throw invalid(`The master prompt is longer than ${MAX_EXACT_MASTER_PROMPT} characters.`);
    config.exactMasterPrompt = master;
  } else if (master !== undefined && master !== null && typeof master !== 'string') throw invalid('The master prompt must be text.');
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

/** A closed gate whose every problem is a read Google did not answer. */
function onlyTemporary(g: GateResult): boolean {
  return !g.open && g.problems.length > 0 && g.problems.every((x) => x.temporary);
}

function nextAction(d: LoopProjectDetail): string {
  const p = d.project;
  if (p.status === 'completed') return 'Research completed.';
  if (p.status === 'stopped') return 'Stopped.';
  if (p.status === 'paused') return p.blockedReason ? `Paused: ${p.blockedReason}` : 'Paused.';
  if (p.blockedReason) return p.blockedReason;
  if (p.readOutage) return 'Waiting for Google to answer a check. It is repeated automatically.';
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
    case 'reconciling':
      return 'Waiting for the coordinator to record the verified documents in the master register.';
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
