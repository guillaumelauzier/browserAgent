/**
 * Hands reviewed recommendations to the findings model (#354) as raw
 * observations. Redaction, grouping and priority happen there. Rejected
 * recommendations are left out.
 */
import type { RawObservation, Severity } from '../findings/contract';
import { TITLES } from './advice';
import type { ContentMap, Evaluation } from './contract';
import { evaluationProblems, itemsById, proposalText } from './guard';
import { withDecisions, type ReviewerDecision } from './reviewerDecision';

export interface RunContext {
  runId: string;
  projectKey: string;
  build: string;
  url: string;
  userState: string;
  observedAt: number;
}

const SEVERITY: Record<'high' | 'medium' | 'low', Severity> = { high: 'high', medium: 'medium', low: 'low' };

export function toObservations(map: ContentMap, evaluation: Evaluation, decisions: readonly ReviewerDecision[], run: RunContext): RawObservation[] {
  const problems = evaluationProblems(map, evaluation);
  if (problems.length) throw new Error(`The review was refused. ${problems.join(' ')}`);
  const items = itemsById(map);
  // Only the name, not the role: "Avery Fictional, finance manager".
  const names = map.items.flatMap((i) => (i.attribution ? [{ field: 'Testimonial author', value: i.attribution.split(/[,(|]/)[0]!.trim() }] : [])).filter((f) => f.value);
  return withDecisions(evaluation, decisions)
    .current.filter((r) => r.decision?.decision !== 'reject')
    .map(({ recommendation: r, decision }): RawObservation => {
      const item = items.get(r.existing.evidenceId)!;
      return {
        // A page-wide recommendation has the same ID for every audience, so it counts once per run.
        id: `${r.id}-${item.id}`,
        runId: run.runId,
        projectKey: run.projectKey,
        basis: r.basis,
        // New copy has a place on the page; a flagged line is its own component.
        component: r.code === 'topic-missing' ? `answers-${r.topic}` : `${item.kind}-${item.id}`,
        rule: `content-${r.code}`,
        failureCondition: r.rationale,
        title: `${TITLES[r.code]}${r.topic ? `: ${r.topic}` : ''}`,
        build: run.build,
        url: run.url,
        viewport: { ...map.viewport },
        ...(map.declaredLanguage && /^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(map.declaredLanguage) ? { locale: map.declaredLanguage } : {}),
        userState: run.userState,
        expected: decision?.decision === 'edit' ? decision.text! : proposalText(r.proposal),
        actual: r.code === 'topic-missing' ? r.rationale : item.quote || 'An item without visible text',
        steps: ['Open the page', 'Read the content named in the evidence'],
        attempts: 1,
        failures: 1,
        audience: { label: r.audienceId ? evaluation.audience.label : 'Every visitor', reach: r.audienceId ? 'unknown' : 'all' },
        severity: { level: SEVERITY[r.priority.level], rationale: r.priority.reason },
        impact: { blocksCriticalPath: r.code === 'dead-cta' && r.priority.level === 'high', accessibilityBarrier: r.code === 'unlabelled-field' },
        confidence: r.confidence,
        acceptanceTest: `${r.experiment.metric}. ${r.experiment.task}.`,
        observedAt: run.observedAt,
        formValues: names,
        evidence: r.cites.map((id) => ({ kind: 'text' as const, ref: id, text: items.get(id)!.quote || 'No visible text' })),
      };
    });
}
