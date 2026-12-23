/**
 * CORE-01 (#337): the browser layer's results, and task history from before run records, as run records.
 *
 * Evidence taken from a page is private. Typed text and field values are never copied from an action. A finished
 * task from older history becomes `executed` at most: it never recorded what its objective had to show.
 */
import { NOT_PERFORMED } from '../../shared/constants/notPerformed';
import { RUN_RECORD_VERSION, type AttemptRecord, type EvidenceRecord, type RunRecord, type StepEffect, type StepRecord, type WorkStatus } from '../../shared/types/evidence';
import type { ActionResult, ErrorCode } from '../../shared/types/results';
import { isIdempotent, READ_ONLY_ACTION_TYPES } from '../tools/browserTools';
import type { AgentLogEntry, TaskRecord } from '../types';

export interface ResultContext {
  runId: string;
  projectId: string;
  stepId: string;
  attempt: number;
  evidenceId: string;
  /** Whether the action changes something outside the browser. Default: a page change that is not safe to repeat. */
  effect?: StepEffect;
}

export interface AttemptEvidence {
  attempt: AttemptRecord;
  evidence: EvidenceRecord;
  effect: StepEffect;
  idempotent: boolean;
}

/** One controller result as an attempt with its evidence. Whether the step's objective is met stays with its checks. */
export function attemptFromResult(r: ActionResult, c: ResultContext): AttemptEvidence {
  const idempotent = isIdempotent(r.action);
  const effect = c.effect ?? (READ_ONLY_ACTION_TYPES.has(r.action.type) ? 'read' : idempotent ? 'local' : 'external');
  const startedAt = r.timestamp;
  return {
    effect,
    idempotent,
    attempt: {
      attempt: c.attempt,
      startedAt,
      endedAt: startedAt + r.durationMs,
      durationMs: r.durationMs,
      ...(r.approvalWaitMs !== undefined && { approvalWaitMs: r.approvalWaitMs }),
      outcome: outcomeOf(r.success, r.verification.status, r.error?.code, idempotent, effect),
      ...(r.error && { errorCode: r.error.code }),
      evidence: [c.evidenceId],
    },
    evidence: {
      evidenceId: c.evidenceId,
      projectId: c.projectId,
      runId: c.runId,
      stepId: c.stepId,
      attempt: c.attempt,
      kind: 'action_result',
      observedAt: startedAt + r.durationMs,
      summary: clip([`${r.action.type}: ${r.success ? r.verification.status : (r.error?.code ?? 'failed')}`, ...r.verification.evidence].join('; ')),
      privacy: 'private',
    },
  };
}

function outcomeOf(success: boolean, verification: ActionResult['verification']['status'], code: ErrorCode | string | undefined, idempotent: boolean, effect: StepEffect): AttemptRecord['outcome'] {
  if (!success && code !== undefined && NOT_PERFORMED.has(code as ErrorCode)) return 'not_performed';
  if (success && (verification === 'verified' || verification === 'not_applicable')) return 'done';
  // It ran, or may have, and the page does not confirm it.
  if (!idempotent || effect === 'external') return 'uncertain';
  return success && verification !== 'failed' ? 'done' : 'failed';
}

const clip = (s: string): string => (s.length > 4_000 ? `${s.slice(0, 3_999)}…` : s);

const STATUS: Record<TaskRecord['status'], WorkStatus> = {
  interpreting: 'running',
  planning: 'running',
  running: 'running',
  awaiting_plan_approval: 'blocked',
  awaiting_user: 'blocked',
  paused: 'blocked',
  completed: 'executed',
  failed: 'failed',
  stopped: 'cancelled',
  safety_violation: 'failed',
};

/**
 * Task history as a run record, one step per recorded browser action. Read-only compatibility: the task record itself
 * is not changed. `projectId` comes from the caller, because tasks do not name a project.
 */
export function runFromTask(task: TaskRecord, projectId: string, build: string): RunRecord {
  const results = task.log.filter((e): e is AgentLogEntry & { outcome: NonNullable<AgentLogEntry['outcome']>; actionType: NonNullable<AgentLogEntry['actionType']> } => e.kind === 'result' && !!e.outcome && !!e.actionType);
  const evidence: EvidenceRecord[] = [];
  const steps = results.map((e, i): StepRecord => {
    const stepId = `a${i + 1}`;
    const evidenceId = `e${i + 1}`;
    const type = e.actionType;
    const read = READ_ONLY_ACTION_TYPES.has(type);
    // The log keeps the type only, so a change counts as unsafe to repeat unless the type alone settles it.
    const idempotent = read || (['navigate', 'reload', 'select', 'check', 'switchTab', 'snapshot', 'listTabs'] as string[]).includes(type);
    const effect: StepEffect = read ? 'read' : idempotent ? 'local' : 'external';
    const outcome = outcomeOf(e.outcome.success, e.outcome.verification, e.outcome.errorCode, idempotent, effect);
    evidence.push({ evidenceId, projectId, runId: task.id, stepId, attempt: 1, kind: 'action_result', observedAt: e.at, summary: `${type}: ${e.outcome.success ? e.outcome.verification : (e.outcome.errorCode ?? 'failed')}`, privacy: 'private' });
    return {
      stepId,
      projectId,
      title: type,
      required: outcome !== 'not_performed' && outcome !== 'failed', // a later action may have replaced it
      effect,
      idempotent,
      status: outcome === 'done' ? 'executed' : outcome === 'uncertain' ? 'uncertain' : 'failed',
      attempts: [{ attempt: 1, startedAt: e.at, outcome, ...(e.outcome.errorCode && { errorCode: e.outcome.errorCode }), evidence: [evidenceId] }],
      checks: [],
    };
  });
  // A task interrupted between dispatch and result: whether that action happened is not known.
  const lost = task.recovery?.uncertain || (task.inFlight && !task.inFlight.idempotent && STATUS[task.status] !== 'running');
  if (lost) steps.push({ stepId: 'interrupted', projectId, title: 'interrupted action', required: true, effect: 'external', idempotent: false, status: 'uncertain', attempts: [{ attempt: 1, startedAt: task.inFlight?.startedAt ?? task.updatedAt, outcome: 'uncertain', evidence: [] }], checks: [] });
  const uncertain = steps.some((s) => s.status === 'uncertain');
  const plain = STATUS[task.status];
  const status: WorkStatus = uncertain && plain !== 'running' && plain !== 'blocked' ? 'uncertain' : plain;
  return {
    schemaVersion: RUN_RECORD_VERSION,
    runId: task.id,
    projectId,
    kind: 'browser_task',
    objective: clip(task.instruction),
    environment: { build },
    status,
    createdAt: task.createdAt,
    updatedAt: Math.max(task.updatedAt, task.createdAt),
    steps,
    evidence,
    statements: [],
  };
}
