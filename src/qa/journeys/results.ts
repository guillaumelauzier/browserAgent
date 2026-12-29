/** Journey results as the check results every QA check returns (#354 turns them into findings, #337 records them). */
import type { QaCheckResult, QaOutcome } from '../types';
import { clean, describeJourneyCheck, evaluate, type JourneyView } from './checks';
import type { JourneyCheck, JourneyReport, JourneyStepReport } from './types';

/** A reading of the page and when it was taken. */
export interface Reading {
  at: number;
  view: JourneyView;
  before: ReadonlyMap<string, number>;
}

const OF = { met: 'pass', unmet: 'fail', unknown: 'uncertain' } as const;

/** A step without its checks filled in: a step that never got as far as an action has no attempts. */
export type StepDraft = Omit<JourneyStepReport, 'checks'>;

export const DIALOG_GOAL = 'a dialog that opens takes the keyboard focus';
export const dialogFound = (d: NonNullable<JourneyStepReport['dialog']>): string => clean(`the dialog${d.name ? ` "${d.name}"` : ''} ${d.focused ? 'took the focus' : 'opened, but the focus stayed outside it, so keyboard and screen reader users are left on the page behind it'}`);

/** The checks of one step: its result, each expected state on the last reading, and the passing states. */
export function withChecks(journeyId: string, s: StepDraft, expect: readonly JourneyCheck[], reading: Reading | undefined, at: number): JourneyStepReport {
  const id = `journey.${journeyId}.${s.phase === 'steps' ? `step.${s.id}` : s.phase === 'teardown' ? `teardown.${s.id}` : s.id}`;
  const checks: QaCheckResult[] = [
    {
      checkId: id,
      outcome: s.outcome,
      // Without a defined end state only a person can judge the goal.
      method: s.phase === 'goal' && !expect.length ? 'manual' : 'programmatic',
      message: s.outcome === 'pass' ? `${s.title}: done${expect.length ? ', and the expected state was seen' : ''}.` : `${s.title}: ${s.actual ?? s.outcome}.`,
      ...(s.expected !== undefined && { expected: s.expected }),
      ...(s.actual !== undefined && { actual: s.actual }),
      observedAt: reading?.at ?? at,
    },
    ...expect.map((c, i): QaCheckResult => {
      const expected = describeJourneyCheck(c);
      const v = reading && evaluate([c], reading.view, reading.before);
      const actual = !v ? 'not read: the step did not get that far' : v.state === 'met' ? 'as expected' : v.actual;
      return { checkId: `${id}.expect.${i + 1}`, outcome: v ? OF[v.state] : 'untested', method: 'programmatic', message: `${s.title}: expected that ${expected}; ${actual}.`, expected, actual, observedAt: reading?.at ?? at };
    }),
    ...(s.dialog
      ? [{
          checkId: `${id}.dialog-focus`,
          outcome: s.dialog.focused ? ('pass' as const) : ('fail' as const),
          method: 'programmatic' as const,
          criterion: 'WCAG 2.2 SC 2.4.3',
          message: `${s.title}: ${dialogFound(s.dialog)}.`,
          expected: DIALOG_GOAL,
          observedAt: reading?.at ?? at,
        }]
      : []),
    ...(s.observed ?? []).map((o, i): QaCheckResult => ({
      checkId: `${id}.during.${i + 1}`,
      outcome: o.seen ? 'pass' : 'untested',
      method: 'programmatic',
      message: o.seen ? `${s.title}: on the way, ${o.expected}.` : `${s.title}: this passing state was not observed. It may have been too short to see, so this is no failure.`,
      expected: o.expected,
      observedAt: reading?.at ?? at,
    })),
  ];
  return { ...s, checks };
}

export function toCheckResults(r: JourneyReport, at: number): QaCheckResult[] {
  const id = (s: string) => `journey.${r.journeyId}.${s}`;
  const teardown: QaOutcome = r.teardown.state === 'done' ? 'pass' : r.teardown.state === 'failed' ? 'fail' : 'untested';
  const steps = r.steps.flatMap((s) => s.checks);
  return [
    { checkId: id('goal-reached'), outcome: r.outcome, method: steps.some((c) => c.method === 'manual') ? 'manual' : 'programmatic', message: r.summary, expected: r.goal, observedAt: at },
    ...steps,
    ...r.teardown.steps.flatMap((s) => s.checks),
    ...(r.teardown.state === 'not_needed' ? [] : [{ checkId: id('teardown'), outcome: teardown, method: 'programmatic' as const, message: r.teardown.message, observedAt: at }]),
  ];
}
