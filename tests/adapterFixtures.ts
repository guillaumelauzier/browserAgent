/**
 * Synthetic page observations for the provider adapter tests (#32–#34).
 * URLs come from orchestrationFixtures; nothing here is a real conversation.
 */
import { conversationKey, promptFingerprint } from '../src/research/loop/dispatch';
import type { SubmitTurn } from '../src/research/orchestration/adapters/types';
import type { ChatInspection } from '../src/shared/types/messages';

export const MARKER = 'bia-0123456789ab';

/** An idle, signed-in conversation page with one exchange and an empty composer. */
export function inspection(url: string, over: Partial<ChatInspection> = {}): ChatInspection {
  return {
    url,
    title: 'Fixture conversation',
    composer: { found: true, length: 0 },
    canSend: false,
    generating: false,
    userCount: 1,
    assistantCount: 1,
    lastUserText: 'earlier question',
    markers: [],
    lastAssistantText: 'earlier answer',
    quietMs: 10_000,
    ...over,
  };
}

/** A recorded, sealed turn as the dispatch ledger (#39) keeps it. */
export function sealedTurn(url: string, text = `[Research task · ref ${MARKER}] Fixture prompt`, over: Partial<SubmitTurn> = {}): SubmitTurn {
  return { text, url, marker: MARKER, fingerprint: promptFingerprint(text), conversationKey: conversationKey(url)!, ...over };
}
