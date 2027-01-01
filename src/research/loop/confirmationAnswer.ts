/**
 * Acting on a provider confirmation request in the research loop (Milestone
 * 03, #33). The decision is replyHold's (./sessionAttention.ts, through
 * ./confirmationPolicy.ts); this module only gathers what the decision needs
 * and carries out the one automatic answer the owner's `auto_exact` policy
 * allows, through the dispatch ledger:
 *
 *  1. the ledger entry is written on the turn BEFORE anything is pressed
 *     (write-ahead, outcome `answering`), so a crash, a reload or a repeated
 *     request can never lead to a second automatic answer;
 *  2. the content side presses the single affirmative button inside the
 *     confirmation container, only if the page still shows the exact request
 *     that was checked (ChatPage.confirm);
 *  3. the outcome is recorded; anything but `answered` holds for the owner.
 *
 * Kept out of ResearchLoopEngine.ts so the engine change is the single
 * replyHold call site.
 */
import { AgentError, toActionError } from '../../shared/types/results';
import type { ChatPlatformId } from '../../shared/types/messages';
import type { ChatDriver } from './ChatDriver';
import { approvedOperation, normalizePolicy, type ConfirmationInput, type ConfirmationReview } from './confirmationPolicy';
import { recordConfirmationIntent, type ConfirmationLedgerEntry } from './dispatch';
import type { LoopRepository } from './LoopRepository';
import type { SessionAttention } from './sessionAttention';
import type { ChatTurn, LoopAssignment, LoopEventLevel, LoopProject } from './types';

/** Every confirmation answered for the assignment, across its turns (the in-memory `turn` wins over its stored copy). */
async function assignmentLedger(repo: Pick<LoopRepository, 'getTurn'>, a: Pick<LoopAssignment, 'turnIds'>, turn: Pick<ChatTurn, 'id' | 'confirmations'>): Promise<ConfirmationLedgerEntry[]> {
  const others = await Promise.all(a.turnIds.filter((id) => id !== turn.id).map((id) => repo.getTurn(id).catch(() => undefined)));
  return [...others.flatMap((t) => t?.confirmations ?? []), ...(turn.confirmations ?? [])];
}

/** The policy context for replyHold: platform, the project's policy, the approved assignment and its ledger. */
export async function confirmationContext(
  repo: Pick<LoopRepository, 'getAssignment' | 'getTurn'>,
  p: Pick<LoopProject, 'providerConfirmations'>,
  turn: Pick<ChatTurn, 'id' | 'assignmentId' | 'session' | 'confirmations'>,
  platform: ChatPlatformId,
): Promise<Omit<ConfirmationInput, 'confirmation'>> {
  const a = turn.assignmentId && turn.session !== 'coordinator' ? await repo.getAssignment(turn.assignmentId).catch(() => undefined) : undefined;
  return {
    platform,
    ...(p.providerConfirmations && { policy: p.providerConfirmations }),
    ...(a && { approved: approvedOperation(a, p.providerConfirmations), ledger: await assignmentLedger(repo, a, turn) }),
  };
}

export interface ConfirmationActDeps {
  repo: Pick<LoopRepository, 'getAssignment' | 'getTurn' | 'putTurn'>;
  chat: Pick<ChatDriver, 'confirm'>;
  now: () => number;
  event: (level: LoopEventLevel, message: string) => Promise<void>;
}

/**
 * Answers the confirmation once. Returns undefined when it was answered (the
 * turn keeps waiting for the reply), or the attention to hold with.
 */
export async function answerConfirmation(
  d: ConfirmationActDeps,
  turn: ChatTurn,
  tabId: number,
  platform: ChatPlatformId,
  label: string,
  requestText: string,
  decision: { answer: string; review: ConfirmationReview; attention: SessionAttention },
): Promise<SessionAttention | undefined> {
  const fail = (why: string): SessionAttention => ({ ...decision.attention, message: `${why} ${decision.attention.message}` });
  const a = turn.assignmentId ? await d.repo.getAssignment(turn.assignmentId) : undefined;
  if (!a) return fail('The assignment could not be read, so the confirmation was not answered.');
  // Re-checked against the stored ledger right before acting: never a second answer.
  if ((await assignmentLedger(d.repo, a, turn)).length) return fail('A confirmation was already answered for this assignment (repeated confirmation), so this one was not answered.');
  if (!d.chat.confirm) return fail('This browser driver cannot press answer buttons, so the confirmation was not answered.');
  // Write-ahead on the turn (the engine's own object), persisted before anything is pressed.
  const entry = recordConfirmationIntent((turn.confirmations ??= []), { at: d.now(), fingerprint: decision.review.fingerprint, turnId: turn.id });
  turn.updatedAt = d.now();
  await d.repo.putTurn(turn);

  let outcome: 'answered' | 'unclear' | 'refused';
  let option: string | undefined;
  let reason: string | undefined;
  try {
    const r = await d.chat.confirm(tabId, platform, requestText, turn.url);
    outcome = r.outcome;
    option = r.option;
    reason = r.reason;
  } catch (e) {
    // Whether the button was pressed is unknown: never retried, held for the owner.
    outcome = 'unclear';
    reason = toActionError(e).message;
  }
  entry.outcome = outcome;
  if (option) entry.option = option.slice(0, 80);
  if (reason) entry.note = reason.slice(0, 300);
  turn.updatedAt = d.now();
  await d.repo.putTurn(turn);

  if (outcome === 'answered') {
    await d.event('warning', `${label}: answered the provider's confirmation with "${option ?? decision.answer}" once, under this project's "answer exact matches" policy. Operation: ${decision.review.summary}. Any further confirmation for this assignment waits for you.`);
    return undefined;
  }
  const why = outcome === 'refused' ? `The automatic answer was not given (${reason ?? 'refused'}); nothing was pressed.` : `The answer button was pressed but the page did not confirm it (${reason ?? 'unclear'}); check the conversation.`;
  await d.event('warning', `${label}: ${why}`);
  return fail(why);
}

/** Puts the review on the held session so the owner sees the parsed operation and its checks. */
export function attachReview(p: LoopProject, turn: Pick<ChatTurn, 'session' | 'researcherId'>, review: ConfirmationReview | undefined): boolean {
  const s = review && p.attentionHold?.sessions.find((x) => x.session === turn.session && x.researcherId === turn.researcherId && x.kind === 'provider_confirmation');
  if (!s) return false;
  s.review = review;
  return true;
}

/**
 * Sets the project's provider-confirmation policy (owner action, local only),
 * under the loop's lock and by compare-and-set on the mode the owner saw. A
 * change of mode is written to the timeline.
 */
export function setConfirmationPolicy(
  engine: { withLoop<T>(id: string, fn: (p: LoopProject, io: { save(p: LoopProject): Promise<void>; event(p: LoopProject, level: LoopEventLevel, message: string): Promise<void> }) => Promise<T>): Promise<T> },
  req: { id: string; mode: unknown; folderName?: unknown; expectedMode: unknown },
  now: () => number = Date.now,
): Promise<LoopProject> {
  return engine.withLoop(req.id, async (p, io) => {
    const current = p.providerConfirmations?.mode ?? 'ask';
    if (req.expectedMode !== current) throw new AgentError('INVALID_STATE', `The confirmation policy is now "${current}", not "${String(req.expectedMode)}". Refresh before changing it.`);
    const next = normalizePolicy({ mode: req.mode, folderName: req.folderName }, now());
    if (typeof next === 'string') throw new AgentError('INVALID_ACTION', next);
    if (next.mode === 'ask' && !next.folderName) delete p.providerConfirmations;
    else p.providerConfirmations = next;
    await io.save(p);
    if (next.mode !== current)
      await io.event(p, 'warning', next.mode === 'auto_exact' ? 'Provider confirmations: Perplexity requests that exactly match the approved assignment will be answered "yes" once, automatically. Everything else still waits for you.' : 'Provider confirmations: every request waits for you (default).');
    return p;
  });
}
