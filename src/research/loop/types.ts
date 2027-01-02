/**
 * Milestone 7: the continuous research loop (see docs/RESEARCH-LOOP.md).
 *
 * A ChatGPT conversation (the coordinator) hands out research assignments.
 * The extension types them into fixed Perplexity and Gemini conversations,
 * waits for each agent to publish its document to Google Drive, checks the
 * document in Drive itself, and only then sends "Next" to the coordinator.
 */

import type { ReadOutage } from './readOutage';
import type { ConfirmationPolicy } from './confirmationPolicy';
import type { ConfirmationLedgerEntry } from './dispatch';
import type { OpsView } from './opsView';
import type { DeliveryReportV2, RequiredDeliverable } from '../orchestration/assignmentProtocol';
import type { DeliveryHold, PackagePart, Reconciliation } from '../orchestration/deliveryHolds';
import type { DeliveryReceipt as PoolReceipt, FolderBaseline } from '../orchestration/deliveryReceipt';
import type { RegisterRow } from '../orchestration/registerGate';
import type { CoordinatorGeneration, RosterSnapshot } from '../orchestration/registry';
import type { RolloverIntent } from '../orchestration/rollover';
import type { AttentionSession } from './sessionAttention';
import type { AdapterState } from '../orchestration/adapters/types';
import type { ExactCodeBlock, ExactSource } from './exactExtract';
import type { LabelBaseline, PageLabels } from './labelDrift';
import type { PoolLaunchIntent } from './poolLaunch';

export const LOOP_AGENTS = ['perplexity', 'gemini'] as const;
export type LoopAgent = (typeof LOOP_AGENTS)[number];
/** The three chat sessions a loop drives. */
export type LoopSessionKey = 'coordinator' | LoopAgent;
export type LoopPlatform = 'chatgpt' | 'perplexity' | 'gemini';

export const SESSION_PLATFORM: Record<LoopSessionKey, LoopPlatform> = { coordinator: 'chatgpt', perplexity: 'perplexity', gemini: 'gemini' };
export const SESSION_LABEL: Record<LoopSessionKey, string> = { coordinator: 'ChatGPT', perplexity: 'Perplexity', gemini: 'Gemini' };

export interface LoopAgentConfig {
  /** The persistent conversation the agent's prompts go to. Never replaced by a new chat. */
  url?: string;
  role: string;
  enabled: boolean;
  /** Where the URL came from: typed by the user (wins) or proposed by the coordinator. */
  urlSource?: 'user' | 'coordinator';
}

export interface DriveVerificationSettings {
  /**
   * `metadata`: file exists, is not trashed, sits in the folder, is newer than the
   * assignment and is not empty (drive.metadata.readonly).
   * `content`: also reads the document text (drive.readonly) and checks its length.
   */
  mode: 'metadata' | 'content';
  /** With `content`: the document must have at least this many characters. */
  minChars: number;
  /** How long to keep checking Drive after an agent finished, before asking the user. */
  publicationTimeoutMs: number;
}

export interface LoopConfig {
  projectName: string;
  description?: string;
  coordinatorUrl: string;
  agents: Record<LoopAgent, LoopAgentConfig>;
  /** Google Drive folder id (parsed from a folder URL or typed). */
  driveFolderId?: string;
  driveFolderSource?: 'user' | 'coordinator';
  documentFormat?: string;
  workflowInstructions?: string;
  completionCriteria?: string;
  verification: DriveVerificationSettings;
  /** How long an agent may research before it is marked timed out. */
  researchTimeoutMs: number;
  /** How long the coordinator may take to answer. */
  coordinatorTimeoutMs: number;
  /** Delivery receipt and register policy for "Next" (#8, #37, #38; see ./legacyPool.ts). Absent: default receipt checks, no register. */
  deliveryGate?: DeliveryGateSettings;
  /**
   * How the loop talks to the coordinator (P0 "Exact Continuous Research
   * Loop", see ./exactLoop.ts). `exact`: ChatGPT is the coordinator and writes
   * the prompts; the extension types each one into its researcher
   * conversation byte-for-byte and sends the coordinator nothing but "Next".
   * `structured` (or absent, for loops saved before exact mode): the
   * extension's own protocol (setup message, briefing, nonce, wrapped prompts).
   * New projects created in the side panel default to `exact`.
   */
  protocol?: LoopProtocolMode;
  /** Exact mode only: how prompts are dispatched (see EXACT_DISPATCH_MODES). Absent: `sequential`. */
  dispatchMode?: ExactDispatchMode;
  /**
   * Exact mode only: the owner's own master prompt, stored locally with the
   * loop (never sent anywhere else). A coordinator rollover pastes it
   * verbatim, as the only message, into the new coordinator conversation.
   * Absent: an exact-mode rollover pauses and asks the owner to save one.
   */
  exactMasterPrompt?: string;
}

/** Longest master prompt an exact-mode rollover pastes (the rollover handoff limit). */
export const MAX_EXACT_MASTER_PROMPT = 60_000;

export const LOOP_PROTOCOL_MODES = ['exact', 'structured'] as const;
export type LoopProtocolMode = (typeof LOOP_PROTOCOL_MODES)[number];

/**
 * Exact-mode dispatch modes (owner decision 2026-12-19; see ./exactLoop.ts).
 * In every mode the prompts are typed byte-for-byte, one Send at a time, each
 * checked in its conversation after Send, and "Next" goes to the coordinator
 * only once every assignment of the wave is verified in Drive (and the
 * register check passes).
 *
 *  - `sequential` (default, "Strict sequential"): prompts are typed in
 *    dispatch order (Perplexity 01…N, then Gemini 01…N); a prompt that cannot
 *    be typed yet holds every prompt after it.
 *  - `prefetch` ("Prompt prefetch", opt-in): as `sequential`, and "Next" is
 *    sent to the coordinator early, once every prompt of the wave is typed
 *    and checked in its conversation (exactly "Next", once per wave). Its
 *    reply is extracted and held in the local queue; nothing from it is
 *    dispatched until the current wave is verified in Drive (and the register
 *    checked), and "Next" is then not typed again.
 *  - `rolling` ("Rolling per researcher"): each researcher conversation is a
 *    lane: a prompt that cannot be typed yet holds only its own lane, and a
 *    researcher's next prompt goes out once its own previous assignment is
 *    verified in Drive.
 */
export const EXACT_DISPATCH_MODES = ['sequential', 'prefetch', 'rolling'] as const;
export type ExactDispatchMode = (typeof EXACT_DISPATCH_MODES)[number];

/** Whether the loop runs in exact mode. */
export const isExactMode = (c: Pick<LoopConfig, 'protocol'>): boolean => c.protocol === 'exact';

export type LoopStatus = 'draft' | 'running' | 'paused' | 'awaiting_user' | 'completed' | 'stopped' | 'failed';

/** What the loop is doing, independent of whether it is paused. */
export type LoopPhase =
  | 'configured'
  | 'initializing'
  | 'confirming_config'
  | 'checking_sessions'
  | 'ready'
  | 'requesting_next'
  | 'researching'
  /** Linked projects (#42): verified receipts sent to the coordinator; "Next" waits for the register gate. */
  | 'reconciling'
  | 'completed';

export interface SessionCheckResult {
  ok: boolean;
  at: number;
  message: string;
  url?: string;
}

/** Values the coordinator proposed at initialisation, waiting for the user to accept them. */
export interface ProposedConfig {
  perplexityUrl?: string;
  geminiUrl?: string;
  driveFolderId?: string;
  warnings: string[];
}

export interface LoopProject {
  /** Explicit, bounded pool launch; local-only, absent on ordinary Exact loops. */
  exactPoolLaunch?: PoolLaunchIntent;
  /** Local preference; opening tabs never authorizes sending messages. */
  autoOpenOnSave?: boolean;
  tabOpenWarning?: string;
  id: string;
  config: LoopConfig;
  status: LoopStatus;
  phase: LoopPhase;
  /** When the one-time initialisation was accepted. */
  initializedAt?: number;
  /** Set while the user must accept coordinator-provided URLs or folder. */
  proposed?: ProposedConfig;
  sessionChecks: Partial<Record<LoopSessionKey, SessionCheckResult>>;
  /** Browser tabs the loop uses (ids change after a browser restart; the URL is what counts). */
  tabs: Partial<Record<LoopSessionKey, number>>;
  /** The round being worked on (latest). */
  currentRoundId?: string;
  /** Coordinator turn waiting for a reply outside a round (initialisation, corrections). */
  pendingTurnId?: string;
  /** Automatic corrections asked of the coordinator in the current step. */
  corrections: number;
  /** Why the loop waits for the user, when it is not an assignment's own state. */
  blockedReason?: string;
  /** Google reads for a gate keep failing: read again at `nextAt`; the owner is asked when it lasts (./readOutage.ts). */
  readOutage?: ReadOutage;
  /**
   * When the owner's stop was requested (#265). Written with the next save
   * after the request, even by a step that was already running, so a restart
   * before the stop completed still finishes it and sends nothing.
   */
  stopRequestedAt?: number;
  /** Rounds keep going automatically after verification (the loop); off: one round per "Start". */
  autoContinue: boolean;
  /** Bounded continuous mode (#40): rounds started automatically before the loop waits for the owner. Absent: unbounded (legacy). */
  autoContinueLimit?: number;
  /** Rounds started automatically since the owner last started the loop or changed the mode. */
  autoRoundsStarted?: number;
  completion?: { at: number; summary: string; deliverables: string[]; flagged?: string };
  /** What each conversation has been observed to be able to do (#41, see ./capabilities.ts). */
  capabilities?: Partial<Record<LoopSessionKey, Partial<Record<CapabilityKind, CapabilityRecord>>>>;
  /**
   * Model and mode labels first seen per session (researcher ID for pool
   * researchers), the drift reference when none is configured (Milestone 03,
   * see ./labelDrift.ts). Evidence only: drift warns, it never blocks.
   */
  labelBaselines?: Record<string, LabelBaseline>;
  /**
   * Unlinked loops only (coordinator rollover, #31; see ./localRollover.ts):
   * the loop is its own coordinator registry. The rollover intent, the active
   * coordinator generation (1 when absent), the archived coordinator
   * conversations, the revision the activation's compare-and-set checks, the
   * generation the loop's messages were moved to, and a rollover proposed
   * because the coordinator page reported a full conversation.
   */
  coordinatorRollover?: RolloverIntent;
  coordinatorGeneration?: number;
  coordinatorArchive?: CoordinatorGeneration[];
  coordinatorRevision?: number;
  coordinatorAdopted?: number;
  coordinatorProposal?: { at: number; evidence: string };
  /**
   * Opt-in link to a researcher-pool registry project (see ./orchestrationLink.ts).
   * Absent: the legacy two-agent loop, unchanged.
   */
  orchestration?: LoopOrchestrationLink;
  /** Browser tabs of pool researchers, by stable researcher ID (linked projects only). */
  researcherTabs?: Record<string, number>;
  /** Unlinked loops with a master register (#8): register rows of the last snapshot that opened the gate. */
  registerSnapshot?: RegisterRow[];
  /**
   * Sessions that needed the owner while the loop ran (#66, see ./sessionAttention.ts):
   * signed out, CAPTCHA, another account or another page. The loop waits; resume
   * checks each of them again before anything is typed.
   */
  attentionHold?: { at: number; reason: string; sessions: AttentionSession[] };
  /**
   * When each session's last human-verification check was found completed
   * (#157), by session or researcher ID. A session that shows a check again
   * soon after waits for the owner's Resume.
   */
  challengeClears?: Record<string, number>;
  /**
   * Sessions the owner paused from the tab control centre, by planner session
   * ID (`coordinator`, `perplexity`, `gemini`, or a pool researcher's stable ID).
   * Nothing new is typed into a paused session; replies already on their way
   * are still read. Local only; cleared by the owner's per-session resume.
   */
  sessionPauses?: Record<string, { at: number }>;
  /**
   * Unlinked loops (#35): when the coordinator first answered a protocol v2
   * "Next" (it has had the v2 briefing). Cleared when the loop is initialised
   * again or linked/unlinked, so the next "Next" briefs it again.
   */
  protocolV2BriefedAt?: number;
  /**
   * Milestone 03 (#33): the owner's local policy for provider confirmation
   * requests (see ./confirmationPolicy.ts). Absent: `ask`, every confirmation
   * pauses for the owner. `auto_exact` is an explicit opt-in.
   */
  providerConfirmations?: ConfirmationPolicy;
  createdAt: number;
  updatedAt: number;
}

/**
 * How the last delivery check of a linked loop chose what to read (#244): a
 * `full` check of every due assignment, or a `hint` from the Drive changes
 * feed (only the assignments it named were checked; the others were not
 * counted as a check). Counts only.
 */
export interface DriveCheckSummary {
  at: number;
  mode: 'full' | 'hint';
  /** Why a full check (first run, every 5th check, account changed, feed error...); `forced` when the owner asked to check now. */
  reason?: string;
  /** Assignments checked / left for a later check. */
  checked: number;
  skipped: number;
  /** Changes read from the feed and how many touched this project. */
  changesRead: number;
  changesMatched: number;
  /** Folder metadata reads served from this pass's memo / sent to Google. */
  folderReads?: { hits: number; misses: number };
}

export interface LoopOrchestrationLink {
  registryProjectId: string;
  linkedAt: number;
  /** Coordinator generation that has been given the v2 protocol briefing. */
  briefedGeneration?: number;
  /** Register rows of the last snapshot that opened the gate (#38). */
  registerSnapshot?: RegisterRow[];
  /** The last delivery check's plan (#244, #174): counts only, no file or folder IDs. */
  driveCheck?: DriveCheckSummary;
  /**
   * The coordinator page reported context exhaustion (#31): a rollover is
   * proposed to the owner. Only a proposal; it never starts one. Cleared when
   * a new coordinator generation is adopted.
   */
  rolloverProposal?: { at: number; evidence: string };
  /** Last session check of each pool researcher's conversation, by researcher ID. */
  researcherChecks?: Record<string, SessionCheckResult>;
  /** A round was asked for while the pool still needed its session check: it starts once the check passes. */
  roundAfterCheck?: boolean;
  /** The coordinator rollover (#31) this loop is running, until it is activated or rolled back. */
  rollover?: LoopRolloverRun;
}

/** Engine-side progress of a rollover: the intent itself lives in the rollover store. */
export interface LoopRolloverRun {
  intentId: string;
  /** Tab showing the new conversation. */
  tabId?: number;
  /** Conversation counts right before the handoff was typed. */
  baseline?: { userCount: number; assistantCount: number };
  /** Reply being written: its hash and since when it is unchanged. */
  poll?: { hash: string; since: number };
  /** The activation or rollback has been applied to the loop. */
  settled?: boolean;
}

export type CapabilityKind = 'drive_publish' | 'session_access' | 'quota' | 'ui';
export type CapabilityState = 'unknown' | 'available' | 'partial' | 'blocked';
export interface CapabilityRecord {
  state: CapabilityState;
  /** What was observed, in words (untrusted page text is truncated). */
  evidence: string;
  at: number;
  /** For quota: new prompts are held until this time. */
  until?: number;
}

/* ------------------------------------------------------------------ */
/* Chat turns: every message the extension types into a conversation   */
/* ------------------------------------------------------------------ */

/**
 * `adopt` (exact mode): the coordinator's latest finished reply is read as the
 * first wave without typing anything. Such a turn is created already
 * `submitted`, with empty text, and is never typed.
 */
export type TurnKind = 'init' | 'next' | 'correction' | 'research' | 'publication_followup' | 'check' | 'receipts' | 'adopt';

export type TurnState =
  /** Not sent. */
  | 'pending'
  /** Write-ahead: the extension is typing / clicking Send. After a crash this is checked against the page. */
  | 'submitting'
  /** Sent; the reply is awaited. */
  | 'submitted'
  | 'replied'
  /** May or may not have been sent: never re-sent without the user's confirmation. */
  | 'uncertain'
  | 'timed_out'
  | 'failed'
  /** Sign-in, CAPTCHA, missing permission or a changed conversation: the user must act. */
  | 'blocked';

export interface TurnBaseline {
  /** Last posted user bubble before a researcher Send, when readable. */
  lastUserFingerprint?: string;
  userCount: number;
  assistantCount: number;
  /** Full posted-prompt comparison for a read-only coordinator adoption. */
  adoptedUserFingerprint?: string;
}

export interface ChatTurn {
  id: string;
  projectId: string;
  roundId?: string;
  assignmentId?: string;
  session: LoopSessionKey;
  kind: TurnKind;
  /** The exact text typed into the conversation. */
  text: string;
  /** Unique text inside `text` that identifies the message in the conversation (idempotency key). */
  marker?: string;
  /** The conversation URL the turn was sent to. */
  url: string;
  /** Linked projects: the pool researcher (stable ID) whose conversation this is. */
  researcherId?: string;
  state: TurnState;
  attempts: number;
  baseline?: TurnBaseline;
  /** Completion detection: hash of the last reply text seen, and since when it is unchanged. */
  poll?: { hash: string; since: number; length: number };
  reply?: string;
  /**
   * M03: Google Docs/Drive anchors of the latest response, when the page
   * reports them (bounded; Drive hosts only). Pointers for the Drive check.
   */
  replyLinks?: { href: string; text: string }[];
  /**
   * Coordinator turns (#32): the page the reply was read from, as the adapter
   * needs it (address, and the last user message as ChatPage reports it: at
   * most 500 whitespace-collapsed characters). Absent on turns replied before
   * #32, whose replies are read by bounded extraction alone. `state` is the
   * ChatGPT adapter's classification of the page when the reply was judged
   * finished.
   */
  replyPage?: { url: string; lastUserText: string; state: AdapterState; evidence: string; manual?: string };
  /** Coordinator turns (exact mode): the reply's code blocks as the page reported them (exact text, what Copy copies). */
  replyBlocks?: ExactCodeBlock[];
  /** The model and mode labels the page showed when the reply was read (evidence only, cleaned and bounded; Milestone 03). */
  pageLabels?: PageLabels;
  error?: string;
  /** Why a `blocked` turn waits: sign-in/CAPTCHA/permission, a different conversation, or something else. */
  blockKind?: 'auth' | 'conversation' | 'other';
  /** Dispatch ledger (#39, see ./dispatch.ts): fingerprint of `text` fixed when the turn was recorded. */
  fingerprint?: string;
  /** `platform:key` of the conversation the turn was prepared for. */
  conversationKey?: string;
  /** How the send was confirmed, once it was. */
  ack?: { at: number; via: DispatchAckVia };
  /** Every typing attempt and reconciliation, oldest first (capped). */
  attemptLog?: DispatchAttempt[];
  /**
   * Provider confirmations answered under the owner's `auto_exact` policy
   * (Milestone 03, #33, see ./dispatch.ts), written before the answer button
   * is pressed. Any entry on any turn of an assignment blocks further
   * automatic answers for that assignment.
   */
  confirmations?: ConfirmationLedgerEntry[];
  createdAt: number;
  submittedAt?: number;
  repliedAt?: number;
  deadline?: number;
  updatedAt: number;
  /**
   * Compare-and-set revision (#174 D1): `putTurn` stores the turn only when
   * the stored revision equals this one, then increments it. A worker that
   * read the turn before another worker changed it cannot write it back.
   * Absent on turns stored before this field existed (read as 0).
   */
  version?: number;
}

/**
 * send_verified: the page showed the new message right after Send;
 * page_confirmed: after an unclear Send, a second look found it;
 * found_in_history: after a restart (or before typing) the marker or text was already in the conversation;
 * user_confirmed: a person checked the conversation.
 */
export type DispatchAckVia = 'send_verified' | 'page_confirmed' | 'found_in_history' | 'user_confirmed';

export interface DispatchAttempt {
  at: number;
  outcome:
    /** Typing failed or Send was refused before the click: nothing went out. */
    | 'not_sent'
    /** The owner stopped the loop before Send was pressed (#265): nothing went out. */
    | 'cancelled'
    | 'sent'
    /** Send was clicked but the page did not confirm it. */
    | 'unclear'
    /** The worker stopped between the write-ahead and the outcome. */
    | 'interrupted'
    | 'found_in_history'
    | 'not_found_after_restart'
    | 'refused_intent'
    | 'user_sent'
    | 'user_not_sent'
    | 'user_resend';
  note?: string;
}

/* ------------------------------------------------------------------ */
/* Rounds and assignments                                              */
/* ------------------------------------------------------------------ */

export type RoundState =
  /** "Next" sent or to be sent; waiting for the coordinator. */
  | 'requesting'
  /** The coordinator's reply could not be used; a correction was asked or the user must act. */
  | 'rejected'
  | 'dispatching'
  /** Linked projects: every document verified; waiting for the coordinator to update the register. */
  | 'reconciling'
  | 'completed'
  /** The coordinator declared the research complete. */
  | 'final'
  | 'stopped';

export interface LoopRound {
  id: string;
  projectId: string;
  /** Sequence of "Next" requests in this project (1, 2, …). */
  seq: number;
  /** The coordinator's research id and round number, once parsed. */
  researchId?: string;
  round?: number;
  state: RoundState;
  /** Coordinator turns of this round ("Next", then corrections), oldest first. */
  turnIds: string[];
  /** The coordinator reply that was accepted (untrusted text, kept for inspection). */
  coordinatorReply?: string;
  warnings: string[];
  error?: string;
  /** Linked projects (#35, #37, #38): the wave this round asked for. */
  wave?: LoopWave;
  startedAt: number;
  finishedAt?: number;
  /**
   * Stored history (#100): the roster an unlinked wave was frozen with before
   * the gates were unified. Still read (converted on the fly) so such a wave
   * is gated exactly once more under the unified gate; never written now.
   */
  roster?: WaveRoster;
  /**
   * Unlinked loops (#8): the wave frozen at dispatch in the researcher-pool
   * model, the loop running as an implicit pool of two (see ./legacyPool.ts).
   */
  poolWave?: LegacyPoolWave;
  /** Last master register reconciliation of this wave (#38), when a register is configured (unlinked loops). */
  reconciliation?: RegisterReconciliationRecord;
  /**
   * Unlinked loops (#35): this round's "Next" carried a nonce and asks for a
   * `bia.assignments/v2` envelope. Absent on rounds stored before #35, which
   * are read with the v1 protocol to the end (never re-asked or resent).
   */
  protocolV2?: { nonce: string };
  /** Exact mode (./exactLoop.ts): how this wave was read and dispatched. */
  exact?: LoopExactRound;
}

export interface LoopExactRound {
  /**
   * `latest`: the coordinator's latest finished reply was read (first wave);
   * `next`: "Next" was sent; `prefetch`: the reply to the "Next" typed
   * early during the previous wave (prefetch mode), held locally until that
   * wave was verified; nothing typed for this wave; `rollover`: the new
   * coordinator's reply to the master prompt, after a rollover.
   */
  source: 'latest' | 'next' | 'prefetch' | 'rollover' | 'import';
  /** Fingerprint of the reply the prompts came from: the same reply is never dispatched twice. */
  replyFingerprint?: string;
  format?: ExactSource | 'none';
  warnings?: string[];
  /** Every prompt of the reply was recorded (durable queue) at this time; nothing is typed before. */
  recordedAt?: number;
  /** Drive state of the research root (and submission folders) before the first prompt was typed. */
  baseline?: FolderBaseline;
  /** Every dispatchable prompt was submitted and its submitted message verified. */
  allSubmittedAt?: number;
  /** Last Master Register check, when one is configured. */
  register?: { at: number; ok: boolean; problems: string[] };
  /**
   * Prefetch mode, write-ahead of the early "Next" for the following wave:
   * recorded before it is handed to the typing step, so a restart never types
   * it twice for this wave. `turnId` is the coordinator message ("Next",
   * exactly). `usedByRoundId`: the wave that read its reply (it is never
   * typed again).
   */
  prefetchNext?: { turnId: string; at: number; usedByRoundId?: string };
  /** Prefetch mode: the reply to the early "Next", extracted and held locally. Dispatched only after this wave is verified. */
  prefetch?: ExactPrefetch;
  /** Prefetch mode: the reply to the early "Next" was finished but held no usable prompts (it is read again as the next wave, and paused on as usual). */
  prefetchUnusable?: { at: number; reason: string };
  /** Prefetch mode: a held (or requested) prefetch was discarded, and why (e.g. a coordinator rollover). */
  prefetchDiscarded?: { at: number; reason: string; fingerprint?: string };
}

export interface ExactPrefetch {
  /** The reply as the page reported it, and its code blocks (exact text). */
  reply: string;
  blocks?: ExactCodeBlock[];
  fingerprint: string;
  /** Prompts found in it when it was read (it is extracted again when promoted). */
  prompts: number;
  /** Coordinator conversation it was read from, and its message counts then. */
  url: string;
  counts: { userCount: number; assistantCount: number };
  at: number;
  /** The wave it became (it is used once). */
  usedByRoundId?: string;
  /** The early "Next" message it answers (prefetch mode). */
  turnId?: string;
}

/** An unlinked loop's wave in the pool model: roster snapshot of the derived registry, and the assignments it was dispatched with. */
export interface LegacyPoolWave {
  roster: RosterSnapshot;
  /** Every assignment the wave was dispatched with (all are required in a legacy loop). */
  assignmentIds: string[];
}

export interface LoopWave {
  /** Written into "Next"; the reply must echo it. */
  nonce: string;
  /** Roster frozen when "Next" was prepared. */
  roster: RosterSnapshot;
  waveId?: string;
  wave?: number;
  /** Drive folder state before any assignment of the wave was dispatched. */
  baseline?: FolderBaseline;
  /** The coordinator turn carrying the verified receipts. */
  receiptsTurnId?: string;
  /** Assignments recorded when the wave was accepted (#8); later additions or losses block the gate. Absent on older waves. */
  assignmentIds?: string[];
  gate?: { open: boolean; at: number; problems: string[] };
}

export type AssignmentStatus =
  | 'pending'
  | 'prompt_prepared'
  | 'prompt_submitted'
  | 'research_in_progress'
  | 'waiting_for_publication'
  | 'publication_reported'
  | 'publication_verified'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'auth_required'
  | 'manual_intervention';

export const ASSIGNMENT_STATUS_LABEL: Record<AssignmentStatus, string> = {
  pending: 'Pending',
  prompt_prepared: 'Prompt prepared',
  prompt_submitted: 'Prompt submitted',
  research_in_progress: 'Research in progress',
  waiting_for_publication: 'Waiting for Drive publication',
  publication_reported: 'Publication reported',
  publication_verified: 'Publication verified',
  completed: 'Completed',
  failed: 'Failed',
  timed_out: 'Timed out',
  auth_required: 'Authentication required',
  manual_intervention: 'Manual intervention required',
};

/** What an agent said it published (untrusted until checked in Drive). */
export interface PublicationReport {
  researchId?: string;
  agent?: string;
  title?: string;
  url?: string;
  fileId?: string;
  status?: string;
}

export interface VerifiedArtifact {
  fileId: string;
  name: string;
  mimeType: string;
  webViewLink: string;
  modifiedTime: string;
  /** How the file was confirmed: by the extension through the Drive API, or by the user. */
  method: 'drive_api' | 'user_attested';
  /** What the content check found. */
  content: 'checked' | 'metadata_only' | 'not_checked';
  contentChars?: number;
  verifiedAt: number;
  /** Parent folder ids Drive reported for the file when it was verified (#37). */
  parents?: string[];
  /** With content checks: non-reversible fingerprint of the normalised text (duplicate detection, #37). */
  contentFingerprint?: string;
  /** With content checks: whether the text names the assignment's research id. */
  markerFound?: boolean;
  /** With content checks: SHA-256 of the raw text, the re-check fingerprint of the unified receipt (#8). */
  contentSha256?: string;
  /** Drive's revision key at verification (`v:`/`h:`/`m:`, see orchestration/deliveryReceipt.ts revisionKey). */
  revisionKey?: string;
  /** Drive's version and head revision at verification, when Drive gave them. */
  version?: string;
  headRevisionId?: string;
}

export interface LoopAssignment {
  id: string;
  projectId: string;
  roundId: string;
  agent: LoopAgent;
  order: number;
  researchId: string;
  round: number;
  objective: string;
  /** The coordinator's prompt, as given. */
  prompt: string;
  deliverables: string[];
  driveFolderId: string;
  expectedFile: string;
  completionRequirements: string[];
  /** Stable per assignment: written into the submitted prompt so a duplicate can be detected. */
  idempotencyKey: string;
  status: AssignmentStatus;
  /** Turns sent to the agent for this assignment (research prompt, then follow-ups). */
  turnIds: string[];
  report?: PublicationReport;
  artifact?: VerifiedArtifact;
  /**
   * Stored history (#100): the receipt issued before the gates were unified.
   * Still read (converted on the fly, see ./legacyPool.ts); never written now.
   */
  receipt?: DeliveryReceipt;
  /** Unlinked loops (#8): the unified delivery receipt (pool model) of the verified artifact. */
  poolReceipt?: PoolReceipt;
  /** Linked projects: the v2 assignment, its conversation lease and its receipt. */
  v2?: LoopAssignmentV2;
  /**
   * Unlinked loops on protocol v2 (#35): the envelope assignment this
   * assignment carries and the researcher's v2 delivery report. Absent on
   * assignments dispatched under v1, whose v1 publication report is read.
   */
  envelope?: LoopEnvelopeAssignment;
  /** Exact mode (./exactLoop.ts): where the prompt came from, its researcher and what holds it. */
  exact?: LoopExactAssignment;
  /**
   * M03: why the delivery waits for the owner (reported blocker, duplicate,
   * incomplete package or misplaced file). Holds the assignment (and so
   * "Next") until a recheck passes or the researcher replies again. IDs in
   * it are local only; its messages carry names.
   */
  deliveryHold?: DeliveryHold;
  /** M03: the owner moved a misplaced file into the authorized folder and the recheck passed. */
  reconciled?: Reconciliation;
  /** Drive checks made so far and when the next one is due. */
  verification: { attempts: number; lastAt?: number; nextAt?: number; lastMessage?: string; startedAt?: number; readOutage?: ReadOutage };
  error?: string;
  createdAt: number;
  submittedAt?: number;
  researchDoneAt?: number;
  completedAt?: number;
  updatedAt: number;
}

export interface LoopExactAssignment {
  /** Position of the prompt in the coordinator reply (0-based). */
  index: number;
  source: ExactSource;
  /** The researcher reference as the coordinator wrote it (untrusted, bounded). */
  identifier?: string;
  /** The researcher the prompt goes to: a pool researcher ID, or the agent name of an unlinked loop. Absent while unmapped. */
  researcherId?: string;
  researcherLabel?: string;
  /**
   * Why this assignment waits for the owner. Only this assignment waits; the
   * others of the wave proceed. `mapping`: no unambiguous researcher (never
   * typed); `submitted_mismatch`: the conversation does not show the exact
   * prompt after Send; `attribution`: the Drive document cannot be told apart.
   */
  hold?: { kind: 'mapping' | 'submitted_mismatch' | 'attribution' | 'send_unconfirmed'; reason: string; at: number; candidates?: { id: string; name: string; link?: string }[] };
  /**
   * Write-ahead record of this prompt's dispatch (duplicate-submission
   * safety), persisted before the prompt is handed to the typing step. A
   * record that says the prompt may have been sent (`intent` left by a crash,
   * `unknown`, or `sent`) stops the prompt from being typed again unless the
   * page shows it was sent, or the owner confirms it was not.
   */
  send?: ExactSendRecord;
  /** The owner chose not to dispatch it (only before it was ever typed). */
  skipped?: { at: number };
  /** The submitted user message was checked against the prompt (or the owner confirmed it). */
  submitVerified?: { at: number; via: 'page' | 'owner' };
  /** How the Drive document was attributed. */
  attribution?: 'researcher_folder' | 'root_time_window' | 'owner_pick' | 'delivery_marker';
  /** Content fingerprint from the independent Drive read, rechecked before the coordinator advances. */
  deliveryFingerprint?: string;
  /** Private, durable write-ahead intent. Never retried after a restart. */
  recoveryIntent?: import('./recoveryPublisher').RecoveryIntent;
  /**
   * The verified document did not pass the check before "Next" (edited,
   * trashed, moved…). "Next" waits; the owner restores it, accepts the current
   * version (`changed`) or chooses a replacement, each checked in Drive again.
   */
  documentProblem?: { fileId: string; reason: string; at: number; changed?: true };
  /**
   * Never set in exact mode: the researcher gets no file name or folder, so
   * both are unknown. Kept explicit for provider-confirmation policies
   * (`auto_exact` must hold when they are undefined). `LoopAssignment.expectedFile`
   * and `driveFolderId` are empty strings for exact assignments.
   */
  expectedFile?: undefined;
  folderId?: undefined;
}

export interface ExactSendRecord {
  /** `intent`: written before typing, outcome not recorded yet; `unknown`: Send may or may not have gone out. */
  state: 'intent' | 'sent' | 'not_sent' | 'unknown';
  /** The chat turn the prompt was handed to. */
  turnId: string;
  /** Fingerprint of the exact prompt (./dispatch.ts promptFingerprint). */
  fingerprint: string;
  researcherId?: string;
  at: number;
  /** Write-ahead records made for this prompt so far. */
  count: number;
  /** The owner's decision on an unconfirmed send. */
  owner?: { at: number; sent: boolean };
}

export interface LoopEnvelopeAssignment {
  assignmentId: string;
  waveId: string;
  evidenceIds: string[];
  report?: DeliveryReportV2;
}

export interface LoopAssignmentV2 {
  assignmentId: string;
  agentId: string;
  waveId: string;
  /** From the roster snapshot, never from the coordinator. */
  required: boolean;
  evidenceIds: string[];
  conversationKey: string;
  /** Scheduler work item (`projectId/waveId/assignmentId`). */
  workItemId: string;
  /** The scheduler gave it a slot (it keeps the slot until finished, even if the lease is lost). */
  dispatched?: boolean;
  /** Held while the conversation is ours; the token is checked right before every send. */
  lease?: { fencingToken: number; expiresAt: number };
  report?: DeliveryReportV2;
  receipt?: PoolReceipt;
  /** M03: declared extra package parts (from the envelope's `required_deliverables` / `evidence_log`). */
  requiredDeliverables?: RequiredDeliverable[];
  /** M03: the package parts verified with the main document. */
  package?: { parts: PackagePart[]; checkedAt: number };
  /** Lease released and scheduler slot freed. */
  finished?: boolean;
}

/* ------------------------------------------------------------------ */
/* Timeline                                                            */
/* ------------------------------------------------------------------ */

export type LoopEventLevel = 'info' | 'success' | 'warning' | 'error';

export interface LoopEvent {
  id: string;
  projectId: string;
  at: number;
  level: LoopEventLevel;
  message: string;
  session?: LoopSessionKey;
  roundId?: string;
  assignmentId?: string;
}

export interface LoopProjectDetail {
  project: LoopProject;
  rounds: LoopRound[];
  assignments: LoopAssignment[];
  turns: ChatTurn[];
  events: LoopEvent[];
}

/** What the dashboard shows next to the stored detail. */
export interface LoopProjectView extends LoopProjectDetail {
  nextAction: string;
  /** Operations summary derived from the stored records (#40). */
  ops: OpsView;
  drive: { folderId?: string; folderUrl?: string; expected: number; verified: number; missing: string[]; /** Verified documents in every round so far. */ verifiedTotal: number };
  /** Exact mode: the researchers the coordinator can address (labels and stable IDs, never URLs), for the owner's assign control. */
  importPoolRevision?: number;
  importReplyProblem?: string;
  exactRoster?: { id: string; label: string; provider: LoopAgent; usable: boolean; required?: boolean }[];
}

/** Input for creating or editing a loop's configuration. */
export interface LoopConfigInput {
  autoOpenOnSave?: boolean;
  projectName: string;
  description?: string;
  coordinatorUrl: string;
  perplexity?: Partial<Pick<LoopAgentConfig, 'url' | 'role' | 'enabled'>>;
  gemini?: Partial<Pick<LoopAgentConfig, 'url' | 'role' | 'enabled'>>;
  /** Folder URL or id. */
  driveFolder?: string;
  verification?: Partial<DriveVerificationSettings>;
  researchTimeoutMinutes?: number;
  coordinatorTimeoutMinutes?: number;
  autoContinue?: boolean;
  /** Delivery gate policy (#8); validated by `buildConfig`. */
  deliveryGate?: DeliveryGateSettings;
  /** Coordinator protocol; absent keeps the current one (`structured` for a new loop created without it). */
  protocol?: LoopProtocolMode;
  dispatchMode?: ExactDispatchMode;
  /** Exact mode: the owner's master prompt for a rollover; `null` or an empty string removes it. */
  exactMasterPrompt?: string | null;
}

/** Owner commands from the operations panel (#40). */
export type LoopCommandAction = 'start' | 'pause' | 'resume' | 'stop' | 'one_wave' | 'continuous';

export interface LoopCommand {
  projectId: string;
  action: LoopCommandAction;
  /** For `continuous`: rounds to start automatically before waiting (1–100). */
  limit?: number;
  /** The status the owner saw. The command is refused if the project is no longer in it. */
  expectedStatus?: LoopStatus;
}

export interface LoopCommandAck {
  projectId: string;
  action: LoopCommandAction;
  at: number;
  before: LoopStatus;
  after: LoopStatus;
  project: LoopProject;
}

/* ------------------------------------------------------------------ */
/* Delivery receipts, frozen rosters and register reconciliation (#8)  */
/* ------------------------------------------------------------------ */

/** Master register (#38): a Google Sheet range the coordinator keeps, read-only for the extension. */
export interface RegisterSettings {
  spreadsheetId: string;
  /** A1 range including the header row, e.g. `Register!A1:H`. */
  range: string;
}

export interface DeliveryGateSettings {
  /** Agents that must receive (and deliver) at least one assignment in every wave. Absent: the agents the wave was dispatched to. */
  requiredAgents?: LoopAgent[];
  /** Only Drive API receipts count: user-attested documents block "Next". */
  requireIndependent?: boolean;
  /** Receipts must come from a content check (verification mode `content`). */
  requireContent?: boolean;
  /** With content checks: the document text must name the research id. */
  requireContentMarker?: boolean;
  /** Before "Next", a document changed since its receipt blocks (the receipt pins the revision). */
  pinRevision?: boolean;
  /** When set, "Next" also waits until every receipt is recorded in this register. */
  register?: RegisterSettings;
}

/** Stored history (#100): the wave's required roster as frozen before the gates were unified. */
export interface WaveRoster {
  version: 1;
  frozenAt: number;
  /** Agents that must deliver in this wave. */
  agents: LoopAgent[];
  /** Every assignment the wave was dispatched with (all are required). */
  assignmentIds: string[];
}

/**
 * Stored history (#100): the legacy receipt format, read and converted to the
 * unified `orchestration/deliveryReceipt.ts` receipt; no longer issued.
 *
 * Independently verified delivery of one assignment (#37): binds project,
 * wave, assignment and agent to the Drive file, folder and revision the
 * extension itself observed. Agent claims never become receipts.
 */
export interface DeliveryReceipt {
  version: 1;
  projectId: string;
  roundId: string;
  assignmentId: string;
  agent: LoopAgent;
  researchId: string;
  round: number;
  fileId: string;
  /** The authorised folder the assignment named. */
  folderId: string;
  /** Whether Drive listed the file in that folder: undefined when not observed (user attestation). */
  inFolder?: boolean;
  /** Drive's modifiedTime at verification: the baseline revision. */
  revision: string;
  /** The prompt's submission time: a revision before it is stale. */
  notBefore: number;
  method: VerifiedArtifact['method'];
  content: VerifiedArtifact['content'];
  contentChars?: number;
  contentFingerprint?: string;
  markerFound?: boolean;
  issuedAt: number;
}

export interface RegisterReconciliationRecord {
  at: number;
  ok: boolean;
  /** Data rows read (header excluded). */
  rows: number;
  /** Receipts checked against the register (this wave and every earlier wave). */
  checked: number;
  problems: string[];
}
