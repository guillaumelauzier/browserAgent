/**
 * The one reading of a run that every format and the side panel show (#355).
 * Filtering and counting happen here only, so two formats cannot disagree.
 * The result is plain data and still holds untrusted text: escape it.
 */
import { SEVERITIES, type Severity } from '../findings/contract';
import { observationCondition, observationKey, type FindingState, type RedactedFinding } from '../findings/group';
import { WITHHELD_REASONS, type ObservationData, type PriorityLevel, type WithheldReason } from '../findings/redact';
import type { Annotation, RetestStatus } from './annotations';
import { AREAS, type Area, type CoverageItem, type Outcome } from './contract';
import { isSealed } from './guard';
import { isRun, type QaRun } from './run';

export const STATES = ['confirmed', 'intermittent', 'hypothesis', 'untested'] as const satisfies readonly FindingState[];

export const STATE_LABELS: Record<FindingState, string> = { confirmed: 'Confirmed', intermittent: 'Intermittent', hypothesis: 'Hypothesis', untested: 'Untested check' };
export const RETEST_LABELS: Record<RetestStatus, string> = { 'not-retested': 'Not retested', passed: 'Passed', failed: 'Failed', blocked: 'Blocked' };
export const AREA_LABELS: Record<Area, string> = { journey: 'Journeys', role: 'Roles', device: 'Devices', route: 'Routes' };
export const OUTCOME_LABELS: Record<Outcome, string> = { tested: 'Tested', 'not-run': 'Not run', blocked: 'Blocked', unsupported: 'Not supported' };

/** A finding is shown when one of its failures has all the given values. */
export interface ReportFilter {
  severity?: Severity;
  audience?: string;
  route?: string;
  /** Width x height, as in `390x844`. */
  device?: string;
  state?: FindingState;
}
export const FILTER_LABELS: Record<keyof ReportFilter, string> = { severity: 'Severity', audience: 'Audience', route: 'Route', device: 'Device', state: 'Finding class' };

/** Every number a format shows, with the words it uses for it. */
export const COUNT_LABELS = {
  findings: 'Findings',
  confirmed: 'Confirmed',
  intermittent: 'Intermittent',
  hypothesis: 'Hypotheses',
  untested: 'Untested checks',
  critical: 'Critical severity',
  high: 'High severity',
  medium: 'Medium severity',
  low: 'Low severity',
  P0: 'Priority P0',
  P1: 'Priority P1',
  P2: 'Priority P2',
  P3: 'Priority P3',
  blockers: 'Defects that block a critical path',
  barriers: 'Defects that are an accessibility barrier',
  widespread: 'Defects that affect most or all of the audience',
  repeats: 'Repeated observations merged into a finding',
  'not-retested': 'Not retested',
  passed: 'Retest passed',
  failed: 'Retest failed',
  blocked: 'Retest blocked',
} as const;
export type CountKey = keyof typeof COUNT_LABELS;
export type Counts = Record<CountKey, number>;

export interface EvidenceView {
  /** `run/observation/reference`; names the evidence in every format. */
  ref: string;
  text: string;
  /** The reference is to a masked image, which the report does not contain. */
  image?: { maskedRegions: number };
}
export interface OccurrenceView {
  ref: string;
  build: string;
  route: string;
  device: string;
  userState: string;
  locale?: string;
  failures: number;
  attempts: number;
  at: number;
  evidence: EvidenceView[];
  withheld: string[];
}
export interface FindingView extends Pick<RedactedFinding, 'fingerprint' | 'title' | 'state' | 'stateReason' | 'component' | 'rule' | 'failureCondition' | 'expected' | 'actual' | 'steps' | 'workaround' | 'severity' | 'impact' | 'reach' | 'confidence' | 'frequency' | 'builds' | 'routes' | 'userStates' | 'audiences'> {
  priority: PriorityLevel;
  priorityReason: string;
  devices: string[];
  owner?: string;
  criteria: readonly string[];
  suggestion?: { readonly before: string; readonly after: string };
  retest: { status: RetestStatus; note?: string; at?: number };
  /** At most {@link MAX_OCCURRENCES}, failures first. */
  occurrences: OccurrenceView[];
  occurrencesNotShown: number;
}
export interface CoverageView {
  area: Area;
  planned: number;
  counts: Record<Outcome, number>;
}
export interface ReportView {
  runId: string;
  complete: boolean;
  /** Why the run is not complete, in words. */
  incompleteBecause: string[];
  startedAt: number;
  endedAt?: number;
  coverage: CoverageView[];
  /** Planned, supported and not tested: each one makes the run incomplete. */
  gaps: CoverageItem[];
  /** What this version cannot test. Never counted as tested, and no sign that the run stopped early. */
  notSupported: CoverageItem[];
  /** Passing observations in the run, including passes of checks that also failed. */
  passedObservations: number;
  /** Only the parts in use. */
  filter: ReportFilter;
  /** Before and after the filter. */
  totals: Counts;
  shown: Counts;
  /** Most urgent first: defects, then hypotheses, then untested checks. */
  findings: FindingView[];
  /** Fingerprints, most urgent first. */
  blockers: string[];
  topFixes: string[];
  options: { severity: Severity[]; audience: string[]; route: string[]; device: { value: string; label: string }[]; state: FindingState[] };
}

export const MAX_OCCURRENCES = 10;
const MAX_TOP_FIXES = 5;

const isDefect = (f: Pick<RedactedFinding, 'state'>) => f.state === 'confirmed' || f.state === 'intermittent';
const sizeOf = (o: ObservationData) => `${o.viewport.width}x${o.viewport.height}`;
const deviceOf = (o: ObservationData) => (o.viewport.name ? `${sizeOf(o)} (${o.viewport.name})` : sizeOf(o));
const distinct = (xs: readonly string[]) => [...new Set(xs)].sort();
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The observations that made it a finding, as opposed to passes of the same check. */
function failing(f: RedactedFinding) {
  return f.occurrences.filter((o) => (f.state === 'untested' ? true : o.failures > 0 && (isDefect(f) ? o.basis === 'observed' : true)));
}

function matches(f: RedactedFinding, by: ReportFilter): boolean {
  if (by.state && f.state !== by.state) return false;
  if (by.severity && f.severity.level !== by.severity) return false;
  return failing(f).some((o) => inLocation(o, by));
}

const inLocation = (o: ObservationData, by: ReportFilter): boolean =>
  (!by.audience || o.audience.label === by.audience) && (!by.route || o.route === by.route) && (!by.device || sizeOf(o) === by.device);

function retestOf(f: RedactedFinding, a: Annotation | undefined): FindingView['retest'] {
  if (!a?.retest) return { status: 'not-retested' };
  // A pass says nothing about a failure seen after it.
  if (a.retest.status === 'passed' && isDefect(f) && failing(f).some((o) => o.observedAt > a.retest!.at)) return { status: 'failed', note: 'It passed a retest and was seen failing again later.', at: Math.max(...failing(f).map((o) => o.observedAt)) };
  return { ...a.retest };
}

function occurrence(o: ObservationData): OccurrenceView {
  const key = observationKey(o);
  const evidence: EvidenceView[] = [];
  const withheld: WithheldReason[] = [];
  for (const e of o.evidence) {
    if (e.kind === 'withheld') withheld.push(e.reason);
    else if (e.kind === 'text') evidence.push({ ref: `${key}/${e.ref}`, text: e.text });
    else evidence.push({ ref: `${key}/${e.ref}`, text: e.note, image: { maskedRegions: e.maskedRegions } });
  }
  return {
    ref: key,
    build: o.build,
    route: o.route,
    device: deviceOf(o),
    userState: o.userState,
    ...(o.locale ? { locale: o.locale } : {}),
    failures: o.failures,
    attempts: o.attempts,
    at: o.observedAt,
    evidence,
    withheld: withheld.map((r) => WITHHELD_REASONS[r]),
  };
}

function findingView(f: RedactedFinding, a: Annotation | undefined, by: ReportFilter): FindingView {
  const scoped = !!(by.audience || by.route || by.device);
  const allFailed = failing(f);
  const failed = scoped ? allFailed.filter((o) => inLocation(o, by)) : allFailed;
  const occurrences = scoped ? f.occurrences.filter((o) => inLocation(o, by)) : f.occurrences;
  const example = scoped ? failed[0] ?? f : f;
  const deciding = scoped && isDefect(f) ? occurrences.filter((o) => o.basis === 'observed' && o.attempts > 0) : failed;
  const frequency = scoped ? deciding.reduce((sum, o) => ({ failures: sum.failures + o.failures, attempts: sum.attempts + o.attempts }), { failures: 0, attempts: 0 }) : f.frequency;
  // Show one failure per tested condition before filling the evidence preview with repetitions.
  const first = new Map<string, ObservationData>();
  const repeats: ObservationData[] = [];
  for (const o of [...failed].sort((a, b) => b.observedAt - a.observedAt)) {
    const key = observationCondition(o);
    if (first.has(key)) repeats.push(o);
    else first.set(key, o);
  }
  const failedIds = new Set(failed);
  const ordered = [...first.values(), ...repeats, ...occurrences.filter((o) => !failedIds.has(o))];
  return {
    fingerprint: f.fingerprint,
    title: f.title,
    state: f.state,
    stateReason: f.stateReason,
    component: f.component,
    rule: f.rule,
    failureCondition: f.failureCondition,
    expected: example.expected,
    actual: example.actual,
    steps: example.steps,
    ...(example.workaround ? { workaround: example.workaround } : {}),
    severity: f.severity,
    impact: f.impact,
    reach: f.reach,
    confidence: f.confidence,
    frequency,
    builds: scoped ? distinct(failed.map((o) => o.build)) : f.builds,
    routes: scoped ? distinct(failed.map((o) => o.route)) : f.routes,
    userStates: scoped ? distinct(failed.map((o) => o.userState)) : f.userStates,
    audiences: scoped ? distinct(failed.map((o) => o.audience.label)) : f.audiences,
    priority: f.priority.level,
    priorityReason: f.priority.explanation + (f.priority.override ? ` Reason given by ${f.priority.override.reviewer}: ${f.priority.override.reason}` : ''),
    devices: distinct(failed.map(deviceOf)),
    ...(a?.owner ? { owner: a.owner } : {}),
    criteria: a?.criteria.length ? a.criteria : [example.acceptanceTest],
    ...(a?.suggestion ? { suggestion: a.suggestion } : {}),
    retest: retestOf(f, a),
    occurrences: ordered.slice(0, MAX_OCCURRENCES).map(occurrence),
    occurrencesNotShown: Math.max(0, ordered.length - MAX_OCCURRENCES),
  };
}

type Pair = readonly [RedactedFinding, FindingView];

function count(pairs: readonly Pair[], by: ReportFilter = {}): Counts {
  const c = Object.fromEntries(Object.keys(COUNT_LABELS).map((k) => [k, 0])) as Counts;
  for (const [f, v] of pairs) {
    c.findings++;
    c[f.state]++;
    c[f.severity.level]++;
    c[v.priority]++;
    c[v.retest.status]++;
    c.repeats += Math.max(0, failing(f).filter((o) => inLocation(o, by)).length - 1);
    if (!isDefect(f)) continue;
    if (f.impact.blocksCriticalPath) c.blockers++;
    if (f.impact.accessibilityBarrier) c.barriers++;
    if (f.reach === 'all' || f.reach === 'most') c.widespread++;
  }
  return c;
}

function incomplete(run: QaRun, untested: number): string[] {
  const { coverage, status } = run.facts;
  const n = (o: Outcome) => coverage.filter((c) => c.outcome === o).length;
  return [
    status === 'partial' && 'The run stopped before its end.',
    !coverage.length && 'No plan was recorded, so it is unknown what was left out.',
    n('not-run') > 0 && `${plural(n('not-run'), 'planned item was', 'planned items were')} not run.`,
    n('blocked') > 0 && `${plural(n('blocked'), 'planned item was', 'planned items were')} blocked.`,
    untested > 0 && `${plural(untested, 'check')} did not run.`,
    run.leftOut > 0 && `${plural(run.leftOut, 'saved record was', 'saved records were')} left out because ${run.leftOut === 1 ? 'it' : 'they'} did not pass the privacy check.`,
  ].filter((r) => r !== false);
}

export function buildReport(run: QaRun, annotations: readonly Annotation[] = [], filter: ReportFilter = {}): ReportView {
  if (!isRun(run) || !annotations.every(isSealed)) throw new Error('A report can only be made from a redacted run.');
  const notes = new Map(annotations.map((a) => [a.fingerprint, a]));
  const { defects, hypotheses, untested, observations } = run.snapshot;
  const used = Object.fromEntries(Object.entries(filter).filter(([, v]) => v)) as ReportFilter;
  const all: Pair[] = [...defects, ...hypotheses, ...untested].map((f) => [f, findingView(f, notes.get(f.fingerprint), used)]);
  const kept = all.filter(([f]) => matches(f, used));
  const failures = all.flatMap(([f]) => failing(f));
  const devices = new Map(failures.map((o) => [sizeOf(o), deviceOf(o)]));
  const { coverage, id, startedAt, endedAt } = run.facts;
  const incompleteBecause = incomplete(run, untested.length);
  const fingerprints = (pairs: readonly Pair[]) => pairs.map(([f]) => f.fingerprint);
  return {
    runId: id,
    complete: !incompleteBecause.length,
    incompleteBecause,
    startedAt,
    ...(endedAt !== undefined ? { endedAt } : {}),
    coverage: AREAS.map((area) => {
      const items = coverage.filter((c) => c.area === area);
      const n = (o: Outcome) => items.filter((c) => c.outcome === o).length;
      return { area, planned: items.length, counts: { tested: n('tested'), 'not-run': n('not-run'), blocked: n('blocked'), unsupported: n('unsupported') } };
    }),
    gaps: coverage.filter((c) => c.outcome === 'not-run' || c.outcome === 'blocked'),
    notSupported: coverage.filter((c) => c.outcome === 'unsupported'),
    passedObservations: observations.filter((o) => o.basis === 'observed' && o.attempts > 0 && o.failures === 0).length,
    filter: used,
    totals: count(all),
    shown: count(kept, used),
    findings: kept.map(([, v]) => v),
    blockers: fingerprints(kept.filter(([f]) => isDefect(f) && f.impact.blocksCriticalPath)),
    topFixes: fingerprints(kept.filter(([f, v]) => isDefect(f) && v.retest.status !== 'passed')).slice(0, MAX_TOP_FIXES),
    options: {
      severity: SEVERITIES.filter((s) => all.some(([f]) => f.severity.level === s)),
      audience: distinct(failures.map((o) => o.audience.label)),
      route: distinct(failures.map((o) => o.route)),
      device: [...devices].map(([value, label]) => ({ value, label })).sort((a, b) => parseInt(a.value) - parseInt(b.value) || (a.value < b.value ? -1 : 1)),
      state: STATES.filter((s) => all.some(([f]) => f.state === s)),
    },
  };
}

export const isFiltered = (v: ReportView): boolean => Object.keys(v.filter).length > 0;

/** The filter in words, or `None`. */
export function filterText(v: ReportView): string {
  const value = (k: keyof ReportFilter) => (k === 'state' ? STATE_LABELS[v.filter.state!] : v.filter[k]);
  return (Object.keys(FILTER_LABELS) as (keyof ReportFilter)[]).filter((k) => v.filter[k]).map((k) => `${FILTER_LABELS[k]}: ${value(k)}`).join('; ') || 'None';
}

export const runState = (v: ReportView): 'Complete' | 'Incomplete' => (v.complete ? 'Complete' : 'Incomplete');

/** Always UTC, so a report reads the same everywhere. */
export const timeText = (ms: number): string => (Math.abs(ms) <= 8.64e15 ? `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC` : 'unknown time');

export function durationText(v: Pick<ReportView, 'startedAt' | 'endedAt'>): string {
  if (v.endedAt === undefined) return 'Not known';
  const s = Math.round((v.endedAt - v.startedAt) / 1000);
  const parts = [[Math.floor(s / 3600), 'h'], [Math.floor(s / 60) % 60, 'min'], [s % 60, 's']] as const;
  return parts.filter(([n]) => n).map(([n, unit]) => `${n} ${unit}`).join(' ') || '0 s';
}
