/**
 * What a retest showed (#357). One pure decision for replays, for two saved
 * runs and for results the owner enters. Everything that is not proven falls
 * to an outcome that nobody can read as a pass.
 */
import { pinProblems, pinText, sameBuild, type Pins } from './pins';
import { PROBLEMS, type Problem } from './runner';

export const OUTCOME_LABELS = {
  fixed: 'Fixed',
  'still-failing': 'Still failing',
  regression: 'Regression',
  flaky: 'Flaky',
  'changed-baseline': 'Changed baseline',
  'unable-to-reproduce': 'Unable to reproduce',
  'not-verified': 'Not verified',
} as const;
export type RetestOutcome = keyof typeof OUTCOME_LABELS;

/** Passing attempts needed in one retest. */
export const PASSES_NEEDED = 2;
/** After an intermittent finding. A problem that shows in half of the attempts slips through once in 32. */
export const PASSES_NEEDED_INTERMITTENT = 5;
export const passesNeeded = (intermittent: boolean): number => (intermittent ? PASSES_NEEDED_INTERMITTENT : PASSES_NEEDED);

export interface Facts {
  before: Pins;
  after: Pins;
  /** The finding failed and passed under the same conditions. */
  intermittent: boolean;
  /** The build was read from the site itself. */
  confirmed: boolean;
  problem?: Problem;
  passes: number;
  failures: number;
  /** Passes without evidence from after the attempt. Not in `passes`. */
  unproven: number;
  /** From earlier retests under the same conditions. */
  earlier: {
    /** It was verified as fixed before this. */
    fixed: boolean;
    /** On the same build as this one. */
    passes: number;
    failures: number;
  };
}
export interface Decision {
  outcome: RetestOutcome;
  /** Made only from fixed sentences and names of conditions. */
  reason: string;
}

export function decide(f: Facts): Decision {
  const unverified = (p: Problem): Decision => ({ outcome: 'not-verified', reason: PROBLEMS[p] });
  if (f.problem) return unverified(f.problem);
  const changed = pinProblems(f.before, f.after);
  if (changed.length) return { outcome: 'changed-baseline', reason: pinText(changed) };
  if (!f.confirmed) return unverified('wrong-build');
  if (f.passes + f.failures + f.unproven === 0) return unverified('not-run');
  const original = sameBuild(f.before.build, f.after.build);
  if (f.failures + f.earlier.failures > 0 && f.passes + f.unproven + f.earlier.passes > 0) return { outcome: 'flaky', reason: 'It failed and passed on the same build under the same conditions.' };
  if (f.failures > 0) {
    if (original) return { outcome: 'still-failing', reason: 'It fails on the build it was found on.' };
    return f.earlier.fixed ? { outcome: 'regression', reason: 'An earlier retest passed, and it fails again on this build.' } : { outcome: 'still-failing', reason: 'It failed in every attempt.' };
  }
  if (f.unproven > 0) return unverified('no-evidence');
  if (f.passes < passesNeeded(f.intermittent)) return unverified('too-few');
  return original ? { outcome: 'unable-to-reproduce', reason: 'It does not fail on the build it was found on.' } : { outcome: 'fixed', reason: 'It passed in every attempt.' };
}

/** From the one that weighs most. Only when all conditions are fixed is the finding fixed. */
const WEIGHT: readonly RetestOutcome[] = ['regression', 'still-failing', 'flaky', 'not-verified', 'changed-baseline', 'unable-to-reproduce', 'fixed'];

/** The outcome of a finding from those of its conditions. `leftOut` are the ones that were not replayed. */
export function combine(decisions: readonly Decision[], leftOut = 0): Decision {
  const all: Decision[] = leftOut || !decisions.length ? [...decisions, { outcome: 'not-verified', reason: PROBLEMS[leftOut ? 'left-out' : 'not-run'] }] : [...decisions];
  return all.reduce((worst, d) => (WEIGHT.indexOf(d.outcome) < WEIGHT.indexOf(worst.outcome) ? d : worst));
}
