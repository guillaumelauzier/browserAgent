/**
 * Groups redacted observations into findings (#354). Observations and priority
 * changes are the record; findings are always derived from them, so grouping
 * again after a new run gives the same finding with the new occurrences.
 */
import { CONFIDENCES, REACHES, SEVERITIES, type Confidence, type Reach } from './contract';
import { fingerprintOf, identityText } from './fingerprint';
import { prioritize, type Priority } from './priority';
import { WITHHELD_REASONS, isRedacted, sealDerived, type ObservationData, type Redacted, type RedactedObservation, type RedactedOverride } from './redact';

/**
 * `confirmed`: failed every time a definite check ran. `intermittent`: failed
 * and passed under the same conditions. `hypothesis`: judged by a rule of
 * thumb or an opinion. `untested`: the check did not run.
 */
export type FindingState = 'confirmed' | 'intermittent' | 'hypothesis' | 'untested';

export interface FindingData {
  readonly fingerprint: string;
  readonly projectKey: string;
  readonly component: string;
  readonly rule: string;
  readonly failureCondition: string;
  readonly title: string;
  readonly state: FindingState;
  /** Why it has this state, in words. */
  readonly stateReason: string;
  readonly expected: string;
  readonly actual: string;
  readonly steps: readonly string[];
  readonly workaround?: string;
  readonly acceptanceTest: string;
  readonly severity: ObservationData['severity'];
  readonly impact: ObservationData['impact'];
  readonly reach: Reach;
  readonly confidence: Confidence;
  readonly priority: Priority;
  /** Failures and attempts of the observations that decided the state. */
  readonly frequency: { readonly failures: number; readonly attempts: number };
  readonly builds: readonly string[];
  readonly routes: readonly string[];
  readonly viewports: readonly string[];
  readonly userStates: readonly string[];
  readonly audiences: readonly string[];
  /** Why some evidence is missing; empty when nothing was withheld. */
  readonly withheldEvidence: readonly string[];
  /** Every observation of this check, passes included, oldest first. */
  readonly occurrences: readonly RedactedObservation[];
}
export type RedactedFinding = Redacted<FindingData>;

export interface SnapshotData {
  readonly observations: readonly RedactedObservation[];
  readonly overrides: readonly RedactedOverride[];
  /** Confirmed and intermittent, most urgent first. */
  readonly defects: readonly RedactedFinding[];
  /** Speculative and subjective. Never mixed with defects. */
  readonly hypotheses: readonly RedactedFinding[];
  readonly untested: readonly RedactedFinding[];
}
export type FindingSnapshot = Redacted<SnapshotData>;

export const observationKey = (o: Pick<ObservationData, 'runId' | 'id'>): string => `${o.runId}/${o.id}`;

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byAge = (a: ObservationData, b: ObservationData) => a.observedAt - b.observedAt || byText(observationKey(a), observationKey(b)) || byText(JSON.stringify(a), JSON.stringify(b));
const distinct = (xs: readonly string[]) => [...new Set(xs)].sort(byText);
const viewportText = (o: ObservationData) => `${o.viewport.width}x${o.viewport.height}`;
/** The first of `order` that occurs in `xs`. */
const highest = <T extends string>(order: readonly T[], xs: readonly T[]): T => order.find((x) => xs.includes(x))!;

/** Observations made under the same conditions, where a mix of pass and fail means flaky. */
export const observationCondition = (o: ObservationData): string => JSON.stringify([
  o.build, o.route, viewportText(o), o.userState, o.locale ?? '', o.audience.label,
  o.journey?.id, o.journey?.version, o.journey?.digest, o.journey?.step,
]);

/** The state, and the observations it rests on; undefined when the check ran and never failed. */
function judge(group: readonly RedactedObservation[]): { state: FindingState; reason: string; deciding: readonly RedactedObservation[] } | undefined {
  const observed = group.filter((o) => o.basis === 'observed' && o.attempts > 0);
  if (observed.some((o) => o.failures > 0)) {
    const totals = new Map<string, { failures: number; attempts: number }>();
    for (const o of observed) {
      const key = observationCondition(o);
      const t = totals.get(key) ?? { failures: 0, attempts: 0 };
      totals.set(key, { failures: t.failures + o.failures, attempts: t.attempts + o.attempts });
    }
    const flaky = [...totals.values()].some((t) => t.failures > 0 && t.failures < t.attempts);
    return flaky
      ? { state: 'intermittent', reason: 'It both failed and passed under the same conditions.', deciding: observed }
      : { state: 'confirmed', reason: 'It failed every time under the conditions where it fails.', deciding: observed };
  }
  const judged = group.filter((o) => o.basis !== 'observed' && o.failures > 0);
  if (judged.length) {
    const opinion = judged.every((o) => o.basis === 'opinion');
    return { state: 'hypothesis', reason: opinion ? 'It is a reviewer’s or model’s opinion, not a measured failure.' : 'It comes from a rule of thumb, not a definite check.', deciding: judged };
  }
  if (group.some((o) => o.attempts > 0)) return undefined;
  return { state: 'untested', reason: 'The check did not run.', deciding: group };
}

function buildFinding(fingerprint: string, group: readonly RedactedObservation[], override: RedactedOverride | undefined): RedactedFinding | undefined {
  const judged = judge(group);
  if (!judged) return undefined;
  const { state, deciding } = judged;
  const failing = state === 'untested' ? deciding : deciding.filter((o) => o.failures > 0);
  // The most severe failure, then the oldest, stands for the finding.
  const level = highest(SEVERITIES, failing.map((o) => o.severity.level));
  const main = failing.find((o) => o.severity.level === level)!;
  const impact = { blocksCriticalPath: failing.some((o) => o.impact.blocksCriticalPath), accessibilityBarrier: failing.some((o) => o.impact.accessibilityBarrier) };
  const reach = highest(REACHES, failing.map((o) => o.audience.reach));
  const speculative = state === 'hypothesis' || state === 'untested';
  const stated = highest(CONFIDENCES, failing.map((o) => o.confidence));
  const workaround = main.workaround ?? failing.find((o) => o.workaround)?.workaround;
  return sealDerived<FindingData>(
    {
      fingerprint,
      projectKey: main.projectKey,
      component: main.component,
      rule: main.rule,
      failureCondition: main.failureCondition,
      title: main.title,
      state,
      stateReason: judged.reason,
      expected: main.expected,
      actual: main.actual,
      steps: main.steps,
      ...(workaround ? { workaround } : {}),
      acceptanceTest: main.acceptanceTest,
      severity: main.severity,
      impact,
      reach,
      confidence: state === 'untested' ? 'low' : speculative && stated === 'high' ? 'medium' : stated,
      priority: prioritize({ severity: level, reach, impact, speculative }, override),
      frequency: { failures: deciding.reduce((n, o) => n + o.failures, 0), attempts: deciding.reduce((n, o) => n + o.attempts, 0) },
      builds: distinct(failing.map((o) => o.build)),
      routes: distinct(failing.map((o) => o.route)),
      viewports: distinct(failing.map(viewportText)),
      userStates: distinct(failing.map((o) => o.userState)),
      audiences: distinct(failing.map((o) => o.audience.label)),
      withheldEvidence: distinct(group.flatMap((o) => o.evidence.flatMap((e) => (e.kind === 'withheld' ? [WITHHELD_REASONS[e.reason]] : [])))),
      occurrences: group,
    },
    override ? [...group, override] : group,
  );
}

const urgency = (a: FindingData, b: FindingData) =>
  byText(a.priority.level, b.priority.level) || byText(a.state, b.state) || b.priority.calculated.points - a.priority.calculated.points || byText(a.fingerprint, b.fingerprint);

/**
 * Builds the immutable snapshot that reports and issue drafts read. The order
 * of the inputs does not matter. An observation given twice counts once; of two
 * versions with the same run and ID, the later one is used.
 */
export async function buildSnapshot(observations: readonly RedactedObservation[], overrides: readonly RedactedOverride[] = []): Promise<FindingSnapshot> {
  if (![...observations, ...overrides].every(isRedacted)) throw new Error('A finding can only be built from redacted observations.');
  const latest = new Map<string, RedactedObservation>();
  for (const o of [...observations].sort(byAge)) latest.set(observationKey(o), o);
  const kept = [...latest.values()].sort(byAge);
  if (new Set(kept.map((o) => o.projectKey)).size > 1) throw new Error('A snapshot holds one project; these observations come from several.');

  const groups = new Map<string, RedactedObservation[]>();
  for (const o of kept) {
    const key = identityText(o);
    const group = groups.get(key);
    if (group) group.push(o);
    else groups.set(key, [o]);
  }
  const changes = [...overrides].sort((a, b) => a.at - b.at || byText(JSON.stringify(a), JSON.stringify(b)));
  const newest = new Map(changes.map((c) => [c.fingerprint, c]));
  const findings = (
    await Promise.all(
      [...groups.values()].map(async (group) => {
        const fingerprint = await fingerprintOf(group[0]!);
        return buildFinding(fingerprint, group, newest.get(fingerprint));
      }),
    )
  )
    .filter((f) => f !== undefined)
    .sort(urgency);
  return sealDerived<SnapshotData>(
    {
      observations: kept,
      overrides: changes,
      defects: findings.filter((f) => f.state === 'confirmed' || f.state === 'intermittent'),
      hypotheses: findings.filter((f) => f.state === 'hypothesis'),
      untested: findings.filter((f) => f.state === 'untested'),
    },
    [...kept, ...changes, ...findings],
  );
}
