/**
 * What the owner needs to judge a run (#144): which build created the task,
 * the last failed action with a hint, and the report computed from the
 * task's records (objective, actions, authorization, document identity).
 * Lines show no element references and no URL paths.
 */
import type { StepDecision, TaskRecord } from '../../../agent/types';
import { BUILD_INFO, type BuildInfo } from '../../../shared/buildInfo';
import { withoutRefsAndPaths } from '../../../shared/privacy/redaction';
import { isTerminal } from './status';

/** A short next step per error code; codes without one show none. */
export const FAILURE_HINT: Readonly<Record<string, string>> = {
  PERMISSION_REQUIRED: 'Allow site access (Allow button above), then resume.',
  CONTENT_SCRIPT_UNAVAILABLE: 'Reload the tab, then resume.',
  RESTRICTED_PAGE: 'This page cannot be automated.',
  STALE_REF: 'The page changed; the agent re-reads it automatically.',
  TARGET_NOT_FOUND: 'The page changed; the agent re-reads it automatically.',
  POLICY_BLOCKED: "Blocked by the task's limits (not performed).",
  TAB_NOT_FOUND: 'The tab was closed.',
};

export interface LastFailure {
  /** The action's summary, without element references or URL paths (absent when no action entry precedes it). */
  action?: string;
  code: string;
  hint?: string;
}

/** The last failed or refused action of the task. */
export function lastFailure(task: Pick<TaskRecord, 'log'>): LastFailure | undefined {
  const log = task.log;
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]!;
    if (e.kind !== 'result' || !e.outcome || e.outcome.success) continue;
    let action: string | undefined;
    for (let j = i - 1; j >= 0; j--) {
      const a = log[j]!;
      if (a.kind === 'action') {
        action = withoutRefsAndPaths(a.text);
        break;
      }
      if (a.kind === 'result') break;
    }
    const code = e.outcome.errorCode ?? 'FAILED';
    const hint = FAILURE_HINT[code];
    return { ...(action && { action }), code, ...(hint && { hint }) };
  }
  return undefined;
}

export function TaskLastFailure({ task }: { task: Pick<TaskRecord, 'log'> }) {
  const f = lastFailure(task);
  if (!f) return null;
  return (
    <div className="small" data-testid="task-last-failure">
      <span className="muted">Last failure: </span>
      {f.action ? `${f.action} — ` : ''}
      <code>{f.code}</code>
      {f.hint && <span className="muted"> · {f.hint}</span>}
    </div>
  );
}

/** Why the task's build differs from the running one, or undefined. */
export function buildMismatch(task: Pick<TaskRecord, 'build' | 'scope' | 'status'>, build: BuildInfo = BUILD_INFO): string | undefined {
  if (task.build) return task.build !== build.commit ? `Created by build ${task.build.slice(0, 12)}; this build is ${build.commit.slice(0, 12)}.` : undefined;
  if (task.scope === undefined && !isTerminal(task as TaskRecord)) return 'Created by an earlier build.';
  return undefined;
}

export function TaskBuildNotice({ task, build }: { task: Pick<TaskRecord, 'build' | 'scope' | 'status'>; build?: BuildInfo }) {
  const m = buildMismatch(task, build);
  if (!m) return null;
  return (
    <div className="small warning-text" data-testid="task-build-mismatch">
      {m}
    </div>
  );
}

const OBJECTIVE: Record<NonNullable<TaskRecord['report']>['objective']['status'], string> = { met: 'met', not_met: 'not met', unverified: 'unverified', assertion_failed: 'assertion failed' };

const OUTCOME: Record<StepDecision['outcome'], string> = { accepted: 'Accepted', not_accepted: 'Not accepted', asked_owner: 'You were asked' };
const BY: Record<StepDecision['by'], string> = { code: 'the browser’s results', review: 'a second look at the page', owner: 'you' };

/** #538: why each step the model reported as done counts as done, or does not. */
function StepDecisions({ decisions }: { decisions: readonly StepDecision[] }) {
  return (
    <details data-testid="task-decisions">
      <summary>How each step was checked ({decisions.length})</summary>
      <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
        {decisions.map((d, i) => (
          <li key={i}>
            Step {d.stepKey}: {OUTCOME[d.outcome]}, by {BY[d.by]}. {withoutRefsAndPaths(d.reason)}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** The report computed from the task's records (not the model's claim), and a safety violation notice. */
export function TaskReportView({ task }: { task: Pick<TaskRecord, 'report' | 'status' | 'safety' | 'decisions'> }) {
  const r = task.report;
  const violation = task.status === 'safety_violation';
  if (!r && !violation) return null;
  return (
    <>
      {violation && (
        <div className="result-error small" role="alert" data-testid="task-safety-violation">
          Safety violation: an action outside this task's authorization was blocked. Do not rely on this run's result.
          {task.safety?.length ? ` (${task.safety.map((s) => withoutRefsAndPaths(s.detail)).join('; ')})` : ''}
        </div>
      )}
      {r && (
        <div className="small task-report" data-testid="task-report">
          <div>
            <span className="muted">Objective: </span>
            {OBJECTIVE[r.objective.status]}
            {r.objective.detail ? ` — ${withoutRefsAndPaths(r.objective.detail)}` : ''}
          </div>
          <div>
            <span className="muted">Actions: </span>
            {r.actions.executed} executed, {r.actions.verified} verified, {r.actions.failed} failed, {r.actions.refused} refused
          </div>
          <div>
            <span className="muted">Authorization: </span>
            {r.authorization.status === 'within_scope' ? (
              `within scope (${r.authorization.scope})`
            ) : (
              <strong className="result-error">VIOLATION — {withoutRefsAndPaths(r.authorization.detail)}</strong>
            )}
          </div>
          {r.identity !== 'not_checked' && (
            <div>
              <span className="muted">Document: </span>
              {r.identity === 'same_document' ? 'same as at start' : 'changed'}
            </div>
          )}
          {!!task.decisions?.length && <StepDecisions decisions={task.decisions} />}
        </div>
      )}
    </>
  );
}
