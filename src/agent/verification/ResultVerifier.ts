import type { ActionResult } from '../../shared/types/results';

export interface StepVerdict {
  satisfied: boolean;
  reason: string;
}

/**
 * Rule-based check of a model's "step_done" claim. The model's evidence is
 * necessary but not sufficient: it must not be contradicted by what the
 * browser actually observed.
 */
export class ResultVerifier {
  verifyStep(evidence: string, stepResults: ActionResult[]): StepVerdict {
    if (evidence.trim().length < 3) return { satisfied: false, reason: 'step_done needs concrete evidence.' };
    const last = stepResults.at(-1);
    if (last && !last.success) {
      return { satisfied: false, reason: `The last action failed (${last.error?.code}). Confirm the step's outcome on the page first.` };
    }
    if (last && last.verification.status === 'failed') {
      return { satisfied: false, reason: `The last action's verification failed: ${last.verification.evidence.join('; ')}.` };
    }
    const sideEffects = stepResults.filter((r) => r.success && ['click', 'type', 'pressKey', 'select', 'check'].includes(r.action.type));
    const lastEffect = sideEffects.at(-1);
    if (lastEffect && lastEffect === last && lastEffect.verification.status === 'no_observable_change') {
      return {
        satisfied: false,
        reason: 'The last action showed no observable change. Look at the page (snapshot or extract_text) to confirm the step really completed.',
      };
    }
    return { satisfied: true, reason: 'evidence not contradicted by action results' };
  }
}
