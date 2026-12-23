/**
 * Priority of a finding (#354): a fixed sum over severity, reach and impact,
 * with the reasons in words. A reviewer can replace the result; the calculated
 * one stays next to it.
 */
import type { Reach, Severity } from './contract';
import type { ObservationData, OverrideData, PriorityLevel } from './redact';

export interface Priority {
  /** What to use: the reviewer's level when there is one. */
  readonly level: PriorityLevel;
  readonly explanation: string;
  readonly calculated: { readonly level: PriorityLevel; readonly points: number; readonly explanation: string };
  /** The reviewer's change, with their reason. */
  readonly override?: OverrideData;
}

export interface PriorityInput {
  severity: Severity;
  reach: Reach;
  impact: ObservationData['impact'];
  /** Not established by a check: a hypothesis, or a check that has not run. */
  speculative: boolean;
}

const SEVERITY_POINTS: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1 };
const REACH_POINTS: Record<Reach, number> = { all: 1, most: 1, some: 0, unknown: 0, few: -1 };
const REACH_WORDS: Record<Reach, string> = {
  all: 'affects everyone in the audience',
  most: 'affects most of the audience',
  some: 'affects some of the audience',
  few: 'affects few people',
  unknown: 'reach is unknown',
};
/** The highest level something unproven can have. */
const SPECULATIVE_LIMIT: PriorityLevel = 'P2';

const levelFor = (points: number): PriorityLevel => (points >= 6 ? 'P0' : points >= 4 ? 'P1' : points >= 2 ? 'P2' : 'P3');
/** Levels sort as text: P0 before P3. */
const limit = (level: PriorityLevel, speculative: boolean): PriorityLevel => (speculative && level < SPECULATIVE_LIMIT ? SPECULATIVE_LIMIT : level);

export function prioritize(i: PriorityInput, override?: OverrideData): Priority {
  const reasons = [`${i.severity} severity`];
  let points = SEVERITY_POINTS[i.severity] + REACH_POINTS[i.reach];
  if (i.impact.blocksCriticalPath) {
    points += 2;
    reasons.push('blocks a critical path');
  }
  if (i.impact.accessibilityBarrier) {
    points += 2;
    reasons.push('is an accessibility barrier');
  }
  reasons.push(REACH_WORDS[i.reach]);
  const level = limit(levelFor(points), i.speculative);
  if (level !== levelFor(points)) reasons.push(`limited to ${SPECULATIVE_LIMIT} because it is not established`);
  const calculated = { level, points, explanation: `${level}: ${reasons.join(', ')}.` };
  if (!override) return { level, explanation: calculated.explanation, calculated };

  const chosen = limit(override.to, i.speculative);
  const held = chosen === override.to ? '' : ` Held at ${chosen} because the finding is not established.`;
  return { level: chosen, explanation: `${override.to}, set by a reviewer.${held} Calculated ${calculated.explanation}`, calculated, override };
}
