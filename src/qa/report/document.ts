/**
 * The readable report as a list of blocks (#355). Markdown and HTML both come
 * from it, so they say the same thing. Texts are plain here, site text
 * included: each format escapes every one of them.
 */
import { AREA_LABELS, COUNT_LABELS, OUTCOME_LABELS, RETEST_LABELS, STATE_LABELS, durationText, filterText, isFiltered, plural, runState, timeText, type CountKey, type EvidenceView, type FindingView, type ReportView } from './view';

export type Inline =
  | string
  /** An identifier. */
  | { code: string }
  /** A jump to an `id` inside the same document. Never an address. */
  | { to: string; text: string };
/** One cell or line; the parts are shown next to each other. */
export type Cell = Inline | readonly Inline[];

export type Block =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5; text: string; id?: string }
  | { kind: 'text'; text: string }
  | { kind: 'notice'; tone: 'warning' | 'neutral'; label: string; text: string }
  | { kind: 'facts'; rows: readonly (readonly [string, Cell])[] }
  | { kind: 'list'; ordered?: boolean; items: readonly Cell[] }
  | { kind: 'table'; head: readonly string[]; rows: readonly (readonly Cell[])[] }
  /** Parts that belong together. What was seen and what is proposed look different. */
  | { kind: 'group'; role: 'finding' | 'observed' | 'suggested'; blocks: readonly Block[] };

const NONE = 'None';
const joined = (xs: readonly string[]) => xs.join(', ') || NONE;
const findingId = (fingerprint: string) => `f-${fingerprint}`;
const retestText = (f: FindingView) => [RETEST_LABELS[f.retest.status], f.retest.at !== undefined && `on ${timeText(f.retest.at)}`].filter(Boolean).join(' ') + (f.retest.note ? `. ${f.retest.note}` : '');

/** Which evidence entry of this document has which `id`. */
type EvidenceIds = Map<EvidenceView, string>;

function finding(f: FindingView, ids: EvidenceIds): Block {
  const impact = [f.impact.blocksCriticalPath && 'blocks a critical path', f.impact.accessibilityBarrier && 'accessibility barrier'].filter((x) => x !== false);
  const withheld = [...new Set(f.occurrences.flatMap((o) => o.withheld))];
  return {
    kind: 'group',
    role: 'finding',
    blocks: [
      { kind: 'heading', level: 4, text: f.title, id: findingId(f.fingerprint) },
      {
        kind: 'facts',
        rows: [
          ['Finding', { code: f.fingerprint }],
          ['Class', `${STATE_LABELS[f.state]}. ${f.stateReason}`],
          ['Priority', f.priorityReason],
          ['Severity', `${f.severity.level}. ${f.severity.rationale}`],
          ['Impact', joined(impact)],
          ['Audience', `${joined(f.audiences)} (reach: ${f.reach})`],
          ['Confidence', f.confidence],
          ['Owner', f.owner ?? 'Not assigned'],
          ['Retest', retestText(f)],
        ],
      },
      {
        kind: 'group',
        role: 'observed',
        blocks: [
          { kind: 'heading', level: 5, text: f.state === 'untested' ? 'Planned check (did not run)' : f.state === 'hypothesis' ? 'Observed, judged by opinion or rule of thumb' : 'Observed' },
          {
            kind: 'facts',
            rows: [
              ['Part and check', [{ code: f.component }, ' / ', { code: f.rule }]],
              ['Failure', f.failureCondition],
              ['Expected', f.expected],
              ['Actual', f.actual],
              ['How often', f.state === 'untested' ? 'Did not run' : `${f.frequency.failures} of ${plural(f.frequency.attempts, 'attempt')} failed`],
              ['Routes', joined(f.routes)],
              ['Devices', joined(f.devices)],
              ['Builds', joined(f.builds)],
              ['User states', joined(f.userStates)],
              ...(f.workaround ? [['Workaround', f.workaround] as const] : []),
            ],
          },
          ...(f.steps.length ? ([{ kind: 'text', text: 'Steps to reproduce:' }, { kind: 'list', ordered: true, items: f.steps }] satisfies Block[]) : []),
          {
            kind: 'table',
            head: ['Observation', 'When', 'Build', 'Route', 'Device', 'User state', 'Failed', 'Evidence'],
            rows: f.occurrences.map((o) => [
              { code: o.ref },
              timeText(o.at),
              o.build,
              o.route,
              o.device,
              o.locale ? `${o.userState}, ${o.locale}` : o.userState,
              `${o.failures} of ${o.attempts}`,
              o.evidence.length ? o.evidence.flatMap((e, i): Inline[] => [...(i ? [' '] : []), { to: ids.get(e)!, text: e.ref }]) : NONE,
            ]),
          },
          ...(f.occurrencesNotShown ? [{ kind: 'text', text: `${plural(f.occurrencesNotShown, 'more observation')} not shown here; the JSON export has all of them.` } as const] : []),
          ...(withheld.length ? [{ kind: 'text', text: `Evidence left out for privacy: ${withheld.join(' ')}` } as const] : []),
        ],
      },
      {
        kind: 'group',
        role: 'suggested',
        blocks: [
          { kind: 'heading', level: 5, text: 'Suggested (not applied, not tested)' },
          ...(f.suggestion ? ([{ kind: 'facts', rows: [['Before', f.suggestion.before], ['After', f.suggestion.after]] }] satisfies Block[]) : []),
          { kind: 'text', text: 'Fixed when:' },
          { kind: 'list', items: f.criteria },
        ],
      },
    ],
  };
}

function overview(v: ReportView): Block[] {
  const byId = new Map(v.findings.map((f) => [f.fingerprint, f]));
  const line = (id: string): Cell => {
    const f = byId.get(id)!;
    return [{ to: findingId(id), text: f.title }, ` (${f.priority}, ${STATE_LABELS[f.state].toLowerCase()}, retest: ${RETEST_LABELS[f.retest.status].toLowerCase()})`];
  };
  const fix = (id: string): Cell => [...(line(id) as Inline[]), `. Fixed when: ${byId.get(id)!.criteria.join(' ')}`];
  return [
    { kind: 'heading', level: 2, text: 'Overview' },
    { kind: 'heading', level: 3, text: 'Tested and planned' },
    {
      kind: 'table',
      head: ['Area', 'Planned', 'Tested', 'Not run', 'Blocked', 'Not supported'],
      rows: v.coverage.map((c) => [AREA_LABELS[c.area], `${c.planned}`, `${c.counts.tested} of ${c.planned}`, `${c.counts['not-run']}`, `${c.counts.blocked}`, `${c.counts.unsupported}`]),
    },
    { kind: 'heading', level: 3, text: 'Planned but not tested' },
    v.gaps.length
      ? { kind: 'table', head: ['Area', 'Item', 'Result', 'Reason'], rows: v.gaps.map((g) => [AREA_LABELS[g.area], g.name, OUTCOME_LABELS[g.outcome], g.reason ?? 'Not recorded']) }
      : { kind: 'text', text: v.coverage.some((c) => c.planned) ? NONE : 'Not known: no plan was recorded.' },
    ...(v.notSupported.length
      ? ([
          { kind: 'heading', level: 3, text: 'Not supported' },
          { kind: 'table', head: ['Area', 'Item', 'Reason'], rows: v.notSupported.map((g) => [AREA_LABELS[g.area], g.name, g.reason ?? 'Not recorded']) },
        ] satisfies Block[])
      : []),
    { kind: 'heading', level: 3, text: 'Counts' },
    { kind: 'table', head: ['Count', 'In this report', 'In the whole run'], rows: (Object.keys(COUNT_LABELS) as CountKey[]).map((k) => [COUNT_LABELS[k], `${v.shown[k]}`, `${v.totals[k]}`]) },
    { kind: 'text', text: `${plural(v.passedObservations, 'observation')} that found no problem.` },
    { kind: 'heading', level: 3, text: 'Blockers' },
    v.blockers.length ? { kind: 'list', items: v.blockers.map(line) } : { kind: 'text', text: NONE },
    { kind: 'heading', level: 3, text: 'Fix first' },
    v.topFixes.length ? { kind: 'list', ordered: true, items: v.topFixes.map(fix) } : { kind: 'text', text: NONE },
  ];
}

export function buildDocument(v: ReportView): Block[] {
  const ids: EvidenceIds = new Map(v.findings.flatMap((f) => f.occurrences.flatMap((o) => o.evidence)).map((e, i) => [e, `e-${i + 1}`]));
  const group = (title: string, findings: readonly FindingView[]): Block[] => (findings.length ? [{ kind: 'heading', level: 3, text: title }, ...findings.map((f) => finding(f, ids))] : []);
  return [
    { kind: 'heading', level: 1, text: 'QA report' },
    v.complete ? { kind: 'notice', tone: 'neutral', label: runState(v), text: 'Every planned item was tested or is listed as not supported.' } : { kind: 'notice', tone: 'warning', label: runState(v), text: v.incompleteBecause.join(' ') },
    ...(isFiltered(v) ? [{ kind: 'notice', tone: 'neutral', label: 'Filtered', text: `${filterText(v)}. ${v.shown.findings} of ${plural(v.totals.findings, 'finding')} shown.` } as const] : []),
    {
      kind: 'facts',
      rows: [
        ['Run', { code: v.runId }],
        ['Started', timeText(v.startedAt)],
        ['Ended', v.endedAt === undefined ? 'Not known' : timeText(v.endedAt)],
        ['Duration', durationText(v)],
      ],
    },
    ...overview(v),
    { kind: 'heading', level: 2, text: 'Findings for developers' },
    ...(v.findings.length ? [] : [{ kind: 'text', text: NONE } as const]),
    ...group('Defects', v.findings.filter((f) => f.state === 'confirmed' || f.state === 'intermittent')),
    ...group('Hypotheses, not established', v.findings.filter((f) => f.state === 'hypothesis')),
    ...group('Checks that did not run', v.findings.filter((f) => f.state === 'untested')),
    { kind: 'heading', level: 2, text: 'Retest queue' },
    v.findings.length
      ? {
          kind: 'table',
          head: ['Finding', 'Class', 'Priority', 'Severity', 'Owner', 'Fixed when', 'Retest'],
          rows: v.findings.map((f) => [{ to: findingId(f.fingerprint), text: f.title }, STATE_LABELS[f.state], f.priority, f.severity.level, f.owner ?? 'Not assigned', f.criteria.join(' '), retestText(f)]),
        }
      : { kind: 'text', text: NONE },
    ...(ids.size
      ? ([
          { kind: 'heading', level: 2, text: 'Evidence' },
          ...[...ids].flatMap(([e, id]): Block[] => [
            { kind: 'heading', level: 3, text: e.ref, id },
            { kind: 'text', text: e.image ? `Masked image, not included (${plural(e.image.maskedRegions, 'private area')} covered). ${e.text}` : e.text },
          ]),
        ] satisfies Block[])
      : []),
  ];
}
