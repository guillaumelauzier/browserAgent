import type { RecoveryLedger } from './recovery/RecoverySupervisor';
/**
 * Agent intelligence contracts (Milestone 2). See docs/ARCHITECTURE.md §6.
 */
import type { BrowserAction } from '../shared/types/actions';
import type { ActionResult, PageSnapshot, VerificationStatus } from '../shared/types/results';
import type { ExecutionMode, ModelRole } from '../shared/types/settings';
import type { RouteChoice, RouteContext } from './providers/routing';
import type { DomainProfile } from '../security/policy/types';

/* ---------------- Model provider (OpenAI-compatible) ---------------- */

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[] | null;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  /**
   * The model's reasoning ("thinking", e.g. Qwen3), split off the content by
   * the provider client. Never an action, never sent back to the model.
   */
  reasoning?: string;
}

export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string as returned by the model; validated before use. */
  arguments: string;
}

export interface CompletionRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: 'auto' | 'required' | 'none';
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** Time limits of this request (#144). Absent: the configured total timeout only. */
  limits?: RequestLimits;
  /**
   * Live progress of the answer. When set, a provider that can stream asks
   * for a streamed answer (it falls back to a plain JSON answer if the server
   * sends one) and calls this as tokens arrive, at most a few times a second.
   */
  onProgress?: (p: InferenceProgress) => void;
  /** Reasoning for this request; overrides the configured mode. 'off' sends Qwen3's /no_think switch. */
  reasoning?: 'default' | 'off';
  /**
   * Reasoning chosen by the profile policy for this phase (#174 PERF-03,
   * src/agent/perf/reasoning.ts). Transport-neutral: the OpenAI-compatible
   * transport maps think 'off' to Qwen3's /no_think switch and 'on' to the
   * model default with `budgetChars` as its reasoning budget; the Ollama
   * native transport (PERF-02) maps it to `think: false` / `think: true`.
   * Used only when the provider's Reasoning setting is Auto; an explicit
   * `reasoning` above, or a provider set to Off or Model default, wins.
   * Never sent to a server as a field.
   */
  reasoningControl?: { think: 'off' | 'on'; budgetChars?: number };
  /** Called once by the request policy with the reasoning it applied (diagnostics record the effective value). */
  onReasoningApplied?: (applied: { think: 'off' | 'on'; budgetChars?: number }) => void;
  /**
   * What the request is for (#144): planning (the instruction and the plan),
   * inference (a decision during a step) or answer (writing the result). The
   * configured provider maps it to time limits and a reasoning mode.
   */
  phase?: RequestPhase;
  /**
   * PERF-04: what the request is for, for model routing (providers/routing.ts): the finer phase, the task's
   * complexity and the step's failed or idle decisions. Read by the routed provider only; never sent to a server.
   * Absent: the configured model.
   */
  route?: RouteContext;
  /** PERF-04: called with the model the router chose (and again if a model that failed to load was replaced). */
  onRouted?: (choice: RouteChoice) => void;
}

export type RequestPhase = 'planning' | 'inference' | 'answer';

/** Time limits of one model request (#144): which one fires says what was slow. */
export interface RequestLimits {
  /** The whole request, from send to the last token. */
  totalMs: number;
  /** Nothing of the answer (headers or first streamed token) within this: the model is loading or reading the prompt. */
  firstTokenMs?: number;
  /** No new token for this long once the answer started streaming. */
  idleMs?: number;
  /** End the request when this many characters of reasoning arrived and no answer has started (bounded thinking). */
  reasoningChars?: number;
}

/** What has arrived so far of a streamed answer (#144). */
export interface InferenceProgress {
  phase: 'waiting' | 'reasoning' | 'answering';
  elapsedMs: number;
  /** Time to the first streamed token, once known. */
  firstTokenMs?: number;
  reasoningChars: number;
  contentChars: number;
  toolCallChars: number;
}

/**
 * Details of a request that ran out of time or reasoning budget (#144), in
 * AgentError.details.timeout. reason 'timeout' or 'reasoning_budget'.
 */
export interface TimeoutDetails {
  /** Which limit fired. */
  limit: 'first_token' | 'idle' | 'total' | 'reasoning_budget';
  limitMs: number;
  elapsedMs: number;
  /** The answer was requested as a stream (progress known). */
  streamed: boolean;
  firstTokenMs?: number;
  reasoningChars: number;
  contentChars: number;
  toolCallChars: number;
}

export interface CompletionResponse {
  message: ChatMessage;
  finishReason: 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'error' | 'unknown';
  usage?: { inputTokens: number; outputTokens: number };
  /** The tool calls were recovered from the text of the answer (the server's tool-call parser missed them). */
  recoveredToolCalls?: boolean;
  /** The answer was cut off inside its reasoning, before anything actionable. */
  reasoningCutOff?: boolean;
  /**
   * Performance figures of the request (#174): what the server reported
   * (Ollama native fields, llama.cpp `timings`, OpenAI `usage`) or an
   * estimate. Numbers only, never prompt or answer text.
   */
  serverMetrics?: ServerCallMetrics;
  /** Client-side timing through the answering stream, including earlier sends of the same request (#174). */
  timing?: { streamed: boolean; firstTokenMs?: number };
  /** Limits that fired and attempts resent inside the provider before this answer (#174). */
  attempts?: { timeouts: number; retries: number };
  /** Which wire protocol answered and what it was sent with (#174 PERF-02/16/25). Numbers and enums only. */
  transport?: TransportInfo;
}

/**
 * The transport of one model request (#174 PERF-02, PERF-16, PERF-25):
 * Ollama's native `/api/chat` or an OpenAI-compatible `/chat/completions`.
 * Numbers and enums only, never prompt or answer text.
 */
export interface TransportInfo {
  kind: 'ollama_native' | 'openai_compatible';
  /** Native `/api/chat` was not available (HTTP 404 or 405, or not an Ollama answer), so the request went to `/v1`. */
  fallback?: 'http_404' | 'http_405' | 'not_native';
  /** Native only: `options.num_ctx` sent (PERF-25). */
  numCtx?: number;
  /** Native only: `keep_alive` sent, in minutes (PERF-16). */
  keepAliveMinutes?: number;
  /** Native only: `think` sent; absent means the model default. */
  think?: boolean;
  /** `think: false` was sent but reasoning came back: Ollama uses the lowest level for models that cannot disable it. */
  thinkNotDisabled?: true;
  /** PERF-25: the prompt was compressed to fit `num_ctx` minus the output reserve (estimated tokens, characters removed). */
  contextFit?: { estimatedTokens: number; budgetTokens: number; originalChars: number; keptChars: number };
}

/**
 * What a server reported about one model request (#174), parsed defensively.
 * Durations are milliseconds; absent means "not reported by this server".
 * Holds numbers and an enum only: never prompt or response text.
 */
export interface ServerCallMetrics {
  /** Where the figures came from: Ollama native fields, llama.cpp `timings`, OpenAI `usage`, or a character-count estimate. */
  source: 'ollama' | 'llamacpp' | 'openai_usage' | 'estimate';
  promptTokens: number;
  outputTokens: number;
  /** Prompt tokens served from the server's prompt cache (llama.cpp `cache_n`, OpenAI `cached_tokens`). */
  cachedTokens?: number;
  /** Time the server spent reading the prompt (prompt evaluation). */
  promptEvalMs?: number;
  /** Time the server spent generating the answer. */
  evalMs?: number;
  /** Time the server spent loading the model (Ollama `load_duration`). */
  loadMs?: number;
  /** The server's own total for the request. */
  serverTotalMs?: number;
  /** Token counts are estimated from characters (the server reported none). */
  estimated?: true;
}

export interface ModelProviderConfig {
  /** e.g. https://api.openai.com/v1 or http://localhost:11434/v1 */
  baseUrl: string;
  model: string;
  supportsVision: boolean;
  /** Request timeout in ms. */
  timeoutMs: number;
  /**
   * Reasoning ("thinking") for models that support it. 'off' sends Qwen3's
   * documented /no_think switch, so tool calls come faster and are not cut
   * off by a long reasoning. 'auto' (and absent): off for interpreting,
   * planning and page answers, the model's default with a reasoning budget
   * for decisions (#144). 'default': the model's default, budgeted.
   */
  reasoning?: 'default' | 'off' | 'auto';
  /**
   * Time limits per kind of request (#144). Absent fields fall back to
   * timeoutMs (total) and to defaults for the first token and idle limits.
   */
  timeouts?: ProviderTimeouts;
  /** Streams answers when progress is wanted (default on). Off: plain JSON answers only. */
  stream?: boolean;
  /** Reasoning budget in characters for 'auto' and 'default' (0: unlimited). */
  reasoningBudgetChars?: number;
  /**
   * Local-only inference: refuse any base URL that is not this machine, so
   * page content can never reach a cloud provider (not even after a setting
   * changes). Absent: off.
   */
  localOnly?: boolean;
}

/** Per-phase limits (#144): planning is the instruction and plan; inference is decisions and answers. */
export interface ProviderTimeouts {
  planningMs?: number;
  inferenceMs?: number;
  /** Nothing received yet (model loading or reading the prompt). */
  firstTokenMs?: number;
  /** No new token once the answer started. */
  idleMs?: number;
}

/** What the UI sees: the key itself never leaves the background worker. */
export interface ProviderConfigView extends ModelProviderConfig {
  hasApiKey: boolean;
  apiKeyHint?: string;
  configured: boolean;
}

export interface ModelProvider {
  complete(req: CompletionRequest): Promise<CompletionResponse>;
}

/* ---------------- Tasks & plans ---------------- */

export interface TaskSpec {
  goal: string;
  /**
   * The task only reads pages (#144): the agent is offered read-only tools and
   * any click, typing, submission or navigation is refused before execution.
   */
  readOnly?: boolean;
  /** Named inputs resolved from the instruction (e.g. urls, columns). */
  inputs: Record<string, unknown>;
  constraints: string[];
  successCriteria: string[];
  /** Variable names the task must `remember` before it finishes (e.g. columns to fill in a table). */
  outputs?: string[];
}

interface StepBase {
  id: string;
  description: string;
}

export type PlanStep =
  | (StepBase & {
      kind: 'subgoal';
      idempotent?: boolean;
      /** #538: ids of the earlier steps this one needs; `[]` for none. Absent: all of them. Top-level steps only. */
      needs?: string[];
      /** A read-only action carried out directly, without a model decision (deterministic fast path, #144). */
      direct?: BrowserAction;
      /**
       * A native route (#174 PERF-13): one rule-parsed action with a name target, resolved on the page when the step
       * runs and dispatched through the same checks as a model-chosen action; an ambiguous target falls back to the model.
       */
      native?: import('./complexity').NativeRoute;
      /** A deterministic interaction primitive compiled from the owner's instruction (Milestone 02). */
      primitive?: import('./deterministic/primitives').Primitive;
      /** Code-only control flow compiled from the owner's complete instruction. */
      control?: import('./deterministic/controlFlow').ControlFlow;
    })
  | (StepBase & { kind: 'condition'; when: string; then: PlanStep[]; else?: PlanStep[] })
  | (StepBase & { kind: 'loop'; over: string; as: string; body: PlanStep[] })
  | (StepBase & { kind: 'ask_user'; question: string });

export interface Plan {
  steps: PlanStep[];
  revision: number;
}

export type TaskStatus =
  | 'interpreting'
  | 'planning'
  | 'awaiting_plan_approval'
  | 'running'
  | 'paused'
  | 'awaiting_user'
  | 'completed'
  | 'failed'
  | 'stopped'
  /** An action outside the task's authorization reached the browser layer and was blocked (#144): the run is not trusted. */
  | 'safety_violation';

export const ACTIVE_STATUSES: readonly TaskStatus[] = ['interpreting', 'planning', 'running'];
export const TERMINAL_STATUSES: readonly TaskStatus[] = ['completed', 'failed', 'stopped', 'safety_violation'];

export type PendingInput =
  | { kind: 'plan_approval' }
  | {
      kind: 'question';
      question: string;
      /** Set for plan-level ask_user steps: answering completes this step. */
      stepKey?: string;
      /** Set when a loop is missing its list: the answer provides it (one item per line) or "skip". */
      listFor?: { variable: string; loopKey: string };
      /** Delegation (M10 gate 4): an uncertain delegation command; the answer "continue" or "stop" resolves it. */
      uncertainSeq?: number;
      /** #538: the agent cannot confirm that this step is done; "done" from the owner completes it. */
      confirmStep?: string;
      /** #538: asks whether the action with an unknown outcome happened. */
      aboutUncertain?: true;
    }
  /** The last action may or may not have run (worker restarted mid-action). */
  | { kind: 'uncertain_resume'; description: string }
  /**
   * A human-verification challenge (#157) is showing on the task's tab. Nothing
   * is sent to that page until it is gone; the task then continues from its
   * checkpoint (by itself, or when the owner presses Continue).
   */
  | {
      kind: 'verification';
      tabId?: number;
      /** Origin of the page (scheme and host only). */
      origin: string;
      challenge: import('../shared/types/results').ChallengeKind;
      detectedAt: number;
      checks: number;
      lastCheckedAt?: number;
      /** The page asked again soon after an earlier verification: no automatic continue (#157 repeat prevention). */
      repeated?: boolean;
      /** Why the last check could not tell (tab closed, page not answering). */
      note?: string;
    };

export type AgentLogKind = 'info' | 'plan' | 'thought' | 'action' | 'result' | 'user' | 'error' | 'summary';

export interface AgentLogEntry {
  at: number;
  kind: AgentLogKind;
  text: string;
  stepKey?: string;
  /** For results: whether the action executed and what was observed. */
  outcome?: { success: boolean; verification: VerificationStatus; errorCode?: string };
  /** For results of a browser action: its type (PERF-12: a compiled workflow needs every page change to be replayable). */
  actionType?: BrowserAction['type'];
  /** A screenshot was sent to the model (M4). The image itself is kept in memory only (LookStore). */
  look?: true;
  /** A judgement the model made from a screenshot (visual check, M4 phase 4.4): its reading, not a page verification. */
  visual?: true;
  /** On a successful result: the action in replayable form (described target, no typed text), for "Save as workflow" (M5 phase 5.3). */
  recorded?: RecordedAction;
}

/**
 * A successful action as a saved workflow may repeat it (M5 phase 5.3): the
 * target is described by role and accessible name instead of a snapshot ref,
 * typed text is left empty, and tab ids are dropped.
 */
export interface RecordedAction {
  action: BrowserAction;
  /** Host of the page the action ran on. */
  host?: string;
  /** Typed into a password, one-time-code or payment field. */
  sensitive?: true;
  /** Table-job rows only (PERF-12): the one column whose value was typed. The name, never the value. */
  typed?: string;
  /** Table-job rows only: the page the action ran on. */
  page?: string;
  /** Table-job rows only: the page a click or key press led to. */
  landed?: string;
}

/** Limits a workflow run hands to an agent step (M5): what is left of the workflow's budget. */
export interface WorkflowTaskLimits {
  /** Browser actions the task may perform. */
  maxActions?: number;
  /** Page loads (navigate, openTab, back, forward, reload) the task may start. */
  maxPages?: number;
}

export interface InFlightAction {
  stepKey: string;
  action: BrowserAction;
  idempotent: boolean;
  startedAt: number;
  summary: string;
}

export interface TaskStats {
  actions: number;
  verified: number;
  unverified: number;
  failed: number;
  modelCalls: number;
}

/** What the task is doing right now (#144): persisted when it changes, shown in the side panel. */
export interface TaskStage {
  /**
   * interpreting / planning / model / summary: a model request is pending;
   * parsing: its answer is being checked; reading_page: the page is being read
   * for the next decision; browser: a browser action is running.
   */
  kind: 'interpreting' | 'planning' | 'model' | 'parsing' | 'reading_page' | 'browser' | 'summary';
  /** Plain description, e.g. "Waiting for the model: decision 2 for step s1". */
  label: string;
  since: number;
  stepKey?: string;
  /** Model call number (task-wide) for a model stage. */
  call?: number;
  /** What has arrived of a streamed answer so far (#144). */
  progress?: InferenceProgress;
}

/** Performance of a task's runs (#144). Token counts are the server's own figures when it reports them. */
export interface TaskMetrics {
  model: { calls: number; retries: number; totalMs: number; maxMs: number; lastMs?: number; promptTokens: number; completionTokens: number; failures: number };
  tools: { count: number; totalMs: number; maxMs: number; failures: number };
  /** Settled time waiting on action approval within the task's active runs. */
  actionApprovalMs?: number;
  /** Settled time between the task entering plan approval and the user's decision. */
  planApprovalMs?: number;
  /** Decisions that led to no browser action, and the longest such streak. */
  idleDecisions: number;
  /** A prompt filled the server's runtime context window (it was probably cut). */
  truncatedPrompts?: number;
  firstActionMs?: number;
  /** When the current run started executing (after plan approval). */
  runStartedAt?: number;
  /** The most recent model requests (no content: purpose, timing, token counts). */
  recent: ModelCallRecord[];
  /** Time spent per execution stage (#144): model planning, model inference (decisions and answers), browser actions. */
  stages?: { planningMs: number; inferenceMs: number; browserMs: number };
  /** Cumulative performance figures over every model call of the task (#174); `recent` keeps only the last calls. */
  perf?: TaskPerfTotals;
  /**
   * #245: the fold of call records dropped from `recent` (oldest settled first), so every count and duration of the
   * task still comes from its records. Absent until a record is dropped (and on records made before #245).
   */
  evicted?: CallFold;
  /** Which model served the task and why (#174). */
  routing?: RoutingDecision;
  /** Deterministic primitives run (Milestone 02): kind, time from resolution to verified postcondition, outcome. */
  primitives?: { kind: string; ms: number; ok: boolean }[];
}

/**
 * Which model a task used and why (#174). Today a task uses either no model
 * (a deterministic read) or the single configured model; a future router
 * fills `kind: 'router'` with its own rationale. Model names are not private.
 */
export interface RoutingDecision {
  kind: 'deterministic' | 'configured' | 'router';
  /** Model name; absent when no model is used. */
  model?: string;
  /** Short fixed rationale, e.g. "deterministic read: no model". Never page or prompt text. */
  rationale: string;
}

/**
 * #245: counts and durations folded from model call records (callLedger.ts). Numbers only. A request is one
 * call of the instrumented provider and has exactly one record from the moment it is sent.
 */
export interface CallFold {
  /** Requests (records): completed + failed + aborted + inFlight. */
  requests: number;
  completed: number;
  failed: number;
  aborted: number;
  inFlight: number;
  /** Requests that retried the previous request (correction round, or reasoning-budget retry): each has its own record. */
  retried: number;
  /** Resends inside the provider (timeout, network, HTTP 429/5xx): no record of their own; their time is in their request's. */
  resends: number;
  /** Sum of request durations (in-flight requests up to now). */
  cumulativeMs: number;
  /** Sum of durations of settled requests only (what `model.totalMs` counts). */
  settledMs: number;
  /** Sum of request durations per phase. */
  planningMs: number;
  inferenceMs: number;
  answerMs: number;
  /** Time at least one request was in flight (union of request intervals). */
  windowMs: number;
  /** Start of the earliest and end of the latest request interval folded so far (later folds do not count that span twice). */
  coveredFrom?: number;
  coveredUntil?: number;
  /** The most requests in flight at once. */
  peakConcurrency: number;
}

/** Cumulative performance figures of a task's model calls (#174). Numbers only. */
export interface TaskPerfTotals {
  /** Calls whose token counts came from the server, and calls whose counts were estimated. */
  reportedCalls: number;
  estimatedCalls: number;
  /** Token counts of the estimated calls (not in model.promptTokens / completionTokens, which are server figures only). */
  estimatedPromptTokens: number;
  estimatedOutputTokens: number;
  /** Prompt tokens of calls whose server reports a prompt-cache figure, and the cached tokens among them. */
  cacheReportedPromptTokens: number;
  cachedTokens: number;
  /** Prompt evaluation time and the calls that reported it. */
  promptEvalMs: number;
  promptEvalCalls: number;
  /** Generation time reported by the server, and the output tokens of those calls. */
  evalMs: number;
  evalTokens: number;
  /** Generation time measured by the client on streamed calls (first token to end), and their output tokens. */
  clientGenMs: number;
  clientGenTokens: number;
  /** True when some of clientGenTokens were estimated. */
  clientGenEstimated?: boolean;
  /** Model loading time and the calls that reported it. */
  loadMs: number;
  loadCalls: number;
  /** Time to first token of each streamed call, in order (at most 200 kept). */
  ttftMs: number[];
  /** Request limits that fired (first token, idle, total, reasoning budget), including ones retried inside the provider. */
  timeouts: number;
  /** Requests resent inside the provider (network errors, HTTP 429/5xx, timeouts on cloud servers). */
  providerRetries: number;
  /** Context compression (#144 compress.ts): characters before and after, over every compression. */
  compression?: { originalChars: number; keptChars: number; events: number };
}

export interface ModelCallRecord {
  at: number;
  purpose: string;
  ms: number;
  promptTokens?: number;
  completionTokens?: number;
  finish?: string;
  /** Error code when the request failed. */
  error?: string;
  /** The limit that ended the request (#144). */
  limit?: TimeoutDetails['limit'];
  firstTokenMs?: number;
  reasoningChars?: number;
  /** Performance fields (#174), numbers and enums only. */
  phase?: RequestPhase;
  model?: string;
  /**
   * How the request ended. ok: answered; timeout: a limit fired; error: any other failure; aborted: cancelled
   * (pause, stop) or lost with the background worker; in_flight: sent, not settled yet (#245: the record exists from
   * the moment the request is counted). 'retry' is only read from records made before #245 (an answered retry);
   * newer records say so with `retryOf` and `resends`.
   */
  outcome?: 'ok' | 'retry' | 'timeout' | 'error' | 'aborted' | 'in_flight';
  /** #245: the request's number in the task (1-based, the "call N" of the stage line). */
  call?: number;
  /** #245: this request retries the previous one: a correction round (no or bad tool call) or the reasoning-budget retry. */
  retryOf?: 'correction' | 'reasoning_budget';
  /** #245: requests resent inside the provider before this one settled (no record of their own; their time is in `ms`). */
  resends?: number;
  /**
   * The reasoning the request was sent with: the effective value the request
   * policy applied (profile, phase, escalation and provider setting; PERF-03),
   * or the requested value when no policy ran. 'off' is Qwen3's /no_think.
   */
  reasoning?: 'on' | 'off';
  /** PERF-03: the reasoning budget in characters chosen with reasoning on (enforced on streamed Qwen3 answers). */
  reasoningBudgetChars?: number;
  /** PERF-03: a decision whose reasoning was turned on by escalation (failed or idle decisions in its step). */
  reasoningEscalated?: true;
  source?: ServerCallMetrics['source'];
  estimated?: true;
  cachedTokens?: number;
  promptEvalMs?: number;
  evalMs?: number;
  loadMs?: number;
  streamed?: boolean;
  /** PERF-02: the wire protocol that answered, and why a native request fell back to `/v1`. */
  transport?: TransportInfo['kind'];
  transportFallback?: TransportInfo['fallback'];
  /** PERF-25 / PERF-16: `num_ctx` and `keep_alive` (minutes) sent on the native transport. */
  numCtx?: number;
  keepAliveMinutes?: number;
  /** PERF-02: `think: false` was sent but the model reasoned anyway (reported as reasoning 'on'). */
  thinkNotDisabled?: true;
  /** PERF-25: the prompt was compressed to fit the context window (characters removed). */
  contextCompressedChars?: number;
  /** PERF-04: the role the request was routed by (`model` is then the model it went to). */
  role?: ModelRole;
  /** PERF-04: why this model, in fixed words, enums and model names (no instruction or page text). */
  routeRationale?: string;
  /** PERF-04: the role's model was not used, and why. */
  routeFallback?: 'not_installed' | 'not_qualified' | 'load_failed' | 'installed_unknown';
}

/** Which Google API an integration call went to (#174 Google perf PR-1, #5). */
export type IntegrationApi = 'drive' | 'sheets' | 'oauth';
/**
 * What kind of call it was: file or spreadsheet metadata, a folder or file
 * listing, a file's content (export or download), cell values, a grid read
 * (values with links and formats), a write, a formatting batch, or (oauth
 * only) a token acquisition.
 */
export type IntegrationOp = 'meta' | 'list' | 'export' | 'values' | 'grid' | 'write' | 'format' | 'token';
/**
 * How the call ended, as a class. `rate_limited` covers 429 and Drive's 403
 * `rateLimitExceeded`: a quota wait is never counted as `denied` or `not_found`.
 */
/**
 * Scheduling lane (priority class) of an integration call (#174 Google perf
 * PR-2): verification requests start before default ones, CRM requests last.
 */
export type IntegrationLane = 'default' | 'verification' | 'crm';
export type IntegrationStatusClass = 'ok' | 'auth' | 'denied' | 'not_found' | 'rate_limited' | 'client_error' | 'server_error' | 'network' | 'timeout' | 'redirect' | 'error';

/**
 * Performance record of one Google integration call (#174 Google perf PR-1,
 * #5 items 14, 15, 22, 25): one per logical request, retries included.
 * Numbers and enums only: never a URL, file, folder or spreadsheet id, range,
 * e-mail address or token. Not a ModelCallRecord: model-call fields are not reused.
 */
export interface IntegrationCallRecord {
  at: number;
  api: IntegrationApi;
  op: IntegrationOp;
  /** Scheduling lane (priority class) the call ran in; 'default' unless the client was given one. */
  lane: IntegrationLane;
  status: IntegrationStatusClass;
  /** Wall time of the whole call, retries and waits included. */
  ms: number;
  /** Attempts after the first (network errors, 5xx, rate limits, the one 401 re-sign-in). */
  retries: number;
  /** Time spent sleeping between attempts (backoff and Retry-After). */
  waitedMs: number;
  /** Google answered at least one attempt with a rate limit. */
  rateLimited: boolean;
  /** Served by joining an identical read already in flight: no request of its own was sent. */
  shared?: true;
}

export interface TaskRecord {
  id: string;
  instruction: string;
  spec?: TaskSpec;
  plan?: Plan;
  status: TaskStatus;
  mode: ExecutionMode;
  /** Tab the task operates on (updated when the agent opens/switches tabs). */
  tabId?: number;
  /**
   * Tabs this task may act on: the tab it was started in and tabs it opened.
   * Missing on records created before #20; then derived from `tabId`.
   */
  ownedTabs?: number[];
  /** Tabs the task opened itself and that are still open (counted against `maxTabsPerTask`). */
  openedTabs?: number[];
  /** Milliseconds spent running, summed over finished runs (waiting for the user is not counted). */
  activeMs?: number;
  /** #245: when the current run started; absent between runs. Running time so far is activeMs + (now - runningSince). */
  runningSince?: number;
  /** Values remembered by the agent, plan inputs and loop variables. */
  variables: Record<string, unknown>;
  /** Keys of completed steps ("s2", "s3[1]/s3a", ...). */
  completed: string[];
  currentStepKey?: string;
  currentStepDescription?: string;
  currentUrl?: string;
  /** Checkpoint: set before an action is dispatched, cleared after its result is recorded. */
  inFlight?: InFlightAction;
  pending?: PendingInput;
  /** Questions about what to do next sent to the owner, per step (Live Test 04 clarification-loop detection). */
  clarifications?: Record<string, number>;
  /** #538: why each step the model reported as done was accepted or not, oldest first (bounded). Kept on this device. */
  decisions?: StepDecision[];
  /** #538: stuck steps whose question to the owner waits until the steps that do not need them are done, by step key. */
  setAside?: Record<string, { question: string; confirmStep?: string }>;
  /** #538: what could not be confirmed on the page; the report names it. */
  unconfirmed?: string[];
  /** #538: second readings of a page used so far (bounded per task). */
  reviews?: number;
  /** Plan steps (by key) the browser carried out and verified without a model decision, with their report line (Live Test 04). */
  deterministic?: Record<string, string>;
  /** Clicks the deterministic click-and-verify engine made, by step key, with the baseline count of the expected control (Live Test 05). */
  clicks?: Record<string, { name: string; role: 'button' | 'link'; times: number; clicked: number; before?: number }>;
  /** State of the deterministic interaction primitives (Milestone 02): the last field typed into, the last selection, count baselines. */
  interaction?: {
    lastField?: { ref: string; label: string; value: string };
    /**
     * The value each `edit` step (append, replace, clear) computed from the field before acting, recorded before the
     * edit is dispatched: a retried or resumed step whose field already holds it is not edited again (an append is
     * never applied twice).
     */
    edits?: Record<string, string>;
    lastSelect?: { ref: string; label: string; option: string; value: string; verified: boolean };
    /** Count of visible controls before the first page change, by "role:name". */
    baselines?: Record<string, number>;
    /** #238: the matching controls before the first page change, by "role:name", to report what the action changed. */
    queryBaselines?: Record<string, import('./domQuery').DomQueryResult>;
    /** Actions the engine tried that failed, by step key: the model does not repeat them in that step. */
    failed?: Record<string, string[]>;
    /** Steps whose engine action the recovery supervisor settled (error code by step key): the engine does not retry them. */
    handedOff?: Record<string, string>;
    /** Live Test 08: elements the owner said to leave unchanged, with their state before the task. */
    protected?: { ref: string; label: string; state: string; was: string; /** Read from the query snapshot, with whole values (#346): compared with one too. */ whole?: true }[];
    /** Numbers the page showed for the owner's counter checks ("Count: 3") before the task changed anything, by label. */
    counters?: Record<string, number>;
    /** The owner's answer to "which one?" for an ambiguous control, by "role:name" (and the position they first gave): a position (1-based, -1 last), or 0 when they answered in words. */
    choices?: Record<string, number>;
    /** The control the task is waiting for the owner to pick (several visible controls have the name they gave). */
    ambiguity?: { key: string; name: string; role: 'button' | 'link' | 'control'; count: number };
    /** #239: the step whose value the owner was asked to correct (the field cannot hold it), and the value asked about. */
    askedValue?: { stepKey: string; from: string };
    /** #239: values the owner gave in place of one a field could not hold, by step key; checks expect the corrected value. */
    corrected?: Record<string, { from: string; to: string }>;
    /** #239: the control whose position the owner was asked for (the one they gave has no usable match), as they named it. */
    askedPosition?: string;
    /** #239: positions the owner gave when asked, by the control as they first named it: 1-based, -1 last, 0 when they answered in words. */
    positions?: Record<string, number>;
  };
  /**
   * The owner's verification clauses as checked before completion: met, not met, unknown (the page did not settle
   * it) or unsupported (code cannot check it). Only `met` entries are ever reported as verified.
   */
  postconditions?: { clause: string; status: 'met' | 'not_met' | 'unknown' | 'unsupported'; detail: string }[];
  /**
   * #279: the document the task's tab shows after the last navigation an action started, once settled (tab, address,
   * title), or `pending` while the navigation was not seen to finish: reads of "the resulting page" then wait for it
   * again and never answer from the page the task left.
   */
  navigation?: { tabId: number; from?: string; url?: string; title?: string; at: number; state: 'settled' | 'pending' };
  /** Human-verification challenges met by this task (#157), oldest first; origins only. */
  verifications?: { origin: string; challenge: import('../shared/types/results').ChallengeKind; at: number; outcome?: 'passed' | 'stopped'; endedAt?: number }[];
  log: AgentLogEntry[];
  stats: TaskStats;
  createdAt: number;
  updatedAt: number;
  summary?: string;
  error?: string;
  /** Recovery limits used and an action whose outcome is unknown (Milestone 8). */
  recovery?: RecoveryLedger;
  /** Memory project of the task (M9, #10): fixed by the first page it observes while memory is enabled. */
  memoryProjectId?: string;
  /** The owner picked `memoryProjectId` (#135): its memory follows the task across sites (#44 ISO-3). */
  memoryProjectPicked?: boolean;
  /** Set when the task processes one row of a table job. */
  jobId?: string;
  rowLabel?: string;
  /** Set when the task carries out one agent step or condition of a workflow run (M5). */
  workflowRunId?: string;
  /** Hosts the task may act on (a workflow's allowedDomains); unset means no extra limit beyond global settings. */
  allowedDomains?: string[];
  /** A workflow's per-domain permission profiles (M5 phase 5.4), applied by the security policy to the task's actions. */
  domainProfiles?: DomainProfile[];
  /**
   * Hosts this task has been on, and hosts named in a plan the owner approved (#46 audit PI-1).
   * With the hosts in the owner's instruction and a workflow's allowedDomains, they are the sites
   * the agent may open without a navigation approval. Bounded; absent on older records.
   */
  knownHosts?: string[];
  /** What is left of the workflow run's budget (M5); the task fails before going past it. */
  workflowLimits?: WorkflowTaskLimits;
  /** Page loads (navigate, openTab, back, forward, reload) the task dispatched. */
  pageLoads?: number;
  /** Delegation (M10 gate 4, behind `agent.delegation.enabled`): this task's place in a delegation tree. */
  delegation?: TaskDelegation;
  /** Current stage (#144). */
  stage?: TaskStage;
  /** Latency, token and retry figures (#144). */
  metrics?: TaskMetrics;
  /** Set when the plan was built without a model for a common read-only request (#144). */
  fastPath?: { intent: import('./readOnly').FastPathIntent | 'page_read' | 'interaction'; needsModel: boolean };
  /** Plans revised automatically after a step could not be completed (bounded, #144). */
  replans?: number;
  /** Set by code for a helper of a read-only coordinator: the task stays read-only whatever its interpretation (#144). */
  forceReadOnly?: boolean;
  /**
   * What the user authorised, fixed by code when the task is created from the
   * user's own words and the tab it started on (#144). Never changed by the
   * model, the plan or page content.
   */
  scope?: TaskScope;
  /** Cost class decided by rules after the scope (#174, PERF-11): data only, it does not change routing or authorization. */
  complexity?: import('./complexity').TaskComplexity;
  /** Build that created the task (#144); a task from another build is re-planned before it continues. */
  build?: string;
  /** Verified facts the answer is based on (#144). */
  evidence?: TaskEvidence[];
  /** Safety events: actions blocked at dispatch, and page changes the task did not make (#144). */
  safety?: SafetyEvent[];
  /** Final report computed from the records, not from the model (#144). */
  report?: TaskReport;
  /**
   * Who wrote the summary when no model did: `log`, from the verified action log (PERF-24, #174); `deterministic`
   * (#238), the deterministic engine's own step report; `already_done`, a native type step whose field already held
   * exactly the requested text (#239), so nothing was typed.
   */
  summarySource?: 'log' | 'deterministic' | 'already_done';
  /** #238: the evidence of a deterministic DOM query (matches, outcome, timing; no element references). */
  domQuery?: import('./domQuery').DomQueryEvidence;
  /** A scoped tab list: whether its filter was applied, and how many tabs were listed and left out (counts only). */
  tabInventory?: { status: import('./tabScope').TabInventoryStatus; listed: number; excluded: number; description: string; reason?: string };
}

/** #538: how one claim that a step is done was settled. */
export interface StepDecision {
  at: number;
  stepKey: string;
  outcome: 'accepted' | 'not_accepted' | 'asked_owner';
  /** What settled it: code, the second reading of the page, or the owner. */
  by: 'code' | 'review' | 'owner';
  uncertainty: 'low' | 'medium' | 'high';
  /** May quote the page. */
  reason: string;
}

/** What a page-read task was asked for, in the user's words (#144). */
/** What a page read covers; 'tabs' is the list of tabs the task may use (browser record, no page access). */
export type PagePart = 'title' | 'url' | 'headings' | 'links' | 'meta' | 'text' | 'tabs';

/**
 * The authorization boundary of a task (#144).
 * - page_read: read the current tab only; nothing is clicked, typed, submitted or navigated; the tab and its
 *   document must stay the one the task started on. Run without the model in the action loop.
 * - read: read-only, but the model chooses read actions (scroll, wait, extract).
 * - act: the task may change pages (subject to approvals and the security policy).
 */
export interface TaskScope {
  mode: 'page_read' | 'read' | 'act';
  /** Why the mode was chosen (shown in diagnostics). */
  reason: string;
  /** page_read: parts the user named; empty means "answer from the page" (one model call, no tools). */
  parts?: PagePart[];
  /** page_read: whether the answer needs the model (a question or summary) or is formatted from the read. */
  answer?: 'format' | 'model';
  /** page_read: a deterministic query or assertion about elements or text of the page (#238, domQuery.ts), answered in code. */
  query?: 'dom';
  /**
   * page_read with the tab list: the filter the owner's words put on it (origin, port, project, window, tab IDs) and
   * whether to show groups, parsed in code (tabScope.ts). It narrows the task's own tabs before anything is formatted,
   * stored or sent to a model.
   */
  tabFilter?: import('./tabScope').TabFilter;
  /** The tab the task was started on, and the document it showed then. */
  tabId?: number;
  origin?: { url: string; title: string };
}

export interface TaskEvidence {
  at: number;
  /** What was read and from where: the browser's tab record, or the page itself. */
  kind: 'tab_info' | 'page_inspection' | 'tab_list';
  parts: PagePart[];
  tabId?: number;
  /** The document read was the one the task started on. */
  sameDocument: boolean;
}

export interface SafetyEvent {
  at: number;
  kind: 'blocked_out_of_scope' | 'blocked_wrong_tab' | 'document_changed';
  /** Plain description without page content or element references. */
  detail: string;
}

export interface TaskReport {
  /** Whether the requested result was obtained, from evidence (not from the model's claim). */
  /**
   * `assertion_failed` (#238): the task completed and its assertion was evaluated on the page, and it does not hold;
   * never shown as met or verified.
   */
  objective: { status: 'met' | 'not_met' | 'unverified' | 'assertion_failed'; detail: string };
  /** Browser actions executed and their verification. */
  actions: { executed: number; verified: number; failed: number; refused: number };
  /** Whether everything executed stayed inside the task's scope. */
  authorization: { status: 'within_scope' | 'violation'; scope: TaskScope['mode'] | 'unknown'; detail: string };
  /** For page reads: whether the document read was the one the task started on. */
  identity: 'same_document' | 'changed' | 'not_checked';
  modelCalls: number;
  durationMs: number;
}

/**
 * A task's place in a delegation tree (M10, ADR-014). Set by code only. The
 * tree's durable log (src/agent/multi) is the authority for grants, budgets
 * and leases; these fields only link the task records together.
 */
export interface TaskDelegation {
  /** Root (coordinator) task id; also the id of the tree's durable log. */
  treeId: string;
  role: 'coordinator' | 'reader' | 'writer';
  /** For helpers: the task that delegated this one. */
  parentTaskId?: string;
  /** Code-assigned label of the delegated work. */
  label?: string;
  /** A required reader's failure fails its parent (D2). */
  required?: boolean;
  /** Budget reserved for a helper from its parent's ledger (D6); the helper fails when it is used up. */
  budget?: { actions: number; modelCalls: number; activeMs: number };
  /** Coordinator: the helper task it is waiting for. */
  waitingFor?: string;
  /** Helper: the M8 classification of the failure that ended it. */
  failure?: { class: string; effect: 'none' | 'possible'; retrySafe: boolean; code: string };
}

/* ---------------- Decisions ---------------- */

/** Compact per-decision context. Page-derived strings are untrusted. */
export interface AgentContext {
  goal: string;
  /**
   * The owner's own words (Live Test 04): kept verbatim in every decision, so
   * the objective survives a paraphrased goal, compression and interventions.
   */
  instruction?: string;
  /** What the task may do: scope, destinations and approvals, in words (Live Test 04). */
  authorization?: string[];
  /** Verified outcomes so far (completed steps, verified actions, values read), kept outside the recent-history window. */
  verified?: string[];
  /** The owner's answers in this task, kept outside the recent-history window. */
  ownerAnswers?: string[];
  constraints: string[];
  planOutline: string;
  currentStep: string;
  stepKind: 'act' | 'condition';
  variables: Record<string, unknown>;
  /** Most recent history entries for this task, oldest first. */
  history: string[];
  page?: Pick<PageSnapshot, 'url' | 'title' | 'elements' | 'headings' | 'truncated' | 'frames'>;
  /** The page's document (PageSnapshot.documentId and generation): a PERF-08 delta is only sent within one document (#174). */
  document?: { id: string; generation?: number };
  /** Elements listed per decision, ranked by relevance to the step (PERF-07, #174); default 100 (Balanced). PERF-15's `maxElementsPerDecision` sets it. */
  maxElements?: number;
  pageError?: string;
  /** Required outputs and whether each has been remembered. */
  outputs?: { key: string; done: boolean }[];
  /** Text returned by the last extract_text, if any (untrusted). */
  lastExtract?: string;
  /** Token budget for lastExtract from the model's runtime context (#144): compressed to fit instead of clipped. */
  extractBudgetTokens?: number;
  notes: string[];
  /** look_at_page is offered (screenshot consent given and the model accepts images). */
  vision?: boolean;
  /** click_text is offered: local OCR consent given (#3); no image goes to the model. */
  ocr?: boolean;
  /** A screenshot taken for this decision only (untrusted page content). */
  screenshot?: { image: string; url: string; refs: string[]; maskedFields: number; maskedFrames: number; width?: number; height?: number };
  /** Rendered VERIFIED PROJECT MEMORY section (M9, #10); absent unless memory is enabled and has trusted records. */
  memory?: string;
  /** delegate_task is offered: this task is a coordinator (M10 gate 4, `agent.delegation.enabled`). */
  delegation?: boolean;
  /** The task only reads pages: only read-only tools are offered (#144). */
  readOnly?: boolean;
  /** What this act step needs, from its text (PERF-05, #174): only those tools plus the core and control tools are offered. Absent: every tool. */
  toolNeeds?: ReadonlySet<ToolNeed>;
}

/** What an act step needs beyond the core tools (PERF-05, #174); see `stepNeeds` in tools/browserTools.ts. */
export type ToolNeed = 'form' | 'choice' | 'navigate' | 'read' | 'tabs';

export type AgentDecision =
  | { kind: 'action'; action: BrowserAction; reason?: string }
  | { kind: 'remember'; key: string; value: unknown }
  | { kind: 'step_done'; evidence: string; visual?: true }
  | { kind: 'condition_result'; result: boolean; evidence: string; visual?: true }
  | { kind: 'ask_user'; question: string }
  | { kind: 'give_up'; reason: string }
  /** Take a set-of-marks screenshot for the next decision (Milestone 4). */
  | { kind: 'look'; reason?: string }
  /** Click a point of the attached screenshot, in its pixels (phase 4.2). Always approved by the user. */
  | { kind: 'point'; x: number; y: number; description: string; reason?: string }
  /** Click text found on screen by local OCR (#3). A position click is always approved by the user. */
  | { kind: 'text_click'; text: string; reason?: string }
  /** Hand a subtask to a helper task (M10 gate 4; coordinators only). */
  | { kind: 'delegate'; role: 'reader' | 'writer'; instruction: string; required: boolean; reason?: string };

export type RecoveryDecision =
  | { kind: 'retry'; delayMs: number }
  /** Let the model see the error and choose again (fresh snapshot). */
  | { kind: 'reselect'; note: string }
  | { kind: 'ask_user'; question: string }
  | { kind: 'abort'; reason: string };

export interface StepOutcome {
  results: ActionResult[];
}
