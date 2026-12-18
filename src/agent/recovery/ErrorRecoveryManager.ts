import type { ActionResult } from '../../shared/types/results';
import type { RecoveryDecision } from '../types';
import { isIdempotent } from '../tools/browserTools';

export interface RecoveryState {
  /** Attempts of this exact action so far (1 = first try). */
  attempt: number;
  /** Consecutive failed decisions within the current step. */
  consecutiveFailures: number;
}

const TRANSIENT = new Set(['TIMEOUT', 'CONTENT_SCRIPT_UNAVAILABLE', 'TARGET_OCCLUDED', 'TARGET_NOT_INTERACTABLE']);
const MAX_RETRIES = 2;
const MAX_CONSECUTIVE_FAILURES = 4;

/**
 * Decides what to do after an action result. Principles:
 * - only idempotent actions are retried automatically;
 * - targeting problems go back to the model with a fresh snapshot;
 * - permission and policy problems go to the user (or the model must change approach);
 * - repeated failure escalates to the user instead of looping.
 */
export class ErrorRecoveryManager {
  decide(result: ActionResult, state: RecoveryState): RecoveryDecision | null {
    if (result.success) {
      if (result.verification.status === 'no_observable_change' && !isIdempotent(result.action)) {
        return { kind: 'reselect', note: 'The previous action ran but nothing visibly changed. Do NOT blindly repeat it; inspect the page first.' };
      }
      return null;
    }
    const code = result.error?.code ?? 'INTERNAL';
    if (state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      return { kind: 'ask_user', question: `I keep failing on this step (last error: ${result.error?.message ?? code}). How should I proceed?` };
    }
    switch (code) {
      case 'PERMISSION_REQUIRED': {
        const url = (result.error?.details?.url as string | undefined) ?? 'this site';
        return { kind: 'ask_user', question: `I need access to ${url}. Grant it with "Allow" at the top of the panel, then answer "done" to continue.` };
      }
      case 'RESTRICTED_PAGE':
        return { kind: 'reselect', note: 'The current page cannot be automated (browser-internal page). Navigate to a website.' };
      case 'POLICY_BLOCKED':
        return { kind: 'reselect', note: `That action is blocked by policy: ${result.error?.message}. Choose a different approach or ask the user.` };
      case 'APPROVAL_REJECTED':
        return { kind: 'ask_user', question: 'You rejected that action. How would you like me to continue with this step?' };
      case 'APPROVAL_STALE':
        return { kind: 'reselect', note: `The approved action was not performed: ${result.error?.message} Look at the current page and propose the action again if it is still needed.` };
      case 'TARGET_NOT_FOUND':
      case 'STALE_REF':
      case 'AMBIGUOUS_TARGET':
      case 'INVALID_ACTION':
        return { kind: 'reselect', note: `Previous action failed: ${result.error?.message}. Use refs from the current snapshot.` };
      case 'TAB_NOT_FOUND':
        return { kind: 'reselect', note: 'The tab no longer exists. List tabs or open a new one.' };
      default:
        if ((TRANSIENT.has(code) || result.error?.retryable) && isIdempotent(result.action) && state.attempt <= MAX_RETRIES) {
          return { kind: 'retry', delayMs: 400 * state.attempt };
        }
        return { kind: 'reselect', note: `Previous action failed (${code}): ${result.error?.message}.` };
    }
  }
}
