/** Results of retests (#357). An entry is added once and never changed. */
import type { Decision, Facts, RetestOutcome } from './outcome';
import { combine, decide, passesNeeded } from './outcome';
import { pinProblems, sameBuild, type Pins } from './pins';

export type ResultSource = 'replay' | 'comparison' | 'owner';
export const SOURCE_LABELS: Record<ResultSource, string> = { replay: 'Replayed', comparison: 'Two saved runs compared', owner: 'Entered by the owner' };

/** The result under one set of conditions. */
export interface ConditionResult extends Decision {
  readonly route: string;
  readonly before: Pins;
  readonly after: Pins;
  readonly passes: number;
  readonly failures: number;
  readonly needed: number;
  readonly confirmed: boolean;
  /** References of the evidence it rests on. */
  readonly evidence: readonly string[];
}
export interface HistoryEntry extends Decision {
  /** Made from what it is about, so saving the same result again adds nothing. */
  readonly id: string;
  readonly projectKey: string;
  readonly fingerprint: string;
  readonly title: string;
  readonly source: ResultSource;
  /** The saved run with the finding, and for a comparison the later one. */
  readonly runId: string;
  readonly afterRunId?: string;
  readonly conditions: readonly ConditionResult[];
  /** When the site was tested, and when this was saved. */
  readonly testedAt: number;
  readonly at: number;
}

/** What earlier retests of this finding say about these conditions. */
export function earlierResults(history: readonly HistoryEntry[], route: string, after: Pins, testedAt: number): Facts['earlier'] {
  const out = { fixed: false, passes: 0, failures: 0 };
  for (const e of history.filter((entry) => entry.testedAt < testedAt))
    for (const c of e.conditions) {
      if (c.route !== route || pinProblems(c.after, after).length) continue;
      if (c.outcome === 'fixed' && !sameBuild(c.after.build, after.build)) out.fixed = true;
      if (!c.confirmed || !sameBuild(c.after.build, after.build)) continue;
      // A failure that was seen counts even when the run was stopped after it.
      out.failures += c.failures;
      if (c.outcome !== 'not-verified') out.passes += c.passes;
    }
  return out;
}

export type Measured = Omit<Facts, 'earlier'> & { route: string; evidence: readonly string[] };
const MAX_REFS = 20;

/** Decides the result of a finding from all its conditions. */
export function judgeFinding(measured: readonly Measured[], leftOut: number, history: readonly HistoryEntry[], testedAt: number): Decision & { conditions: ConditionResult[] } {
  const conditions = measured.map((m): ConditionResult => ({
    ...decide({ ...m, earlier: earlierResults(history, m.route, m.after, testedAt) }),
    route: m.route,
    before: m.before,
    after: m.after,
    passes: m.passes,
    failures: m.failures,
    needed: passesNeeded(m.intermittent),
    confirmed: m.confirmed,
    evidence: m.evidence.slice(0, MAX_REFS),
  }));
  const { outcome, reason } = combine(conditions, leftOut);
  return { outcome, reason, conditions };
}

/** Last tested first. */
export const newestFirst = (a: HistoryEntry, b: HistoryEntry): number => b.testedAt - a.testedAt || b.at - a.at || (a.id < b.id ? -1 : 1);

/** The build that was retested, or undefined when there were several or none. */
export function retestedBuild(e: Pick<HistoryEntry, 'conditions'>): string | undefined {
  const builds = [...new Set(e.conditions.map((c) => c.after.build))];
  return builds.length === 1 && builds[0] ? builds[0] : undefined;
}

/** How the outcome shows on the finding's notes. The others must not read as passed or failed. */
export const NOTE_STATUS: Partial<Record<RetestOutcome, 'passed' | 'failed' | 'blocked'>> = { fixed: 'passed', 'still-failing': 'failed', regression: 'failed', 'not-verified': 'blocked' };
