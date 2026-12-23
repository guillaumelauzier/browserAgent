/**
 * What a test run hands to the reports (#355), next to its findings.
 *
 * This file is the adapter boundary. The run contracts (#337), project plans
 * (#344) and journey runner (#349) are not merged yet: map their records to
 * {@link RawRunFacts} here when they land. Nothing else in the reports reads
 * a runner's data. Everything here is raw until ./run.ts has redacted it.
 */
export const AREAS = ['journey', 'role', 'device', 'route'] as const;
export type Area = (typeof AREAS)[number];

/** `not-run`: planned, and the run never got to it. `unsupported`: this version cannot test it. */
export const OUTCOMES = ['tested', 'not-run', 'blocked', 'unsupported'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** One planned thing and what became of it. The plan is the whole list, so every count has a denominator. */
export interface CoverageItem {
  readonly area: Area;
  readonly name: string;
  readonly outcome: Outcome;
  /** Required for `blocked` and `unsupported`. */
  readonly reason?: string;
}

export interface RawRunFacts {
  /** Letters, digits, `-` and `_`; `crypto.randomUUID()` fits. */
  id: string;
  /** Milliseconds since the epoch. */
  startedAt: number;
  /** Missing only when a partial run has no known end. */
  endedAt?: number;
  status: 'completed' | 'partial';
  coverage: readonly CoverageItem[];
  /** Names and other customer data that may occur in the texts above. Removed from them and not kept. */
  privateValues?: readonly string[];
}
