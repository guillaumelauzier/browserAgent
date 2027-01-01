/**
 * Results of the page checks (#350, #351) as observations for the findings
 * model (#354). One observation per rule and page: the worst outcome decides,
 * so a rule with one failure and three passes is a failure. What a rule could
 * not look at is `untested`, never a pass.
 */
import { RULES, type RuleId } from '../qa/a11y/criteria';
import type { RawObservation, Severity } from '../qa/findings/contract';
import type { RunContext } from '../qa/runtime/observations';
import type { QaCheckResult, QaOutcome } from '../qa/types';

interface Wording {
  /** What should hold. Part of the fingerprint: do not reword. */
  goal: string;
  severity: Severity;
  why: string;
  barrier?: boolean;
}

const LAYOUT: Record<string, Wording> = {
  'visual.overflow': { goal: 'The page fits the width of the window', severity: 'medium', why: 'People have to scroll sideways to read' },
  'visual.clipped': { goal: 'No text or control is cut off', severity: 'medium', why: 'Part of the content cannot be read or used' },
  'visual.spill': { goal: 'Button texts stay inside their buttons', severity: 'low', why: 'The text is hard to read or looks broken' },
  'visual.overlap': { goal: 'Texts are not drawn over each other', severity: 'high', why: 'Neither text can be read there' },
  'visual.hit-target': { goal: 'Nothing covers a control', severity: 'high', why: 'A click or tap reaches the wrong element' },
  'visual.sticky-bar': { goal: 'Fixed bars do not hide content', severity: 'medium', why: 'Content stays out of sight' },
  'visual.modal-cutoff': { goal: 'Open dialogs fit the window or scroll', severity: 'high', why: 'Buttons of the dialog can be out of reach' },
  'visual.layout-shift': { goal: 'Content stays in place while the page loads', severity: 'medium', why: 'People lose their place or tap the wrong thing' },
  'visual.media': { goal: 'Pictures keep their proportions and sharpness', severity: 'low', why: 'Pictures are hard to recognise' },
  'visual.coverage': { goal: 'Large pages and embedded pages are checked for layout', severity: 'low', why: 'Problems there are not known' },
  'visual.changed-region': { goal: 'The page looks like the approved picture', severity: 'medium', why: 'Something looks different from what was approved' },
  'visual.missing-control': { goal: 'Every control of the approved version is still there', severity: 'high', why: 'People may not be able to do something they could do before' },
  'visual.baseline': { goal: 'The page can be compared with an approved picture', severity: 'low', why: 'Unintended changes are not known' },
  'visual.configuration': { goal: 'The layout can be measured', severity: 'low', why: 'Layout problems are not known' },
};

const HIGH = new Set<string>(['a11y.name.control', 'a11y.role.control', 'a11y.role.hidden-focus', 'a11y.keyboard.reachable', 'a11y.label.field', 'a11y.error.text']);
const LOW = new Set<string>(['a11y.target.size', 'a11y.landmark.bypass', 'a11y.label.in-name', 'a11y.label.association', 'a11y.landmark.unique', 'a11y.heading.order', 'a11y.heading.text']);

function wordingOf(checkId: string): Wording | undefined {
  const rule = RULES[checkId as RuleId] as (typeof RULES)[RuleId] | undefined;
  if (!rule) return LAYOUT[checkId];
  if (checkId.startsWith('a11y.coverage.')) return { goal: `Accessibility check covers: ${rule.title}`, severity: 'low', why: 'Problems there are not known' };
  const severity = HIGH.has(checkId) ? 'high' : LOW.has(checkId) ? 'low' : 'medium';
  return { goal: rule.title, severity, why: `Does not meet WCAG 2.2 SC ${rule.sc}`, barrier: severity !== 'low' };
}

const RANK: Record<QaOutcome, number> = { fail: 3, uncertain: 2, untested: 1, pass: 0 };
const MAX_ELEMENTS = 5;
const MAX_ACTUAL = 900;
const MAX_MESSAGE = 300;

type PageResult = QaCheckResult & { advice?: true };

/** Runtime already reports a picture that did not load, as a definite failure (#352). */
const repeated = (r: PageResult) => r.checkId === 'visual.media' && r.outcome === 'fail';

export interface PageFacts {
  build: string;
  viewport: RawObservation['viewport'];
}

export function checkObservations(results: readonly PageResult[], page: PageFacts, ctx: RunContext): RawObservation[] {
  const byRule = new Map<string, PageResult[]>();
  for (const r of results) if (!repeated(r)) byRule.set(r.checkId, [...(byRule.get(r.checkId) ?? []), r]);
  // An incomplete scan may prove a failure, but cannot prove the whole rule passed.
  const incompleteA11y = results.some((r) => r.outcome === 'untested' && /^a11y\.coverage\.(?:page|frame|shadow)$/.test(r.checkId));
  const incompleteLayout = results.some((r) => r.outcome === 'untested' && r.checkId === 'visual.coverage');
  return [...byRule].flatMap(([checkId, all], i): RawObservation[] => {
    const w = wordingOf(checkId);
    if (!w) return [];
    const worst = all.reduce((a, b) => (RANK[b.outcome] > RANK[a.outcome] ? b : a));
    const same = all.filter((r) => r.outcome === worst.outcome);
    const doubts = worst.outcome === 'fail' ? all.filter((r) => r.outcome === 'uncertain').length : 0;
    // Good practice, not a requirement.
    const advice = same.every((r) => r.advice);
    const problem = worst.outcome === 'fail' || worst.outcome === 'uncertain';
    const places = same.flatMap((r) => (r.elements ?? []).slice(0, 1).map((e) => `${e.name ? `"${e.name}" ` : ''}(${e.selector})`));
    // In the text, because the panel does not show evidence, and a problem nobody can locate cannot be fixed.
    const where = places.length ? ` Where: ${places.slice(0, MAX_ELEMENTS).join('; ')}${places.length > MAX_ELEMENTS ? ` and ${places.length - MAX_ELEMENTS} more` : ''}.` : '';
    const actual = `${same.length > 1 ? `${same.length} results. First: ` : ''}${worst.message.slice(0, MAX_MESSAGE)}${where}${doubts ? ` ${doubts} more for a person to judge.` : ''}`;
    const coverage = /\.(?:coverage|configuration)/.test(checkId);
    const evidenced = worst.method === 'programmatic' && (worst.outcome === 'fail' ||
      (worst.outcome === 'pass' && !(checkId.startsWith('a11y.') ? incompleteA11y : incompleteLayout)));
    return [{
      id: `${ctx.checkId}-check-${i + 1}`,
      runId: ctx.runId,
      projectKey: ctx.projectKey,
      basis: worst.outcome === 'uncertain' ? 'heuristic' : 'observed',
      // What no page can have checked is one entry, not one per page.
      component: coverage ? 'whole-site' : ctx.area,
      rule: checkId.replace(/\./g, '-'),
      failureCondition: `Not met: ${w.goal}`,
      title: `${worst.outcome === 'untested' ? 'Not checked' : worst.outcome === 'uncertain' ? 'To judge' : 'Not met'}: ${w.goal}`,
      build: page.build,
      url: ctx.url,
      viewport: page.viewport,
      ...(ctx.locale && { locale: ctx.locale }),
      userState: ctx.userState,
      expected: w.goal,
      actual: actual.slice(0, MAX_ACTUAL),
      steps: ['Open the page'],
      attempts: worst.outcome === 'untested' ? 0 : 1,
      failures: problem ? 1 : 0,
      audience: ctx.audience,
      severity: { level: advice ? 'low' : w.severity, rationale: advice ? 'Good practice, not a requirement' : w.why },
      impact: { blocksCriticalPath: false, accessibilityBarrier: worst.outcome === 'fail' && w.barrier === true },
      confidence: worst.outcome === 'uncertain' ? 'low' : 'high',
      acceptanceTest: `${w.goal}, in a repeated check of the same page`,
      observedAt: worst.observedAt,
      evidence: evidenced ? [{ kind: 'text', ref: 'page-check', text: actual.slice(0, MAX_ACTUAL) }] : [],
    }];
  });
}
