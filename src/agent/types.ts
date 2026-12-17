/**
 * Milestone 2 contracts — agent intelligence. Interfaces only; implementations
 * arrive in M2. See docs/ARCHITECTURE.md §6.
 */
import type { BrowserAction } from '../shared/types/actions';
import type { ActionResult, PageSnapshot } from '../shared/types/results';
import type { ExecutionMode } from '../shared/types/settings';

/* ---------------- Model provider (OpenAI-compatible) ---------------- */

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[];
  toolCallId?: string;
  toolCalls?: ToolCall[];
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
}

export interface CompletionResponse {
  message: ChatMessage;
  finishReason: 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'error';
  usage?: { inputTokens: number; outputTokens: number };
}

export interface ModelProviderConfig {
  id: string;
  label: string;
  /** e.g. https://api.openai.com/v1 or http://localhost:11434/v1 */
  baseUrl: string;
  model: string;
  /** Stored in chrome.storage.local only; never logged. */
  apiKey?: string;
  supportsVision: boolean;
}

export interface ModelProvider {
  readonly config: ModelProviderConfig;
  complete(req: CompletionRequest): Promise<CompletionResponse>;
}

/* ---------------- Tasks & plans ---------------- */

export interface TaskSpec {
  id: string;
  instruction: string;
  goal: string;
  /** Named inputs resolved from the instruction (e.g. spreadsheetId, urls). */
  inputs: Record<string, unknown>;
  constraints: string[];
  successCriteria: string[];
}

export type PlanStep =
  | { id: string; kind: 'action'; description: string; action?: BrowserAction; idempotent: boolean }
  | { id: string; kind: 'subgoal'; description: string; idempotent: boolean }
  | { id: string; kind: 'condition'; description: string; when: string; then: PlanStep[]; else?: PlanStep[] }
  | { id: string; kind: 'loop'; description: string; over: string; as: string; body: PlanStep[] }
  | { id: string; kind: 'ask_user'; description: string; question: string };

export interface Plan {
  taskId: string;
  steps: PlanStep[];
  revision: number;
}

export type TaskStatus = 'planning' | 'running' | 'paused' | 'awaiting_user' | 'completed' | 'failed' | 'stopped';

export interface StepCheckpoint {
  id: string;
  taskId: string;
  stepId: string;
  /** started-but-not-completed checkpoints are uncertain on resume. */
  state: 'started' | 'completed' | 'failed' | 'skipped';
  idempotent: boolean;
  result?: ActionResult;
  at: number;
}

export interface TaskRecord {
  spec: TaskSpec;
  plan?: Plan;
  status: TaskStatus;
  mode: ExecutionMode;
  createdAt: number;
  updatedAt: number;
  summary?: string;
}

/* ---------------- Agent components ---------------- */

export interface TaskInterpreter {
  interpret(instruction: string, context: { activeUrl?: string }): Promise<TaskSpec>;
}

export interface TaskPlanner {
  plan(spec: TaskSpec): Promise<Plan>;
  replan(spec: TaskSpec, plan: Plan, failure: { stepId: string; result: ActionResult }): Promise<Plan>;
}

/** What the model sees for one decision. Page-derived strings are untrusted and delimited. */
export interface AgentContext {
  goal: string;
  currentStep: string;
  history: { summary: string; outcome: string }[];
  page?: Pick<PageSnapshot, 'url' | 'title' | 'elements' | 'headings'>;
  untrustedPageText?: string;
}

export type AgentDecision =
  | { kind: 'action'; action: BrowserAction; rationale: string }
  | { kind: 'step_done'; evidence: string }
  | { kind: 'ask_user'; question: string }
  | { kind: 'fail'; reason: string };

export interface ActionSelector {
  decide(ctx: AgentContext): Promise<AgentDecision>;
}

export interface ContextManager {
  build(task: TaskRecord, stepId: string): Promise<AgentContext>;
  record(taskId: string, entry: { summary: string; outcome: string }): Promise<void>;
}

export interface ResultVerifier {
  /** Did the step's intent hold, beyond the low-level action verification? */
  verifyStep(step: PlanStep, results: ActionResult[], page?: PageSnapshot): Promise<{ satisfied: boolean; evidence: string[] }>;
}

export type RecoveryDecision =
  | { kind: 'retry'; delayMs: number }
  | { kind: 'resnapshot_and_reselect' }
  | { kind: 'replan' }
  | { kind: 'ask_user'; question: string }
  | { kind: 'abort'; reason: string };

export interface ErrorRecoveryManager {
  decide(step: PlanStep, result: ActionResult, attempt: number): RecoveryDecision;
}

export interface ExecutionOrchestrator {
  start(instruction: string): Promise<string>;
  pause(taskId: string): Promise<void>;
  resume(taskId: string): Promise<void>;
  stop(taskId: string): Promise<void>;
  /** Re-attach to tasks that were running when the service worker died. */
  recover(): Promise<string[]>;
}
