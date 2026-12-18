import { describe, expect, it } from 'vitest';
import { barrierMessage, evaluateBarrier, requiredResearchers, strandedBySkip, uncoveredByDelegation } from '../../src/research/barrier';
import type { AssignmentState, ResearchAssignment, ResearchResponse } from '../../src/research/types';

const project = { id: 'p1', researcherIds: ['g', 'x', 'q'], requiredResearcherIds: ['g', 'x'] };

let n = 0;
function assignment(sessionId: string, state: AssignmentState, extra: Partial<ResearchAssignment> = {}): ResearchAssignment {
  return { id: `a${++n}`, projectId: 'p1', runId: 'r1', kind: 'research', sessionId, prompt: 'Q', idempotencyKey: 'k', state, attempts: 1, updatedAt: n, ...extra };
}
function answered(sessionId: string, finishReason: ResearchResponse['finishReason'] = 'stop', state: AssignmentState = 'completed') {
  const a = assignment(sessionId, state);
  const r: ResearchResponse = { id: `resp-${a.id}`, projectId: 'p1', assignmentId: a.id, sessionId, text: 'answer', finishReason, receivedAt: 1 };
  a.responseId = r.id;
  return { a, r };
}

describe('required researcher barrier', () => {
  it('ignores required ids that are not researchers of the project, and legacy projects require none', () => {
    expect(requiredResearchers({ researcherIds: ['g'], requiredResearcherIds: ['g', 'zz', 'g'] })).toEqual(['g']);
    expect(requiredResearchers({ researcherIds: ['g'] })).toEqual([]);
    expect(evaluateBarrier({ id: 'p1', researcherIds: ['g'] }, 'r1', [], [])).toMatchObject({ satisfied: true, required: [] });
  });

  it('is satisfied when every required researcher has a complete answer in this round (API or pasted)', () => {
    const g = answered('g');
    const x = answered('x', 'manual');
    const optional = assignment('q', 'skipped');
    const res = evaluateBarrier(project, 'r1', [g.a, x.a, optional], [g.r, x.r]);
    expect(res).toEqual({ satisfied: true, required: ['g', 'x'], answeredBy: { g: g.a.id, x: x.a.id }, gaps: [] });
  });

  it('one complete answer per required researcher is enough, even beside a skipped one', () => {
    const g = answered('g');
    const x = answered('x');
    const res = evaluateBarrier(project, 'r1', [assignment('g', 'skipped'), g.a, x.a], [g.r, x.r]);
    expect(res.satisfied).toBe(true);
  });

  it('holds for missing, skipped, cut-off, open and mismatched answers', () => {
    const g = answered('g', 'length', 'incomplete');
    const x = answered('x');
    // The response claims another assignment: never counted.
    const forged = { ...x.r, assignmentId: 'other' };
    expect(evaluateBarrier(project, 'r1', [g.a, x.a], [g.r, forged]).gaps).toEqual([
      { sessionId: 'g', reason: 'cut_off' },
      { sessionId: 'x', reason: 'response_mismatch' },
    ]);
    expect(evaluateBarrier(project, 'r1', [assignment('g', 'skipped'), assignment('x', 'uncertain')], []).gaps).toEqual([
      { sessionId: 'g', reason: 'skipped' },
      { sessionId: 'x', reason: 'not_answered' },
    ]);
    expect(evaluateBarrier(project, 'r1', [assignment('q', 'completed')], []).gaps.map((gap) => gap.reason)).toEqual(['not_assigned', 'not_assigned']);
  });

  it('only counts answers from the same round and project', () => {
    const g = answered('g');
    const x = answered('x');
    const earlier = { ...g.a, runId: 'r0' };
    const foreign = { ...x.a, projectId: 'p2' };
    expect(evaluateBarrier(project, 'r1', [earlier, foreign], [g.r, x.r]).gaps.map((gap) => gap.reason)).toEqual(['not_assigned', 'not_assigned']);
    // A complete-looking answer from another project's response store is a mismatch.
    const y = answered('x');
    expect(evaluateBarrier(project, 'r1', [g.a, y.a], [g.r, { ...y.r, projectId: 'p2' }]).gaps).toEqual([{ sessionId: 'x', reason: 'response_mismatch' }]);
  });

  it('finds required researchers a delegation leaves out, and skips that would strand one', () => {
    expect(uncoveredByDelegation(project, { assignments: [{ sessionId: 'g', prompt: 'Q' }, { sessionId: 'q', prompt: 'Q' }] })).toEqual(['x']);
    expect(uncoveredByDelegation(project, { assignments: [{ sessionId: 'g', prompt: 'Q' }, { sessionId: 'x', prompt: 'Q' }] })).toEqual([]);

    const g1 = assignment('g', 'pending');
    const g2 = assignment('g', 'pending');
    const x1 = assignment('x', 'pending');
    const q1 = assignment('q', 'pending');
    const run = [g1, g2, x1, q1];
    expect(strandedBySkip(project, run, new Set([q1.id]))).toEqual([]);
    expect(strandedBySkip(project, run, new Set([g1.id]))).toEqual([]);
    expect(strandedBySkip(project, run, new Set([g1.id, g2.id, x1.id]))).toEqual(['g', 'x']);
    expect(strandedBySkip(project, [{ ...g1, state: 'skipped' }, g2, x1], new Set([g2.id]))).toEqual(['g']);
  });

  it('explains what holds the round', () => {
    expect(barrierMessage(2, [{ sessionId: 'g', reason: 'cut_off' }, { sessionId: 'x', reason: 'not_answered' }], (id) => id.toUpperCase())).toBe(
      'Round 2 needs an answer from every required researcher before it goes to the coordinator: G gave only a cut-off answer; X has not answered yet. Paste or resend the missing answer, or stop the project.',
    );
  });
});
