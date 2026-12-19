/**
 * ChatGPT coordinator adapter (#32).
 *
 * The coordinator conversation is opened only through the authorized flow
 * (the owner's existing conversation, or one the owner created): the first
 * /c/<id> address observed is captured once and never overwritten. Each
 * "Next" carries a wave nonce (assignmentProtocol.nextMessage); a reply is
 * only read as assignments when the conversation is the bound one, the last
 * user message is that exact "Next", and the single envelope in the reply
 * echoes the nonce. Output is bounded; ambiguous, malformed, stale or
 * oversized replies are rejected, never repaired. Context exhaustion is
 * reported for rollover (#31).
 */
import type { ChatInspection } from '../../../shared/types/messages';
import { checkLoopConversationUrl, conversationIdentity, sameConversation } from '../../loop/identity';
import { NONCE_RE, parseWaveEnvelope, type EnvelopeContext, type EnvelopeResult } from '../assignmentProtocol';
import { classifyPage, MAX_NOTICE_REPLY_CHARS, replyMayBeNotice } from './common';
import { findContextExhaustion } from './notices';
import type { AdapterState, Classification, ConversationExpectation, ProviderAdapter, ReplyWatch } from './types';

/** Coordinator replies longer than this are rejected before parsing. */
export const MAX_COORDINATOR_REPLY_CHARS = 400_000;

/* ------------------------------------------------------------------ */
/* Conversation URL capture                                            */
/* ------------------------------------------------------------------ */

export type UrlCapture =
  /** First conversation address observed: store it. */
  | { kind: 'captured'; url: string }
  /** The same conversation as the one already stored. */
  | { kind: 'unchanged'; url: string }
  /** The page is not a conversation yet (a new chat before its first reply): look again later. */
  | { kind: 'pending' }
  /** A different conversation than the stored one: never overwritten. */
  | { kind: 'conflict'; error: string };

/**
 * Captures the coordinator conversation address once. The stored address is
 * never replaced by a different conversation (a redirect, another GPT,
 * project or account); only the owner can change it through configuration.
 */
export function captureConversationUrl(current: string | undefined, observed: string): UrlCapture {
  const obs = conversationIdentity(observed);
  if (current) {
    if (!obs || obs.platform !== 'chatgpt') return { kind: 'pending' };
    if (sameConversation(current, observed)) return { kind: 'unchanged', url: current };
    return { kind: 'conflict', error: 'The page shows a different ChatGPT conversation than the captured coordinator conversation; the captured address is kept. Change it in the project configuration if that is intended.' };
  }
  if (!obs || obs.platform !== 'chatgpt') return { kind: 'pending' };
  const checked = checkLoopConversationUrl('chatgpt', observed);
  return 'url' in checked ? { kind: 'captured', url: checked.url } : { kind: 'pending' };
}

/* ------------------------------------------------------------------ */
/* Context exhaustion (#31)                                            */
/* ------------------------------------------------------------------ */

/** What the page showed when context exhaustion was detected (strongest first). */
export type ExhaustionSource =
  /** The content side's error banner (role="alert" or the profile's error selectors). */
  | 'banner'
  /** A short, finished reply that is itself the notice. */
  | 'reply';

export interface ContextExhaustion {
  exhausted: boolean;
  /**
   * Owner-facing evidence: a fixed sentence plus the matched notice phrase
   * (at most MAX_EVIDENCE_PHRASE_CHARS). Never the surrounding reply text.
   * Always contains "the conversation is full" when exhausted (rolloverFlow
   * reads the trigger from it).
   */
  evidence: string;
  source?: ExhaustionSource;
  /** Structured page signals that agree, e.g. the message box is gone. */
  signals?: string[];
}

/** The fields detection reads; the engine passes a full ChatInspection. */
export type ExhaustionPage = Pick<ChatInspection, 'blocker' | 'lastAssistantText'> & Partial<Pick<ChatInspection, 'generating' | 'composer' | 'research'>>;

/**
 * Whether the coordinator conversation ran out of context (#31).
 *
 * Structured signals first: an error banner the content side reported
 * (never a sign-in or CAPTCHA page, and never a usage limit: those wordings
 * do not match). Then a short, finished reply that is itself the notice:
 * never while the reply is still streaming, never a long reply, and never a
 * phrase that is quoted, asked about, hypothetical or negated
 * (notices.findContextExhaustion). A missing message box is reported as an
 * agreeing signal; it never proves exhaustion on its own.
 */
export function detectContextExhaustion(ins: ExhaustionPage): ContextExhaustion {
  const signals: string[] = [];
  if (ins.composer && !ins.composer.found) signals.push('the message box is not available');
  const b = ins.blocker;
  const banner = b && b.kind !== 'login' && b.kind !== 'captcha' ? b.message : '';
  const fromBanner = banner ? findContextExhaustion(banner) : undefined;
  if (fromBanner) return hit('banner', fromBanner, ['an error banner is shown', ...signals]);
  const reply = ins.lastAssistantText.trim();
  if (reply && reply.length <= MAX_NOTICE_REPLY_CHARS && replyMayBeNotice({ generating: !!ins.generating, ...(ins.research && { research: ins.research }) })) {
    const fromReply = findContextExhaustion(reply);
    if (fromReply) return hit('reply', fromReply, signals);
  }
  return { exhausted: false, evidence: '' };
}

function hit(source: ExhaustionSource, phrase: string, signals: string[]): ContextExhaustion {
  const where = source === 'banner' ? 'error banner' : 'reply';
  return { exhausted: true, evidence: `ChatGPT reports the conversation is full (${where}): "${phrase}"`, source, ...(signals.length && { signals }) };
}

/* ------------------------------------------------------------------ */
/* Assignment extraction                                               */
/* ------------------------------------------------------------------ */

const nonceTag = (nonce: string) => `[bia nonce ${nonce}]`;

/**
 * Strict assignment extraction: a bounded wrapper over parseWaveEnvelope
 * (exactly one envelope, matching nonce, roster-validated researcher IDs,
 * Markdown prompts kept verbatim).
 */
export function extractAssignments(reply: string, ctx: EnvelopeContext, maxChars = MAX_COORDINATOR_REPLY_CHARS): EnvelopeResult {
  if (!NONCE_RE.test(ctx.expectedNonce)) return { kind: 'invalid', error: 'No valid nonce was recorded for the latest "Next"; nothing is read.', warnings: [] };
  if (typeof reply !== 'string' || !reply.trim()) return { kind: 'invalid', error: 'The coordinator sent an empty reply.', warnings: [] };
  if (reply.length > Math.min(maxChars, MAX_COORDINATOR_REPLY_CHARS)) return { kind: 'invalid', error: `The coordinator's reply is longer than ${Math.min(maxChars, MAX_COORDINATOR_REPLY_CHARS)} characters; it was not read.`, warnings: [] };
  return parseWaveEnvelope(reply, ctx);
}

/**
 * Reads the coordinator's finished reply from the page: only from the bound
 * conversation, only when the last user message is the "Next" carrying this
 * round's nonce (otherwise the reply answers something else and is stale).
 */
export function readCoordinatorReply(ins: ChatInspection, expected: ConversationExpectation, c: Classification, ctx: EnvelopeContext): EnvelopeResult {
  const invalid = (error: string): EnvelopeResult => ({ kind: 'invalid', error, warnings: [] });
  if (!sameConversation(ins.url, expected.url)) return invalid('The reply is not from the coordinator conversation.');
  if (c.state !== 'complete' || c.reply === undefined) return invalid('The coordinator reply is not finished.');
  if (!ins.lastUserText.includes(nonceTag(ctx.expectedNonce))) return invalid('The latest message in the conversation is not this round\'s "Next"; the reply is stale or answers something else.');
  return extractAssignments(c.reply, ctx);
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

export const chatgptAdapter: ProviderAdapter = {
  provider: 'chatgpt',
  classify(ins: ChatInspection, expected: ConversationExpectation, watch?: ReplyWatch): Classification {
    const manual = (s: AdapterState) => chatgptAdapter.manualInstructions(s);
    return classifyPage('chatgpt', ins, expected, manual, watch, {
      notice: (page) => {
        const ctx = detectContextExhaustion(page);
        return ctx.exhausted ? { state: 'context_exhausted', evidence: ctx.evidence, manualFallback: manual('context_exhausted') } : undefined;
      },
    });
  },
  manualInstructions(state: AdapterState): string {
    switch (state) {
      case 'login_required':
        return 'Sign in to ChatGPT yourself in this browser profile, open the coordinator conversation, then resume.';
      case 'captcha':
        return 'ChatGPT is asking for a human-verification check. Complete it yourself, then resume. The extension never solves it.';
      case 'quota_limited':
        return 'ChatGPT reached a usage limit. The coordinator is paused until it resets; the extension does not switch accounts to get around it. Resume after the reset.';
      case 'wrong_conversation':
        return 'Open the captured coordinator conversation (Open conversation). The extension never sends to another conversation; change the address in the project configuration if the coordinator moved.';
      case 'context_exhausted':
        return 'The coordinator conversation is full. Start the coordinator rollover (a new generation with a handoff), or open a new conversation yourself and register it, then resume.';
      case 'error':
        return 'ChatGPT shows an error. Read it in the conversation, retry there yourself if appropriate, then resume.';
      case 'unknown':
        return 'The ChatGPT page could not be read (the site may have changed or a dialog covers it). Relay by hand: copy the message, send it in the coordinator conversation, then paste the reply into the dashboard.';
      case 'confirmation_requested':
        return 'The provider asks for confirmation; review it in the coordinator conversation and answer it yourself, or decline it, then resume. The extension never answers it for you.';
      case 'interrupted':
        return "ChatGPT's latest reply was stopped before it finished. Regenerate it yourself in the coordinator conversation, or retry the coordinator, then resume. A stopped reply is never read as finished.";
      case 'generating':
      case 'awaiting_reply':
        return 'ChatGPT is still writing. Nothing to do; the extension keeps waiting.';
      default:
        return 'Check the coordinator conversation, then resume.';
    }
  },
};
