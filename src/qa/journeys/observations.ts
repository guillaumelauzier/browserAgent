/**
 * A journey report as observations for the findings model (#354) and as the
 * plan of a QA report (#355). One observation per step that was reached,
 * passes included, so that a later run can show what became of a failure.
 */
import type { JourneyRef, RawObservation } from '../findings/contract';
import type { CoverageItem } from '../report/contract';
import { STATE_NOT_CHECKED } from '../retest/runner';
import { DIALOG_GOAL, dialogFound } from './results';
import type { JourneyDefinition, JourneyReport, JourneyStepReport } from './types';

export interface JourneyFacts {
  projectKey: string;
  runId: string;
  digest: string;
  build: string;
  viewport: { width: number; height: number };
  locale?: string;
}

/** Part of the fingerprint: do not reword. */
const failureOf = (s: JourneyStepReport): string =>
  ({
    start: 'The start page does not open',
    preconditions: 'The page does not show what the journey needs to begin',
    steps: `Step "${s.id}" does not lead to its expected result`,
    goal: 'The goal is not shown',
    read_back: 'The goal is not shown again after a fresh load',
    teardown: 'The test data is not cleared',
  })[s.phase];

/** The step as findings name it. */
export const stepName = (s: Pick<JourneyStepReport, 'phase' | 'id'>): string => (s.phase === 'steps' ? s.id : s.phase === 'read_back' ? 'read-back' : s.phase);

const DIALOG = '-dialog-focus';
/** The dialog of a step, as findings name it. */
export const dialogStep = (step: string): string => `${step}${DIALOG}`;
/** The step whose dialog a finding is about. */
export const stepOfDialog = (name: string): string | undefined => (name.endsWith(DIALOG) ? name.slice(0, -DIALOG.length) : undefined);

/** The journey checks its role itself, in the preconditions. Nobody looks at the account. */
export const journeyUserState = (def: Pick<JourneyDefinition, 'role'>): string => (def.role ? `test role ${def.role}, as the page shows it` : STATE_NOT_CHECKED);

export function journeyObservations(def: JourneyDefinition, r: JourneyReport, f: JourneyFacts): RawObservation[] {
  return r.steps.flatMap((s, i): RawObservation[] => {
    const step = stepName(s);
    const failure = failureOf(s);
    const failed = s.outcome === 'fail' || s.outcome === 'uncertain';
    const seen = s.evidence.filter((e) => e.kind === 'page_state').at(-1);
    const journey: JourneyRef = { id: def.id, version: def.version, digest: f.digest, step };
    const own: RawObservation = {
      id: `step-${i + 1}`,
      runId: f.runId,
      projectKey: f.projectKey,
      // What nobody could decide is for a person to judge, never a defect.
      basis: s.outcome === 'uncertain' ? 'heuristic' : 'observed',
      component: `journey-${def.id}`,
      rule: s.phase === 'steps' ? `step-${step}` : step,
      failureCondition: failure,
      title: `${def.name}: ${failure}`,
      build: f.build,
      url: r.baseUrl,
      viewport: f.viewport,
      ...(f.locale && { locale: f.locale }),
      userState: journeyUserState(def),
      expected: s.expected ?? (s.phase === 'goal' || s.phase === 'read_back' ? def.goal.description : 'The step leads to its expected result'),
      actual: s.actual ?? 'As expected',
      steps: (failed && r.reproduction?.steps) || r.steps.slice(0, i + 1).map((x) => x.title),
      attempts: s.outcome === 'untested' ? 0 : 1,
      failures: failed ? 1 : 0,
      audience: { label: def.role ?? 'visitors', reach: 'unknown' },
      severity: { level: 'high', rationale: 'The user goal is not reached' },
      impact: { blocksCriticalPath: true, accessibilityBarrier: false },
      confidence: s.outcome === 'uncertain' ? 'low' : 'high',
      acceptanceTest: `The journey "${def.name}", version ${def.version}, reaches its goal in a repeated run`,
      observedAt: seen?.observedAt ?? r.endedAt,
      evidence: seen ? [{ kind: 'text', ref: `seen-${i + 1}`, text: seen.summary }] : [],
      journey,
    };
    if (!s.dialog) return [own];
    const problem = !s.dialog.focused;
    return [own, {
      ...own,
      id: `step-${i + 1}-dialog`,
      basis: 'observed',
      rule: `step-${dialogStep(step)}`,
      failureCondition: `The dialog that step "${s.id}" opens does not take the focus`,
      title: `${def.name}: the dialog that step "${s.id}" opens does not take the focus`,
      expected: DIALOG_GOAL,
      actual: dialogFound(s.dialog),
      steps: r.steps.slice(0, i + 1).map((x) => x.title),
      attempts: 1,
      failures: problem ? 1 : 0,
      severity: { level: 'high', rationale: 'People who use the keyboard or a screen reader do not get into the dialog. Does not meet WCAG 2.2 SC 2.4.3' },
      impact: { blocksCriticalPath: false, accessibilityBarrier: problem },
      confidence: 'high',
      acceptanceTest: `In a repeated run of the journey "${def.name}", version ${def.version}, the focus is in the dialog after step "${s.id}"`,
      journey: { ...journey, step: dialogStep(step) },
    }];
  });
}

export function journeyCoverage(def: JourneyDefinition, r: JourneyReport, viewport: JourneyFacts['viewport']): CoverageItem[] {
  const passed = (phase: JourneyStepReport['phase']) => r.steps.some((s) => s.phase === phase && s.outcome === 'pass');
  const item = (area: CoverageItem['area'], name: string, ok: boolean): CoverageItem => (ok ? { area, name, outcome: 'tested' } : { area, name, outcome: 'blocked', reason: r.summary });
  return [
    item('journey', def.name, r.outcome !== 'untested'),
    ...(def.role ? [item('role', def.role, passed('preconditions'))] : []),
    item('route', r.baseUrl, passed('start')),
    item('device', `Browser window ${viewport.width}x${viewport.height}`, true),
  ];
}
