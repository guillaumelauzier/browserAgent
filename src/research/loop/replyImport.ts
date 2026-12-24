import { MAX_INSPECTED_REPLY_CHARS } from '../orchestration/adapters/notices';
import { dispatchOrder, extractExactPrompts, splitFences, type ExactRosterEntry } from './exactExtract';
import { fullWaveProblem } from './poolLaunch';
import type { LoopProjectDetail } from './types';

export interface ReplyImport {
  expectedUpdatedAt: number;
  registryRevision: number;
  reply: string;
}

export function canImportFirstReply({ project: p, rounds, assignments, turns }: LoopProjectDetail): boolean {
  if (!p.orchestration || !p.initializedAt || p.config.protocol !== 'exact' ||
      !['awaiting_user', 'paused'].includes(p.status) || p.stopRequestedAt !== undefined ||
      p.pendingTurnId || p.attentionHold || p.exactPoolLaunch?.pendingReply || assignments.length ||
      turns.some(t => t.session !== 'coordinator' || ['submitted','submitting','uncertain'].includes(t.state) ||
        (t.state !== 'replied' && (t.submittedAt !== undefined || t.ack || t.attemptLog?.some(a => a.outcome !== 'not_sent'))))) return false;
  if (!rounds.length) return !p.currentRoundId && p.phase === 'ready' && !p.exactPoolLaunch?.briefing;
  const r = rounds[0]!;
  return rounds.length === 1 && r.seq === 1 && r.id === p.currentRoundId && r.state === 'rejected' &&
    !!r.exact && !r.exact.recordedAt && !r.exact.replyFingerprint && !r.exact.baseline &&
    turns.some(t => t.id === r.turnIds.at(-1) && t.state === 'replied' && !!t.error);
}

/** Both the local preview and the worker parse the original string. Never trust client assignments. */
export function previewReply(reply: string, roster: readonly ExactRosterEntry[]) {
  if (typeof reply !== 'string' || !reply.trim() || reply.length > MAX_INSPECTED_REPLY_CHARS)
    return { error: 'Paste a complete coordinator reply of up to one million characters.' };
  if (roster.length !== 8 || roster.some(r => !r.usable) || new Set(roster.map(r => r.id)).size !== 8)
    return { error: 'Review the eight enabled researcher conversations first.' };
  // splitFences ends with a text segment for every closed fence, even at EOF.
  if (splitFences(reply).at(-1)?.kind === 'block') return { error: 'A code block is unfinished. Copy the complete reply.' };
  const result = extractExactPrompts({ text: reply }, roster);
  const problem = fullWaveProblem(result, roster.map(r => r.id));
  if (problem) return { error: problem };
  if (result.warnings.length || !['json', 'code_block'].includes(result.format))
    return { error: 'Use eight labelled fenced code blocks or one unambiguous JSON assignment list.' };
  if (new Set(result.prompts.map(x => x.text.replace(/\s+/g, ' ').trim())).size !== 8)
    return { error: 'Two assignments contain the same prompt. Review the original reply.' };
  return { prompts: dispatchOrder(result.prompts, roster) };
}
