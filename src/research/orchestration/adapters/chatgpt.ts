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
import { ASSIGNMENT_PROTOCOL, NONCE_RE, parseWaveEnvelope, type EnvelopeContext, type EnvelopeResult } from '../assignmentProtocol';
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
/* Cut-off replies (item 25)                                           */
/* ------------------------------------------------------------------ */

/**
 * What the owner does when the coordinator's reply was cut off. The extension
 * never presses ChatGPT's "Continue generating" itself, never asks for a
 * correction and never reads a partial envelope.
 */
export const CUT_OFF_INSTRUCTIONS =
  "The coordinator's reply was cut off. Ask it to continue in the conversation (ChatGPT's \"Continue generating\" button, if shown), then resume: the finished reply is read then. The extension never presses Continue itself. If the coordinator answered in a new message instead, use \"Ask coordinator again\".";

/** ChatGPT's continue control, as its label reaches the page text or a notice ("Continue generating", "Continue"). */
const CONTINUE_CONTROL_RE = /\bcontinue generating\b/i;
/** A Markdown code fence line: ``` with an optional language, nothing else. */
const FENCE_LINE_RE = /^\s*```[\w-]*\s*$/;
/** Where an envelope starts: its protocol name or its type. */
const ENVELOPE_RE = new RegExp(`${ASSIGNMENT_PROTOCOL.replace(/[./]/g, '\\$&')}|"(?:research_assignments|research_complete|research_delegation)"`);

/** The page fields cut-off detection reads (`interrupted` is a newer, optional content-side signal). */
export type CutOffPage = Pick<ChatInspection, 'lastAssistantText'> & Partial<Pick<ChatInspection, 'blocker'>> & { interrupted?: unknown };

/**
 * Why a coordinator reply looks cut off, or undefined. Structure first:
 *  - an odd number of code-fence lines (a ```json block that never closes);
 *  - an envelope (`bia.assignments/v2` or its type) whose JSON object is still
 *    open, or inside a string, when the text ends. A structure that is closed
 *    by a fence line is malformed, not cut off, and gets the usual correction;
 * then page signals:
 *  - a "Continue generating" control whose label reached the reply text or a
 *    notice, or the content side's `interrupted` signal.
 * Pure; reads only the latest reply and the page notices.
 */
export function detectCutOffReply(page: CutOffPage): string | undefined {
  const text = page.lastAssistantText ?? '';
  if (!text.trim()) return undefined;
  const lines = text.split('\n');
  if (lines.filter((l) => FENCE_LINE_RE.test(l)).length % 2 === 1) return 'a code block is not closed';
  const m = ENVELOPE_RE.exec(text);
  if (m) {
    // The envelope's own opening brace: the last one starting a line before the match, else the nearest one.
    const before = text.slice(0, m.index);
    let open = -1;
    for (const x of before.matchAll(/(^|\n)[ \t]*\{/g)) open = x.index + x[0].length - 1;
    if (open < 0) open = before.lastIndexOf('{');
    if (open >= 0 && structureOpenAtEnd(text, open)) return 'the assignment envelope ends mid-structure';
  }
  const tail = text.slice(-300);
  if (CONTINUE_CONTROL_RE.test(tail) || CONTINUE_CONTROL_RE.test(page.blocker?.message ?? '')) return 'ChatGPT shows "Continue generating"';
  if (typeof page.interrupted === 'string' && page.interrupted.trim()) return 'ChatGPT reports the response was stopped';
  return undefined;
}

/** Whether the JSON value starting at `from` is still open when the text ends (a fence line ends the scan as "closed"). */
function structureOpenAtEnd(text: string, from: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth <= 0) return false;
    } else if (ch === '\n' && FENCE_LINE_RE.test(text.slice(i + 1, text.indexOf('\n', i + 1) < 0 ? undefined : text.indexOf('\n', i + 1)))) return false;
  }
  return depth > 0 || inString;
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
  // Callers check detectCutOffReply first and hold for the owner; a partial envelope is never parsed here either.
  const cut = detectCutOffReply({ lastAssistantText: c.reply });
  if (cut) return invalid(`The coordinator's reply was cut off (${cut}); it was not read.`);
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
    const c = classifyPage('chatgpt', ins, expected, manual, watch, {
      notice: (page) => {
        const ctx = detectContextExhaustion(page);
        return ctx.exhausted ? { state: 'context_exhausted', evidence: ctx.evidence, manualFallback: manual('context_exhausted') } : undefined;
      },
    });
    // A reply that stopped mid-envelope is not finished (item 25): never read, never corrected; the owner continues it.
    if (c.state === 'complete') {
      const cut = detectCutOffReply(ins);
      if (cut) return { state: 'generating', evidence: `The reply was cut off: ${cut}.`, manualFallback: CUT_OFF_INSTRUCTIONS };
    }
    return c;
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
