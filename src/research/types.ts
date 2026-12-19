/**
 * Milestone 6: multi-model research orchestration (API-first; see docs/RESEARCH.md).
 *
 * Phase 6.1 implements sessions. The project, run, assignment, response,
 * artifact and adapter types are the agreed interfaces for later phases.
 */

export const RESEARCH_PLATFORMS = ['chatgpt', 'gemini', 'perplexity', 'grok', 'deepseek', 'custom'] as const;
export type ResearchPlatform = (typeof RESEARCH_PLATFORMS)[number];

/** Tokenizer families with a local token estimator (#133, see tokens.ts). */
export type TokenFamily = 'openai' | 'gemini' | 'perplexity' | 'grok' | 'deepseek';

export type SessionRole = 'coordinator' | 'researcher';
/** `api`: official API. `manual`: the user relays prompts and answers through the conversation URL. */
export type SessionTransport = 'api' | 'manual';

export interface SessionApiConfig {
  /** OpenAI-compatible base URL, without a trailing slash. */
  baseUrl: string;
  model: string;
  /** Request timeout: how long one request may wait for its answer (5–600 s). See limits.ts. */
  timeoutMs: number;
  /**
   * Context budget (#6): the most characters one request may carry, the
   * replayed conversation included. Over it the request is not sent (an
   * explicit `ContextOverflow`, never a silent cut). Absent: no local limit.
   */
  contextBudgetChars?: number;
  /**
   * Context budget in estimated tokens (#133), for platforms with a token
   * estimator (see tokens.ts; not `custom`). Enforced alongside
   * `contextBudgetChars` when both are set. Absent: no token limit.
   */
  contextBudgetTokens?: number;
}

export interface SessionCheck {
  ok: boolean;
  at: number;
  latencyMs?: number;
  message?: string;
}

export interface ResearchSession {
  id: string;
  name: string;
  platform: ResearchPlatform;
  role: SessionRole;
  transport: SessionTransport;
  /** The configured conversation URL: opened for manual relay and for the user's reference. */
  conversationUrl?: string;
  api?: SessionApiConfig;
  enabled: boolean;
  notes?: string;
  /** Consent to send research prompts to `consentOrigin` (the API origin at the time). */
  consentAt?: number;
  consentOrigin?: string;
  lastCheck?: SessionCheck;
  createdAt: number;
  updatedAt: number;
}

/** What the UI sees: never the API key itself. */
export interface ResearchSessionView extends ResearchSession {
  hasApiKey: boolean;
  apiKeyHint?: string;
  /** True when consent covers the current API origin. */
  consented: boolean;
}

export interface ResearchSessionInput {
  name: string;
  platform: ResearchPlatform;
  role: SessionRole;
  transport: SessionTransport;
  conversationUrl?: string;
  api?: Partial<SessionApiConfig>;
  enabled?: boolean;
  notes?: string;
  /** undefined: keep; '': remove; other: replace. */
  apiKey?: string;
  /** true records consent for the current API origin; false withdraws it. */
  consent?: boolean;
}

/** For updates: omitted fields are kept; `conversationUrl: ''` and `notes: ''` remove them. */
export type ResearchSessionPatch = Partial<ResearchSessionInput>;

/* ------------------------------------------------------------------ */
/* Planned interfaces (phases 6.2–6.8)                                 */
/* ------------------------------------------------------------------ */

export type ResearchProjectStatus = 'draft' | 'running' | 'awaiting_user' | 'paused' | 'completed' | 'stopped' | 'failed';
export const ACTIVE_PROJECT_STATUSES: readonly ResearchProjectStatus[] = ['draft', 'running', 'awaiting_user', 'paused'];

export interface ResearchProjectInput {
  title: string;
  question: string;
  coordinatorId: string;
  researcherIds: string[];
  /** Researchers whose answer every research round needs before it is handed to the coordinator (#21). */
  requiredResearcherIds?: string[];
  maxRounds?: number;
  autoDispatch?: boolean;
  budget?: ResearchBudget;
  /** Round deadline in ms (#6): how long a research round may collect answers. Absent: none. */
  roundDeadlineMs?: number;
}

/** Caps on what a project may spend. Requests count API sends (manual relays are free). */
export interface ResearchBudget {
  maxRequests?: number;
  /** Prompt + completion tokens, as reported by the platforms. Unreported usage is not counted. */
  maxTokens?: number;
}

export interface SessionUsage {
  /** API requests sent (attempts), including uncertain ones. */
  requests: number;
  promptTokens: number;
  completionTokens: number;
  /** Answers without reported usage (manual relays, or platforms that do not report it). */
  unreported: number;
}

export interface ResearchUsage {
  total: SessionUsage;
  bySession: Record<string, SessionUsage>;
}

/** What the Research page shows: the stored detail plus computed usage. */
export interface ResearchProjectView extends ResearchProjectDetail {
  usage: ResearchUsage;
}

/** A project with everything recorded for it, for the Research page. */
export interface ResearchProjectDetail {
  project: ResearchProject;
  runs: ResearchRun[];
  assignments: ResearchAssignment[];
  responses: ResearchResponse[];
  artifacts: ResearchArtifact[];
}

export interface ResearchProject {
  id: string;
  title: string;
  question: string;
  coordinatorId: string;
  researcherIds: string[];
  /**
   * Researchers whose completed answer every research round needs before the
   * round is handed to the coordinator (#21). A subset of `researcherIds`.
   * Absent on projects created before the barrier existed: none required.
   */
  requiredResearcherIds?: string[];
  /** Session names when the project was created, so history stays readable if a session is renamed or deleted. */
  sessionNames: Record<string, string>;
  maxRounds: number;
  /** When false (default), each round's assignments are approved before dispatch. */
  autoDispatch: boolean;
  budget: ResearchBudget;
  /** Round deadline in ms (#6), counted from when a round's requests are approved for sending. Absent: none. */
  roundDeadlineMs?: number;
  /** Why the project is waiting, when it is not an assignment's own state (e.g. budget reached). */
  blockedReason?: string;
  status: ResearchProjectStatus;
  currentRunId?: string;
  /** Hidden from the default list (#7). Archiving never deletes anything recorded for the project. */
  archivedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export type ResearchRunStatus = 'coordinating' | 'awaiting_approval' | 'dispatching' | 'collecting' | 'handing_off' | 'completed' | 'failed' | 'stopped';

/**
 * One coordinator turn: the coordinator's reply (its delegation) and the
 * research assignments it produced. Run n+1 starts with the hand-off of run
 * n's answers. A `final` run comes after the last research round and must end
 * the project with a report.
 */
export interface ResearchRun {
  id: string;
  projectId: string;
  round: number;
  status: ResearchRunStatus;
  /** The coordinator assignment whose answer is this run's delegation (the latest, after corrections). */
  coordinatorAssignmentId?: string;
  /** Times the coordinator was asked to fix an unusable reply in this run. */
  corrections: number;
  final: boolean;
  /** The coordinator's raw reply, kept for inspection: untrusted. */
  coordinatorReply?: string;
  delegation?: Delegation;
  /** Evidence that the required researcher barrier held when the round was handed off (#21). */
  barrier?: RoundBarrierRecord;
  error?: string;
  startedAt: number;
  /** When the round's research requests were approved for sending: the round deadline counts from here (#6). */
  collectingAt?: number;
  /** Set when the round deadline passed before every answer was in (#6). */
  deadlinePassedAt?: number;
  /** Time the project spent paused while this round was collecting: not counted toward the round deadline (#6). */
  pausedMs?: number;
  /** Set while the project is paused during this round's collection (#6). */
  pausedAt?: number;
  finishedAt?: number;
}

export interface RoundBarrierRecord {
  required: string[];
  /** Required session id → the assignment whose answer satisfied it. */
  answeredBy: Record<string, string>;
  satisfiedAt: number;
}

/** The only structure accepted from the coordinator. Everything else in its reply is ignored. */
export interface Delegation {
  assignments: { sessionId: string; prompt: string }[];
  done: boolean;
  report?: string;
  /** Why parts of the reply were not used (unknown session, over-long prompt…). Shown to the user. */
  warnings: string[];
}

export type AssignmentState = 'pending' | 'sending' | 'completed' | 'incomplete' | 'needs_user' | 'uncertain' | 'failed' | 'skipped';

export interface ResearchAssignment {
  id: string;
  projectId: string;
  runId: string;
  /** `coordinate`: a message to the coordinator. Default `research`. */
  kind?: 'research' | 'coordinate';
  /** Position in the coordinator's delegation (research assignments). */
  order?: number;
  sessionId: string;
  prompt: string;
  /** Stable per assignment: a re-send after an uncertain result reuses it so the attempt is traceable. */
  idempotencyKey: string;
  state: AssignmentState;
  attempts: number;
  responseId?: string;
  error?: string;
  /** Why the outcome is unknown, when `state` is `uncertain` (#6): reconciled by the user, never by a blind re-send. */
  uncertainCause?: UncertainCause;
  /** Explicit context overflow (#6): the request was too long and was not answered. Nothing was shortened. */
  overflow?: ContextOverflow;
  /** The provider's full reply when it could not be used as an answer (#6), kept locally for inspection. */
  providerReply?: ProviderReply;
  updatedAt: number;
}

/** Why an attempt's outcome is unknown. */
export type UncertainCause = 'timeout' | 'cancelled' | 'round_deadline' | 'connection' | 'gateway' | 'unreadable' | 'restart' | 'unexpected';

/**
 * A request that was too long for its session's context. `budget`: refused
 * locally before sending (nothing left this machine). `provider`: the API
 * refused it as too long (it was not answered).
 */
export interface ContextOverflow {
  source: 'budget' | 'provider';
  /** Characters the request carried, every replayed message included. */
  measuredChars: number;
  /** The session's context budget (source `budget`). */
  budgetChars?: number;
  /** Estimated tokens of the request (#133), when the session has a token budget. */
  measuredTokens?: number;
  /** The session's token budget (#133), when one is set. */
  budgetTokens?: number;
  /** The estimator used for `measuredTokens` (tokens.ts), or `none` when the platform has none. */
  tokenEstimator?: TokenFamily | 'none';
  messages: number;
  at: number;
}

/** A provider reply that was not a usable answer, kept in full (secrets scrubbed) and never sent anywhere. */
export interface ProviderReply {
  httpStatus: number;
  body: string;
  at: number;
}

/** Where an answer was obtained, so later relays know which chat holds which context (#23). */
export interface ResponseVia {
  transport: SessionTransport;
  /** Manual relay: the conversation URL configured when the answer was pasted. */
  conversationUrl?: string;
}

export interface ResearchResponse {
  id: string;
  projectId: string;
  assignmentId: string;
  sessionId: string;
  /** Full text, never truncated. */
  text: string;
  finishReason: 'stop' | 'length' | 'content_filter' | 'manual' | 'other';
  citations?: string[];
  usage?: { promptTokens?: number; completionTokens?: number };
  receivedAt: number;
  /** Missing on answers stored before #23. */
  via?: ResponseVia;
  /** Checked, canonical sources from this answer (#7). Absent until the project's sources are first read. */
  sources?: SourceEvidence[];
  /** Links in this answer refused by the source URL policy, by reason. The links themselves are not kept. */
  rejectedSources?: Partial<Record<SourceRejection, number>>;
}

/** Why a link was not accepted as a source (#7). */
export type SourceRejection = 'invalid' | 'scheme' | 'credentials' | 'private_host' | 'too_long';
/** The verdict on a source: the user's, or an approved automatic check of the page (#7). */
export type SourceVerificationState = 'unverified' | 'verified' | 'disputed';

export interface SourceVerification {
  state: SourceVerificationState;
  at?: number;
  /** The source's aggregate fingerprint the verdict was made against. */
  fingerprint?: string;
  note?: string;
  /** Who gave the verdict. Absent = the user (verdicts stored before automatic checks). Automatic checks never replace a user verdict. */
  by?: 'user' | 'auto';
  /** Automatic checks: when the page was read. */
  fetchedAt?: number;
  /** Automatic checks: normalised page text that matched the quote (from an untrusted page; display only). */
  evidence?: string;
}

/** A source as recorded on the answer that cited it (#7). */
export interface SourceEvidence {
  /** Stable per project and canonical URL. */
  evidenceId: string;
  canonicalUrl: string;
  /** When the answer carrying it was received. */
  retrievedAt: number;
  /** Returned by the platform as a citation, not only mentioned in the text. */
  fromPlatform: boolean;
  /** SHA-256 of canonical URL, answer ID and the answer text's SHA-256. */
  fingerprint: string;
  verification: SourceVerification;
}

export interface ResearchArtifact {
  id: string;
  projectId: string;
  kind: 'report';
  title: string;
  markdown: string;
  /** The run (round) whose coordinator turn wrote the report (#22). Absent on reports saved before #22. */
  runId?: string;
  round?: number;
  /** The coordinator assignment whose answer carried the report. */
  assignmentId?: string;
  /** Every attempt to publish this report, oldest first (6.8). */
  publications?: ReportPublication[];
  createdAt: number;
}

/** `incomplete`: a split publication (#7) with some parts in Drive and others not; nothing is delivered until Retry finishes it. */
export type PublicationState = 'sending' | 'published' | 'uncertain' | 'failed' | 'incomplete';
export type PublicationFormat = 'markdown' | 'doc';
/** `app`: a folder the extension creates in My Drive. */
export type PublicationFolder = 'root' | 'app';

/** One upload of a report to Google Drive. `uncertain`: the file may exist; check before publishing again. */
export interface ReportPublication {
  target: 'drive';
  /** Stored on the Drive file as an app property, so an unclear upload can be looked up. */
  key: string;
  state: PublicationState;
  account: string;
  fileName: string;
  folder: PublicationFolder;
  format: PublicationFormat;
  bytes: number;
  fileId?: string;
  url?: string;
  /** The file was read back from Drive and matched this report's key and identity. */
  verified?: boolean;
  /** The identity stamped on the Drive file as app properties (#22). Absent for reports without one. */
  identity?: ArtifactIdentity;
  /** The last comparison of what Drive returned with `key` and `identity`. */
  verification?: DriveVerification;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  /** Set when the report was too large for one file and went out as linked parts plus an index (#7). */
  split?: ReportSplit;
}

/** One file of a split publication (#7). Part 0 is the index. */
export interface ReportPartFile {
  part: number;
  /** This file's upload key (app property `biaPublishKey`). */
  key: string;
  /** Reserved from Google Drive before any upload, so a retry reuses it and never makes a second copy. */
  fileId: string;
  fileName: string;
  /** Where the file will be (from the reserved id); the parts link to each other with it. */
  url: string;
  /** UTF-8 bytes of the exact text uploaded (navigation included). */
  bytes: number;
  /** SHA-256 of the exact text uploaded: a retry must upload the same text. */
  sha256: string;
  /** `verified`: read back and passed the part gate. `created`: Drive said created; not yet checked. */
  state: 'pending' | 'sending' | 'created' | 'verified' | 'uncertain' | 'failed';
  verification?: DriveVerification;
  error?: string;
}

/** The ledger of a split publication: every part and the index, recorded before the first upload. */
export interface ReportSplit {
  /** Shared by every file of this publication (app property `biaSeries`). */
  seriesKey: string;
  /** Number of content parts (the index not counted). */
  of: number;
  limit: { maxBytes: number; maxChars: number; margin: number };
  /** SHA-256 of the report Markdown the parts were cut from. */
  reportSha256: string;
  parts: ReportPartFile[];
  index: ReportPartFile;
  /** Upload attempts: the first publish, then each Retry. */
  attempts: number;
  /** Problems the last reconciliation with Google Drive found (empty when it passed). */
  problems?: string[];
}

/** Who a Drive artifact belongs to: project, report, round and the coordinator assignment that wrote it. */
export interface ArtifactIdentity {
  projectId: string;
  artifactId: string;
  runId: string;
  round: number;
  assignmentId: string;
}

export type DriveVerificationStatus = 'verified' | 'missing' | 'duplicate' | 'unlabelled' | 'wrong_project' | 'wrong_artifact' | 'stale_round' | 'wrong_assignment';

export interface DriveVerification {
  status: DriveVerificationStatus;
  /** The Drive files the verdict is about. */
  fileIds: string[];
  detail: string;
  at: number;
}

/** What the confirmation shows before anything is uploaded. */
export interface PublishPreview {
  prepareId: string;
  artifactId: string;
  account: { email: string; name: string };
  fileNames: Record<PublicationFormat, string>;
  folders: Record<PublicationFolder, string>;
  canConvertMarkdown: boolean;
  bytes: number;
  /** Earlier successful uploads of this report: publishing again makes another copy. */
  publishedBefore: number;
  expiresAt: number;
  /** Present when the report is too large for one file: it will be published as these parts plus an index (#7). */
  split?: { parts: number; partBytes: number[]; fileNames: Record<PublicationFormat, string[]>; indexNames: Record<PublicationFormat, string> };
}

export type DispatchOutcome =
  | { status: 'completed'; text: string; finishReason: 'stop'; citations?: string[]; usage?: ResearchResponse['usage'] }
  /** Cut off (length, filter, broken stream): stored but never treated as complete. */
  | { status: 'incomplete'; text: string; finishReason: 'length' | 'content_filter' | 'other' }
  /** Manual transport, sign-in, quota or a platform asking for a human. */
  | { status: 'needs_user'; reason: string; openUrl?: string }
  /** Sent but the result is unknown (e.g. timeout after sending): never re-sent automatically. */
  | { status: 'uncertain'; message: string; cause?: UncertainCause; reply?: ProviderReply }
  /** The provider refused the request as too long for its context (#6): not answered, nothing shortened. */
  | { status: 'context_overflow'; message: string; measuredChars: number; messages: number; reply?: ProviderReply }
  | { status: 'failed'; message: string; retryable: boolean; reply?: ProviderReply };

export interface DispatchRequest {
  assignmentId: string;
  idempotencyKey: string;
  /** Full message history for this session in the project (API conversations are stateless). */
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  signal?: AbortSignal;
}

/** One per transport. Platform specifics (endpoints, quirks) stay inside the adapter. */
export interface ResearchPlatformAdapter {
  readonly transport: SessionTransport;
  check(session: ResearchSession): Promise<SessionCheck>;
  dispatch(session: ResearchSession, req: DispatchRequest): Promise<DispatchOutcome>;
}
