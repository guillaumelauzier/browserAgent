/**
 * Stalled researchers (#33, #34): a submitted prompt whose page shows no new
 * text for a long time. A warning for the owner, never an action: nothing is
 * typed, resent or cancelled, and the response time limit still decides when
 * the loop stops waiting. A page can be quiet for good reasons (a long
 * research step), so the wording stays open.
 */
import type { ChatInspection } from '../../shared/types/messages';
import type { ChatTurn } from './types';

/** No new text for this long: worth a look. */
export const STALL_AFTER_MS = 15 * 60_000;
/** Deep research pages can show one step for longer. */
export const STALL_AFTER_RESEARCH_MS = 30 * 60_000;
/** Progress is written at most this often, so a streaming answer does not cause a write per step. */
const WRITE_EVERY_MS = 60_000;

export interface ReplyWatch {
  /** What the page showed at `at`. */
  mark: string;
  at: number;
  /** When the owner was told. */
  stalledAt?: number;
}

export type WatchChange = 'saved' | 'stalled' | 'resumed' | undefined;

/** Updates `turn.watch`. Any result but undefined must be saved. */
export function watchReply(turn: ChatTurn, page: Pick<ChatInspection, 'assistantCount' | 'generating' | 'research'>, textMark: string, now: number): WatchChange {
  const mark = `${page.assistantCount}|${page.generating}|${page.research?.state ?? ''}|${textMark}`;
  const w = turn.watch;
  if (!w) {
    turn.watch = { mark, at: now };
    return 'saved';
  }
  if (w.mark !== mark) {
    if (w.stalledAt === undefined && now - w.at < WRITE_EVERY_MS) return undefined;
    turn.watch = { mark, at: now };
    return w.stalledAt === undefined ? 'saved' : 'resumed';
  }
  if (w.stalledAt !== undefined || now - w.at < (page.research?.state === 'running' ? STALL_AFTER_RESEARCH_MS : STALL_AFTER_MS)) return undefined;
  w.stalledAt = now;
  return 'stalled';
}
