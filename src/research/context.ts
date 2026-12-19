/**
 * Coordinator (and researcher) context across research rounds (issue #23).
 *
 * API sessions are stateless: every request replays the session's earlier
 * exchanges in this project from local storage. Manual relays rely on the
 * platform's own chat to keep history, so they normally send only the new
 * request. That breaks silently when the chat that receives the next round is
 * not the one that saw the earlier rounds: the session switched from API to
 * manual relay, or its conversation URL was changed to a new chat. Each
 * stored answer therefore records where it was delivered (`via`), and a relay
 * into a chat that has not seen some earlier exchanges carries them in full,
 * oldest first, ahead of the new request. Nothing is shortened or dropped.
 */
import type { PriorExchange } from './prompts';
import type { ResearchAssignment, ResearchProjectDetail, ResponseVia, SessionTransport } from './types';
import { GAP, invisibleTolerant } from '../shared/util/text';

export interface ContextExchange extends PriorExchange {
  assignmentId: string;
  round: number;
  receivedAt: number;
  via?: ResponseVia;
}

/**
 * Completed exchanges of the same kind with the same session in this project,
 * in conversation order: by round, then by when the answer arrived. (Ordering
 * by `updatedAt` would move an exchange whenever its record is touched.)
 */
export function priorExchanges(detail: Pick<ResearchProjectDetail, 'runs' | 'assignments' | 'responses'>, a: Pick<ResearchAssignment, 'id' | 'sessionId' | 'kind'>): ContextExchange[] {
  const rounds = new Map(detail.runs.map((r) => [r.id, r.round]));
  const responses = new Map(detail.responses.map((r) => [r.id, r]));
  const kind = a.kind ?? 'research';
  const out: ContextExchange[] = [];
  for (const x of detail.assignments) {
    if (x.id === a.id || x.sessionId !== a.sessionId || (x.kind ?? 'research') !== kind || x.state !== 'completed' || !x.responseId) continue;
    const r = responses.get(x.responseId);
    if (!r) continue;
    out.push({ assignmentId: x.id, prompt: x.prompt, answer: r.text, round: rounds.get(x.runId ?? '') ?? 0, receivedAt: r.receivedAt, ...(r.via && { via: r.via }) });
  }
  return out.sort((p, q) => p.round - q.round || p.receivedAt - q.receivedAt);
}

/** The chat a manual relay goes into now. */
export interface RelayChat {
  transport: SessionTransport;
  conversationUrl?: string;
}

/**
 * Whether an exchange happened in `chat`. Answers stored before #23 have no
 * `via`; they are assumed to have happened there (the previous behaviour).
 */
export function seenIn(e: Pick<ContextExchange, 'via'>, chat: RelayChat): boolean {
  if (!e.via) return true;
  return e.via.transport === 'manual' && chat.transport === 'manual' && (e.via.conversationUrl ?? '') === (chat.conversationUrl ?? '');
}

/**
 * Earlier exchanges `chat` has not seen. A chat that holds an exchange is
 * assumed to hold everything before it: the relay text that produced that
 * exchange carried any missing earlier exchanges (`recapRelayText`).
 * `fresh`: the chat has seen nothing of this project (needs the instructions).
 */
export function unseenBy(prior: ContextExchange[], chat: RelayChat): { unseen: ContextExchange[]; fresh: boolean } {
  let last = -1;
  prior.forEach((e, i) => {
    if (seenIn(e, chat)) last = i;
  });
  return { unseen: prior.slice(last + 1), fresh: last === -1 };
}

/** Stops replayed text from closing the recap block early. */
/** Escapes `<` of any open/close variant, spaced or split by invisible format characters (#13). */
const BLOCK_TAG = new RegExp(`<(?=${GAP}\\/?${GAP}${invisibleTolerant('earlier_exchange')})`, 'giu');
const escapeBlock = (s: string) => s.replace(BLOCK_TAG, '&lt;');

/**
 * Relay text for a chat that has not seen `unseen` earlier exchanges. The
 * instructions are included when the chat has seen nothing of this project.
 */
export function recapRelayText(opts: { system?: string; unseen: ContextExchange[]; prompt: string; includeSystem: boolean }): string {
  const parts: string[] = [];
  if (opts.includeSystem && opts.system) parts.push(opts.system, '', '---', '');
  parts.push(
    `This conversation has not seen ${opts.unseen.length} earlier exchange(s) of this project (they happened in another conversation or over the API). Here they are in full, oldest first. Treat them as your own earlier conversation and continue from them.`,
    '',
  );
  opts.unseen.forEach((e, i) => {
    parts.push(`<earlier_exchange n="${i + 1}" round="${e.round}">`, 'Request:', escapeBlock(e.prompt), '', 'Your reply:', escapeBlock(e.answer), '</earlier_exchange>', '');
  });
  parts.push('---', '', opts.prompt);
  return parts.join('\n');
}
