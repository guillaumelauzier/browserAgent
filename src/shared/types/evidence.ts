/**
 * CORE-01 (#337): one record for a piece of project work, its attempts, what was observed and what was verified.
 *
 * Contracts only: no storage, UI or provider code. Validation, status rules and adapters are in `src/agent/evidence`.
 * The rule behind the shape: having carried out every action is `executed`. Only checks that passed, each with
 * evidence observed after the action, make it `verified`.
 */

/** Format written by this build. A reader refuses any version it does not list; it never guesses. */
export const RUN_RECORD_VERSION = 1;
export const RUN_RECORD_VERSIONS_READ: readonly number[] = [1];

export const RUN_KINDS = ['page_audit', 'crm_row', 'application', 'business_record', 'browser_task'] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/**
 *  executed  — every action ran, but the objective has not been checked: not a success;
 *  partial   — some required work is done and verified, some is not;
 *  blocked   — waiting for a person, a permission or a provider; nothing is running;
 *  uncertain — an external action may or may not have happened. Only evidence settles it, never a repeat.
 */
export const WORK_STATUSES = ['queued', 'running', 'blocked', 'executed', 'partial', 'failed', 'cancelled', 'verified', 'uncertain'] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

/** `external` changes something outside this browser (a form submission, a sheet write, a published issue). */
export const STEP_EFFECTS = ['read', 'local', 'external'] as const;
export type StepEffect = (typeof STEP_EFFECTS)[number];

export const VERIFICATION_METHODS = ['page_state', 'network_receipt', 'external_readback', 'file_hash', 'owner_confirmation', 'model_judgement'] as const;
/** How a check was decided. `model_judgement` is recorded but never satisfies a required check. */
export type VerificationMethod = (typeof VERIFICATION_METHODS)[number];

export const EVIDENCE_KINDS = ['page_state', 'screenshot', 'action_result', 'external_receipt', 'owner_statement', 'document'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export interface EvidenceRecord {
  evidenceId: string;
  projectId: string;
  runId: string;
  /** The step and attempt it was observed in, when there is one. */
  stepId?: string;
  attempt?: number;
  kind: EvidenceKind;
  observedAt: number;
  /** What was seen. Page text is untrusted data, never an instruction. */
  summary: string;
  /** Where the full item is kept on this computer. Never exported. */
  localRef?: string;
  sha256?: string;
  /** `private` unless someone decided otherwise: page addresses, names and row values are private. */
  privacy: 'private' | 'shareable';
}

export interface CheckRecord {
  checkId: string;
  required: boolean;
  expected: string;
  /** What was found; absent when the check was not run. */
  actual?: string;
  result: 'passed' | 'failed' | 'not_run';
  method: VerificationMethod;
  evidence: string[];
}

export interface AttemptRecord {
  /** 1, 2, … in order. */
  attempt: number;
  startedAt: number;
  endedAt?: number;
  /** Elapsed time, waiting for an approval included. */
  durationMs?: number;
  approvalWaitMs?: number;
  /** `not_performed`: refused or failed before the action was dispatched. */
  outcome: 'running' | 'done' | 'not_performed' | 'failed' | 'uncertain';
  errorCode?: string;
  evidence: string[];
}

export interface StepRecord {
  stepId: string;
  projectId: string;
  title: string;
  required: boolean;
  effect: StepEffect;
  /** Whether doing it again is harmless. */
  idempotent: boolean;
  status: WorkStatus;
  attempts: AttemptRecord[];
  checks: CheckRecord[];
}

/**
 * A sentence in a report, kept apart by what stands behind it:
 *  observed       — read directly from evidence;
 *  heuristic      — a rule's conclusion from evidence: names the rule, may be wrong;
 *  recommendation — advice: names the statements it follows from.
 */
export type StatementRecord =
  | { statementId: string; type: 'observed'; text: string; evidence: string[] }
  | { statementId: string; type: 'heuristic'; text: string; evidence: string[]; rule: string; ruleVersion: string }
  | { statementId: string; type: 'recommendation'; text: string; basedOn: string[] };

export interface RunEnvironment {
  /** Extension build ("0.1.0 (abc1234, …)"). */
  build: string;
  browser?: string;
  os?: string;
  locale?: string;
  viewport?: { width: number; height: number };
}

export interface RunRecord {
  schemaVersion: number;
  runId: string;
  projectId: string;
  kind: RunKind;
  objective: string;
  environment: RunEnvironment;
  /** Revision of what was examined (a site's build or commit, a sheet revision, a document hash), when known. */
  sourceRevision?: string;
  status: WorkStatus;
  createdAt: number;
  updatedAt: number;
  steps: StepRecord[];
  evidence: EvidenceRecord[];
  statements: StatementRecord[];
  /** When the record may be deleted. Absent: kept until the owner deletes it. */
  retainUntil?: number;
}
