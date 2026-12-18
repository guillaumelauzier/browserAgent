import type { ActionResult } from '../../shared/types/results';
import type { RecoveryDecision } from '../types';
import { RecoverySupervisor } from './RecoverySupervisor';

export interface RecoveryState {
  /** Attempts of this exact action so far (1 = first try). */
  attempt: number;
  /** Consecutive failed decisions within the current step. */
  consecutiveFailures: number;
}

/**
 * Stateless view of the recovery rules for one result (kept for callers that
 * do not track replans). The policy itself lives in RecoverySupervisor and the
 * failure taxonomy; the agent orchestrator uses the supervisor directly.
 */
export class ErrorRecoveryManager {
  private readonly supervisor = new RecoverySupervisor();

  decide(result: ActionResult, state: RecoveryState): RecoveryDecision | null {
    return this.supervisor.afterResult(result, { stepKey: '', attempt: state.attempt, consecutiveFailures: state.consecutiveFailures, stepReplans: 0 }).decision;
  }
}
