import { MAX_INSPECTED_REPLY_CHARS } from '../orchestration/adapters/notices';
import { dispatchOrder, extractExactPrompts, splitFences, type ExactRosterEntry } from './exactExtract';
import { fullWaveProblem } from './poolLaunch';
import type { LoopProjectDetail, LoopProject, LoopRound } from './types';

export interface ReplyImport {
  expectedUpdatedAt: number;
  registryRevision: number;
  reply: string;
}

// Older workers can consume pendingReply into a local adopt turn before Drive
// listing succeeds. Request 1 then exists even though no assignment was sent.
export function awaitingImportedDispatch(p: LoopProject, round?: LoopRound): boolean {
  return p.exactPoolLaunch?.pendingReply !== undefined ||
    (!!round && p.currentRoundId === round.id && round.exact?.source === 'import' &&
      round.state === 'requesting' && round.exact.recordedAt === undefined);
}

/** A first-wave recovery must never replace a possibly submitted turn. */
function firstReplyRecoveryProblem({ project: p, assignments, turns }: LoopProjectDetail): string | undefined {
  if (!p.initializedAt || p.config.protocol !== 'exact' || !['awaiting_user', 'paused'].includes(p.status))
    return 'First-reply recovery needs an initialized, held Exact loop.';
  if (p.stopRequestedAt !== undefined) return 'The loop is stopping.';
  if (p.pendingTurnId || p.attentionHold) return 'Resolve the pending coordinator turn or session hold first.';
  if (p.exactPoolLaunch?.pendingReply !== undefined) return 'An approved reply is already waiting for preflight. Resume to continue it.';
  if (assignments.length ||
      turns.some(t => t.session !== 'coordinator' || ['submitted','submitting','uncertain'].includes(t.state) ||
        (t.state !== 'replied' && (t.submittedAt !== undefined || t.ack || t.attemptLog?.some(a => a.outcome !== 'not_sent')))))
    return 'Existing assignments or possibly submitted turns need reconciliation first.';
  return undefined;
}

/** Resume may re-read a held first reply, never send a new briefing or Next. */
export function canRetryFirstExactRead(detail: LoopProjectDetail): boolean {
  const p = detail.project;
  return !firstReplyRecoveryProblem(detail) && !detail.rounds.length && !p.currentRoundId &&
    p.phase === 'ready' && !p.exactPoolLaunch?.briefing;
}

export function firstReplyImportProblem(detail: LoopProjectDetail): string | undefined {
  const { project: p, rounds, turns } = detail;
  if (!p.orchestration) return 'Link the saved researcher pool first.';
  const problem = firstReplyRecoveryProblem(detail);
  if (problem) return problem;
  if (canRetryFirstExactRead(detail)) return undefined;
  const r = rounds[0];
  if (rounds.length === 1 && r && r.seq === 1 && r.id === p.currentRoundId && r.state === 'rejected' &&
    !!r.exact && !r.exact.recordedAt && !r.exact.replyFingerprint && !r.exact.baseline &&
    turns.some(t => t.id === r.turnIds.at(-1) && t.state === 'replied' && !!t.error)) return undefined;
  return 'Only an unread or rejected first-wave reply can be imported. Review existing work.';
}

export function canImportFirstReply(detail: LoopProjectDetail): boolean {
  return !firstReplyImportProblem(detail);
}

/** Both the local preview and the worker parse the original string. Never trust client assignments. */
export function previewReply(reply: string, roster: readonly ExactRosterEntry[], projectId?: string) {
  if (typeof reply !== 'string' || !reply.trim() || reply.length > MAX_INSPECTED_REPLY_CHARS)
    return { error: 'Paste a complete coordinator reply of up to one million characters.' };
  const enabled = roster.filter((r) => r.usable);
  const required = enabled.filter((r) => r.required !== false);
  if (!required.length || new Set(roster.map((r) => r.id)).size !== roster.length)
    return { error: 'Review the enabled researcher conversations first.' };
  // splitFences ends with a text segment for every closed fence, even at EOF.
  if (splitFences(reply).at(-1)?.kind === 'block') return { error: 'A code block is unfinished. Copy the complete reply.' };
  const result = extractExactPrompts({ text: reply, ...(projectId !== undefined && { projectId }) }, roster);
  const problem = fullWaveProblem(result, required.map((r) => r.id), enabled.map((r) => r.id));
  if (problem) return { error: problem };
  if (result.warnings.length || !['json', 'code_block'].includes(result.format))
    return { error: 'Use labelled fenced code blocks or one unambiguous JSON assignment list.' };
  if (new Set(result.prompts.map(x => x.text.replace(/\s+/g, ' ').trim())).size !== result.prompts.length)
    return { error: 'Two assignments contain the same prompt. Review the original reply.' };
  return { prompts: dispatchOrder(result.prompts, roster) };
}
