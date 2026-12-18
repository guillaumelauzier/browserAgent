import type { Delegation, ResearchAssignment, ResearchProject, ResearchResponse, RoundBarrierRecord } from './types';

/**
 * Required researcher completion barrier (#21).
 *
 * A project may name researchers whose answer every research round needs. A
 * round is handed to the coordinator only when each of them has at least one
 * completed answer in that round: an answer that finished normally (or was
 * pasted by the user) and that is recorded against the same project,
 * assignment and session. Skipped, cut-off, uncertain or failed attempts do
 * not count. Pure functions: the orchestrator decides what to do with a gap.
 */

export type BarrierGapReason = 'not_assigned' | 'not_answered' | 'skipped' | 'cut_off' | 'response_mismatch';

export interface BarrierGap {
  sessionId: string;
  reason: BarrierGapReason;
}

export interface BarrierResult {
  satisfied: boolean;
  required: string[];
  /** Required session id → the assignment whose answer satisfies it. */
  answeredBy: Record<string, string>;
  gaps: BarrierGap[];
}

/** The project's required researchers, limited to its researchers. Projects from before #21 have none. */
export function requiredResearchers(p: Pick<ResearchProject, 'researcherIds' | 'requiredResearcherIds'>): string[] {
  return (p.requiredResearcherIds ?? []).filter((id, i, all) => p.researcherIds.includes(id) && all.indexOf(id) === i);
}

const ANSWERED: ResearchResponse['finishReason'][] = ['stop', 'manual'];

/** True when the response is a complete answer to exactly this assignment. */
export function answers(a: ResearchAssignment, r: ResearchResponse | undefined): boolean {
  return !!r && r.id === a.responseId && r.assignmentId === a.id && r.projectId === a.projectId && r.sessionId === a.sessionId && ANSWERED.includes(r.finishReason);
}

export function evaluateBarrier(
  project: Pick<ResearchProject, 'id' | 'researcherIds' | 'requiredResearcherIds'>,
  runId: string,
  assignments: readonly ResearchAssignment[],
  responses: readonly ResearchResponse[],
): BarrierResult {
  const required = requiredResearchers(project);
  const byId = new Map(responses.map((r) => [r.id, r]));
  const mine = assignments.filter((a) => a.runId === runId && a.projectId === project.id && a.kind !== 'coordinate');
  const answeredBy: Record<string, string> = {};
  const gaps: BarrierGap[] = [];
  for (const sessionId of required) {
    const own = mine.filter((a) => a.sessionId === sessionId);
    const done = own.find((a) => a.state === 'completed' && answers(a, a.responseId ? byId.get(a.responseId) : undefined));
    if (done) {
      answeredBy[sessionId] = done.id;
      continue;
    }
    let reason: BarrierGapReason;
    if (!own.length) reason = 'not_assigned';
    else if (own.some((a) => a.state === 'completed')) reason = 'response_mismatch';
    else if (own.every((a) => a.state === 'skipped')) reason = 'skipped';
    else if (own.some((a) => a.state === 'incomplete')) reason = 'cut_off';
    else reason = 'not_answered';
    gaps.push({ sessionId, reason });
  }
  return { satisfied: gaps.length === 0, required, answeredBy, gaps };
}

/** Required researchers the delegation gives no request to. */
export function uncoveredByDelegation(project: Pick<ResearchProject, 'researcherIds' | 'requiredResearcherIds'>, delegation: Pick<Delegation, 'assignments'>): string[] {
  const covered = new Set(delegation.assignments.map((a) => a.sessionId));
  return requiredResearchers(project).filter((id) => !covered.has(id));
}

/**
 * Whether skipping `skipIds` in a round still leaves every required researcher
 * with at least one request that is not skipped. Returns the sessions it would strand.
 */
export function strandedBySkip(project: Pick<ResearchProject, 'researcherIds' | 'requiredResearcherIds'>, runAssignments: readonly ResearchAssignment[], skipIds: ReadonlySet<string>): string[] {
  return requiredResearchers(project).filter((sessionId) => {
    const own = runAssignments.filter((a) => a.sessionId === sessionId && a.kind !== 'coordinate');
    return own.length > 0 && own.every((a) => a.state === 'skipped' || skipIds.has(a.id));
  });
}

const REASON: Record<BarrierGapReason, string> = {
  not_assigned: 'was given no request',
  not_answered: 'has not answered yet',
  skipped: 'was skipped',
  cut_off: 'gave only a cut-off answer',
  response_mismatch: 'has an answer that does not belong to its request',
};

/** What the user sees while the barrier holds a round. */
export function barrierMessage(round: number, gaps: readonly BarrierGap[], name: (id: string) => string): string {
  const parts = gaps.map((g) => `${name(g.sessionId)} ${REASON[g.reason]}`);
  return `Round ${round} needs an answer from every required researcher before it goes to the coordinator: ${parts.join('; ')}. Paste or resend the missing answer, or stop the project.`;
}

export function barrierRecord(result: BarrierResult, at: number): RoundBarrierRecord {
  return { required: result.required, answeredBy: result.answeredBy, satisfiedAt: at };
}
