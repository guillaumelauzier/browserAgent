/** Milestone 5 contracts — reusable workflows. Validation: ./schema.ts. Storage: ./WorkflowDefinitionRepository.ts. */
import type { BrowserAction, ElementTarget } from '../shared/types/actions';
import type { DomainProfile } from '../security/policy/types';

export type { DomainProfile, DomainProfileMode } from '../security/policy/types';

export interface WorkflowParameter {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'url' | 'spreadsheet' | 'column';
  required: boolean;
  description?: string;
  default?: unknown;
}

export interface RetryRule {
  maxAttempts: number;
  backoffMs: number;
  /** Error codes that may be retried. Non-idempotent steps are never retried blindly. */
  retryOn: string[];
}

/**
 * A typed check on the run's page (PERF-12, format 2), read from a fresh DOM snapshot and the tab record, never
 * from a model. Elements are found by role and name (an `ElementTarget` without a ref), so a check survives
 * re-renders and page loads. String fields may use `{{templates}}`.
 *  url     — the tab's address: `equals` is the same destination (same site, the given path as a prefix; query and fragment ignored, as for verified navigation), `host` the host;
 *  title   — the page title contains the text (case-insensitive);
 *  element — the visible elements matching `target`:
 *            `count` exact number of matches; `added` how many more than just before the action (postconditions
 *            only); otherwise exactly one match, whose `value`, `checked` and `expanded` must equal the ones given;
 *            `absent: true` means no match.
 */
export type StepCheck =
  | { kind: 'url'; equals?: string; host?: string }
  | { kind: 'title'; contains: string }
  | { kind: 'element'; target: ElementTarget; count?: number; added?: number; absent?: boolean; value?: string; checked?: boolean; expanded?: boolean; disabled?: boolean };

export type WorkflowStep =
  | {
      id: string;
      type: 'action';
      action: BrowserAction;
      idempotent: boolean;
      retry?: RetryRule;
      checkpoint?: boolean;
      /** Preconditions (format 2): checked before the step's intent is saved; a failure performs nothing and pauses the run. */
      require?: StepCheck[];
      /** Postconditions (format 2): checked after the action; a failure is not success (uncertain for a non-idempotent step). */
      expect?: StepCheck[];
    }
  | { id: string; type: 'agent'; instruction: string; retry?: RetryRule; checkpoint?: boolean }
  | { id: string; type: 'if'; condition: string; then: WorkflowStep[]; else?: WorkflowStep[] }
  | { id: string; type: 'forEach'; items: string; as: string; body: WorkflowStep[] }
  | { id: string; type: 'pauseForUser'; message: string };

/**
 * Definition format written by this build. Format 1 definitions are still read (and stored as format 2: they are
 * valid format 2). Format 2 adds typed step checks (`require`, `expect`); builds that only know format 1 refuse it.
 */
export const WORKFLOW_SCHEMA_VERSION = 2;
/** Formats this build reads. */
export const WORKFLOW_SCHEMA_VERSIONS_READ: readonly number[] = [1, 2];

export interface WorkflowDefinition {
  /** Definition format; absent means WORKFLOW_SCHEMA_VERSION. */
  schemaVersion?: number;
  id: string;
  name: string;
  description: string;
  /** Positive integer. A published (id, version) is immutable; changes need a higher version. */
  version: number;
  parameters: WorkflowParameter[];
  steps: WorkflowStep[];
  completionCriteria: string[];
  /** Domains this workflow may touch; enforced in addition to global settings. */
  allowedDomains?: string[];
  /** Per-run limits (M5 phase 5.4). A run that would go past one fails before the step starts. */
  budget?: WorkflowBudget;
  /** Per-domain permission profiles (M5 phase 5.4), applied by the security policy to every action of the run. */
  domainProfiles?: DomainProfile[];
}

/**
 * Per-run limits declared by a workflow. Each is checked before a step's
 * intent is saved, so reaching one never leaves a step half-done.
 *  maxActions — browser actions: action steps plus the actions of agent steps;
 *  maxPages   — page loads (navigate, openTab, back, forward, reload) of action steps and agent steps;
 *  maxMinutes — time the run spends running (not time paused or waiting for a person).
 */
export interface WorkflowBudget {
  maxActions?: number;
  maxPages?: number;
  maxMinutes?: number;
}

/** What a run has used of its budget (M5 phase 5.4). */
export interface WorkflowRunUsage {
  /** Browser actions performed by the run's agent steps (action steps are in `stats.actions`). */
  agentActions: number;
  pages: number;
  activeMs: number;
}

/** A published, immutable definition version as stored in the `workflows` object store. */
export interface StoredWorkflowDefinition {
  /** `${workflowId}@${version}`. */
  id: string;
  workflowId: string;
  version: number;
  /** Canonical JSON of the definition; equal text means equal content. */
  canonical: string;
  definition: WorkflowDefinition;
  publishedAt: number;
}

export type WorkflowRunStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'stopped';

export interface WorkflowRun {
  id: string;
  workflowId: string;
  /** The published definition version this run executes; never changes during the run. */
  workflowVersion?: number;
  /** A table job's row (PERF-12): the job, and the compiled steps this run repeats (they are not in the library). */
  jobId?: string;
  definition?: WorkflowDefinition;
  inputs: Record<string, unknown>;
  status: WorkflowRunStatus;
  /** Next step to consider. `iterations` holds the index of each enclosing forEach, outermost first. */
  cursor: { stepPath: string[]; iteration?: number; iterations?: number[] };
  startedAt: number;
  updatedAt: number;
  /** Set while the run cannot continue without a person (see ./checkpoints.ts). */
  pending?: WorkflowPending;
  error?: string;
  /** The tab the run works in (M5 engine). Updated when an action step opens a tab. */
  tabId?: number;
  /** The agent task carrying out the current agent step or condition, while it runs. */
  agentTaskId?: string;
  /** Counters for the run (M5 engine): steps started and browser actions performed. */
  stats?: { steps: number; actions: number; agentTasks: number };
  /** Budget usage (M5 phase 5.4); absent on runs saved before it existed. */
  usage?: WorkflowRunUsage;
  log: { at: number; stepId: string; message: string; level: 'info' | 'warn' | 'error' }[];
}

/**
 * Why a run waits for a person:
 *  uncertain_step — a step's side effect may or may not have happened; only a person may decide;
 *  user_step      — a `pauseForUser` step: the person does something, then continues the run.
 */
export interface WorkflowPending {
  kind: 'uncertain_step' | 'user_step';
  stepPath: string[];
  iterations: number[];
  /** Checkpoint that recorded the unresolved intent (uncertain_step) or the step's intent (user_step). */
  checkpointId: string;
  message: string;
}

/**
 * Lifecycle of one attempt at one step:
 *  intent    — written BEFORE the side effect starts;
 *  completed / failed — written after the outcome is known;
 *  uncertain — restart found an intent with no outcome on a non-idempotent step;
 *  abandoned — an interrupted attempt that is safe to repeat (idempotent, or a person chose to repeat it);
 *  skipped   — a person confirmed the uncertain step already happened, or a branch was not taken.
 */
export type WorkflowCheckpointState = 'intent' | 'completed' | 'failed' | 'uncertain' | 'abandoned' | 'skipped';

/** Stored in the `checkpoints` object store; `taskId` (indexed) is the run id. */
export interface WorkflowCheckpoint {
  /** `${runId}:${seq}` (zero-padded seq). Checkpoints are append-only. */
  id: string;
  taskId: string;
  kind: 'workflow-step';
  runId: string;
  seq: number;
  stepPath: string[];
  iterations: number[];
  attempt: number;
  state: WorkflowCheckpointState;
  idempotent: boolean;
  at: number;
  /** Who settled an uncertain step. */
  resolvedBy?: 'restart' | 'user';
  /**
   * PERF-12: counts of the elements a postcondition compares with, read just before the action (intent checkpoints
   * only), so "1 new Delete button" can still be checked after a restart.
   */
  baseline?: Record<string, number>;
  /** PERF-12: the person chose to check the page instead of repeating the step; the step's next attempt only reads. */
  verifyOnly?: true;
  error?: { code: string; message: string };
  /** Small JSON-safe result (e.g. extracted text) needed by later steps. */
  output?: unknown;
}

/** The run record itself, stored next to its checkpoints under `run:${runId}`. */
export interface StoredWorkflowRun {
  id: string;
  taskId: string;
  kind: 'workflow-run';
  run: WorkflowRun;
}

export interface WorkflowEngine {
  run(def: WorkflowDefinition, inputs: Record<string, unknown>): Promise<string>;
  pause(runId: string): Promise<void>;
  resume(runId: string): Promise<void>;
  stop(runId: string): Promise<void>;
}
