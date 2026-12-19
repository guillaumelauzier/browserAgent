/**
 * Settle notifications from research chat pages (#174).
 *
 * The content script of a chat tab that the loop is waiting on reports, once,
 * when the reply has stopped (nothing generating, page quiet). The background
 * then steps the loop at once instead of at its next poll. The message carries
 * no data and decides nothing: the engine still reads the page and applies its
 * full completion rule, so a spurious notification only causes an early read.
 * Notifications are coalesced so a busy or hostile page cannot drive the loop
 * faster than one step per `minGapMs`.
 */
import { isChatSettledMessage } from '../../shared/types/messages';

export interface SettleSender {
  id?: string;
  tab?: { id?: number };
  frameId?: number;
}

export interface SettleWakeOptions {
  runtimeId: string;
  /** Steps the loop now (the background's `schedule(0)`). */
  wake: () => void;
  minGapMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

export interface SettleWake {
  /** True when `msg` was a settle notification from our content script in a tab (handled or coalesced). */
  handle(msg: unknown, sender: SettleSender): boolean;
  readonly stats: { accepted: number; coalesced: number; rejected: number };
}

export function createSettleWake(o: SettleWakeOptions): SettleWake {
  const minGap = o.minGapMs ?? 1_000;
  const now = o.now ?? Date.now;
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  let last = Number.NEGATIVE_INFINITY;
  let pending = false;
  const stats = { accepted: 0, coalesced: 0, rejected: 0 };
  const fire = () => {
    pending = false;
    last = now();
    o.wake();
  };
  return {
    stats,
    handle(msg, sender) {
      if (!isChatSettledMessage(msg)) return false;
      // Only our own content script, running in the top frame of a tab.
      if (sender.id !== o.runtimeId || typeof sender.tab?.id !== 'number' || (sender.frameId !== undefined && sender.frameId !== 0)) {
        stats.rejected += 1;
        return true;
      }
      if (pending) {
        stats.coalesced += 1;
        return true;
      }
      const wait = last + minGap - now();
      stats.accepted += 1;
      if (wait <= 0) fire();
      else {
        pending = true;
        setTimer(fire, wait);
      }
      return true;
    },
  };
}
