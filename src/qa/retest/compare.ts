/** Two saved runs of a project, finding by finding (#357). A check that is missing in the later run proves nothing. */
import { AgentError } from '../../shared/types/results';
import { identityText } from '../findings/fingerprint';
import type { RedactedObservation } from '../findings/redact';
import type { QaRun } from '../report/run';
import type { Decision } from './outcome';
import { judgeFinding, type ConditionResult, type HistoryEntry, type Measured } from './history';
import { isKnownBuild, pinProblems, pinsOf, sameBuild, type RunConditions } from './pins';
import type { Problem, ReplayItem } from './runner';
import { failingItems } from './selection';

export interface ComparedRun {
  run: QaRun;
  conditions?: RunConditions;
}
export interface ComparisonRow extends Decision {
  fingerprint: string;
  title: string;
  conditions: ConditionResult[];
  testedAt: number;
}
export interface Comparison {
  before: string;
  after: string;
  projectKey: string;
  rows: ComparisonRow[];
  /** Defects of the later run that the earlier one does not have. */
  added: { fingerprint: string; title: string }[];
}

/** The project of a run; undefined when it holds no observation. */
export const projectOf = (run: QaRun): string | undefined => run.snapshot.observations[0]?.projectKey;

function measure(item: ReplayItem, seen: readonly RedactedObservation[], { run, conditions }: ComparedRun): Measured {
  const here = seen.filter((o) => o.route === item.route).map((o) => ({ o, differs: pinProblems(item.before, pinsOf(o, conditions)).length }));
  // Without the same conditions, the nearest ones tell what differs.
  const least = Math.min(...here.map((h) => h.differs));
  const found = here.filter((h) => h.differs === least).map((h) => h.o);
  const pins = found[0] ? pinsOf(found[0], conditions) : item.before;
  const build = found.reduce((longest, o) => o.build.length > longest.length ? o.build : longest, '');
  const oneBuild = isKnownBuild(build) && found.every((o) => sameBuild(build, o.build));
  const route = run.facts.coverage.find((c) => c.area === 'route' && c.name === item.route && c.outcome !== 'tested');
  const problem: Problem | undefined = run.leftOut > 0 ? 'records-missing' : route ? 'path-blocked' : found.some((o) => o.attempts > 0) ? undefined : 'not-run';
  const kept = (o: RedactedObservation) => o.evidence.filter((e) => e.kind !== 'withheld');
  const sum = (of: (o: RedactedObservation) => number) => found.reduce((n, o) => n + of(o), 0);
  const passed = (o: RedactedObservation) => o.attempts - o.failures;
  return {
    route: item.route,
    before: item.before,
    after: { ...pins, build: oneBuild ? build : '' },
    intermittent: item.intermittent,
    confirmed: conditions?.buildConfirmed === true,
    ...(problem && { problem }),
    passes: sum((o) => (kept(o).length ? passed(o) : 0)),
    unproven: sum((o) => (kept(o).length ? 0 : passed(o))),
    failures: sum((o) => o.failures),
    evidence: found.flatMap((o) => kept(o).map((e) => `${o.runId}/${o.id}/${'ref' in e ? e.ref : ''}`)),
  };
}

export function compareRuns(before: ComparedRun, after: ComparedRun, history: readonly HistoryEntry[]): Comparison {
  const projectKey = projectOf(before.run);
  if (!projectKey || projectOf(after.run) !== projectKey) throw new AgentError('INVALID_ACTION', 'Choose two runs of the same project.', false);
  const { defects } = before.run.snapshot;
  const failedAt = Math.max(0, ...defects.flatMap((f) => f.occurrences.map((o) => o.observedAt)));
  const { startedAt } = after.run.facts;
  if (startedAt <= Math.max(before.run.facts.startedAt, failedAt)) throw new AgentError('INVALID_ACTION', 'The second run must have been tested after the first one.', false);
  // Snapshots may hold observations of other runs. A timestamp alone cannot attribute a result to this run.
  const later = after.run.snapshot.observations.filter((o) => o.basis === 'observed' && o.runId === after.run.facts.id &&
    ((o.observedAt >= startedAt && o.observedAt <= (after.run.facts.endedAt ?? Infinity)) || o.failures > 0));
  const known = new Set(defects.map((f) => f.fingerprint));
  return {
    before: before.run.facts.id,
    after: after.run.facts.id,
    projectKey,
    rows: defects.map((f): ComparisonRow => {
      const key = identityText(f);
      const seen = later.filter((o) => identityText(o) === key);
      const testedAt = Math.max(startedAt, ...seen.map((o) => o.observedAt));
      const measured = failingItems(f, before.conditions).map((item) => measure(item, seen, after));
      return { fingerprint: f.fingerprint, title: f.title, testedAt, ...judgeFinding(measured, 0, history.filter((h) => h.projectKey === projectKey && h.fingerprint === f.fingerprint && h.afterRunId !== after.run.facts.id), testedAt) };
    }),
    added: after.run.snapshot.defects.filter((f) => !known.has(f.fingerprint) &&
      f.occurrences.some((o) => o.runId === after.run.facts.id && o.basis === 'observed' && o.failures > 0))
      .map(({ fingerprint, title }) => ({ fingerprint, title })),
  };
}
