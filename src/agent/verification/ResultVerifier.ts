import type { ActionResult } from '../../shared/types/results';
import { criterionMet, stepCriterion } from './stepCriterion';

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
  /**
   * `visual`: the evidence is what the model saw in a screenshot taken after
   * the step's last action (phase 4.4). It may stand in for an action that
   * showed no observable change (a slow animation, a canvas), never for one
   * that failed.
   */
  verifyStep(evidence: string, stepResults: ActionResult[], opts: { visual?: boolean } = {}): StepVerdict {
    if (evidence.trim().length < 3) return { satisfied: false, reason: 'step_done needs concrete evidence.' };
    const last = stepResults.at(-1);
    if (last && !last.success) {
      return { satisfied: false, reason: `The last action failed (${last.error?.code}). Confirm the step's outcome on the page first.` };
    }
    if (last && last.verification.status === 'failed') {
      return { satisfied: false, reason: `The last action's verification failed: ${last.verification.evidence.join('; ')}.` };
    }
    const sideEffects = stepResults.filter((r) => r.success && ['click', 'clickAt', 'type', 'pressKey', 'select', 'check'].includes(r.action.type));
    const lastEffect = sideEffects.at(-1);
    if (lastEffect && lastEffect === last && lastEffect.verification.status === 'no_observable_change') {
      if (opts.visual) return { satisfied: true, reason: 'confirmed on a screenshot taken after the action (visual check)' };
      return {
        satisfied: false,
        reason: 'The last action showed no observable change. Look at the page (snapshot, extract_text, or look_at_page and then step_done with from_screenshot) to confirm the step really completed.',
      };
    }
    return { satisfied: true, reason: 'evidence not contradicted by action results' };
  }

  /**
   * PERF-09 (#174): completion of an `act` step in code, with no `step_done`
   * decision. The evidence line when the step has a machine-checkable criterion
   * (see stepCriterion.ts) that its verified results meet; undefined otherwise,
   * and the model decides as before.
   */
  completesStep(description: string, stepResults: readonly ActionResult[]): string | undefined {
    const c = stepCriterion(description);
    return c ? criterionMet(c, stepResults) : undefined;
  }
}
