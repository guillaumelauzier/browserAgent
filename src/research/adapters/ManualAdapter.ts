import { checkConversationUrl } from '../platforms';
import type { DispatchOutcome, DispatchRequest, ResearchPlatformAdapter, ResearchSession, SessionCheck } from '../types';

/** Pasted answers above this size are refused (never cut). */
export const MAX_MANUAL_RESPONSE_CHARS = 2_000_000;

/**
 * Manual relay: nothing is typed into or read from the platform's site. The
 * user opens the configured conversation, pastes the prompt, and pastes the
 * answer back (see AssignmentDispatcher.submitManual).
 */
export class ManualAdapter implements ResearchPlatformAdapter {
  readonly transport = 'manual' as const;

  constructor(private readonly now: () => number = Date.now) {}

  async check(session: ResearchSession): Promise<SessionCheck> {
    const r = session.conversationUrl ? checkConversationUrl(session.platform, session.conversationUrl) : { error: 'No conversation URL.' };
    return 'error' in r ? { ok: false, at: this.now(), message: r.error } : { ok: true, at: this.now() };
  }

  async dispatch(session: ResearchSession, _req: DispatchRequest): Promise<DispatchOutcome> {
    if (!session.conversationUrl) return { status: 'failed', message: `${session.name} has no conversation URL.`, retryable: false };
    return {
      status: 'needs_user',
      reason: `Open ${session.name}, paste the prompt, then paste the complete answer back here.`,
      openUrl: session.conversationUrl,
    };
  }
}

/** Validates a pasted answer. Returns the text to store, or an error. */
export function checkManualAnswer(text: unknown): { text: string } | { error: string } {
  if (typeof text !== 'string') return { error: 'Paste the answer as text.' };
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (!clean) return { error: 'The pasted answer is empty.' };
  if (clean.length > MAX_MANUAL_RESPONSE_CHARS) return { error: `The pasted answer is longer than ${MAX_MANUAL_RESPONSE_CHARS} characters. Paste a shorter part, or split it.` };
  return { text: clean };
}
