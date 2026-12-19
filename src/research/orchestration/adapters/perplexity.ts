/**
 * Perplexity adapter for persistent researcher sessions (#33).
 *
 * Each researcher works in its own existing Perplexity thread
 * (/search/<id>); any number of independent sessions may exist. The adapter
 * verifies the thread, readiness and completion (including research-mode
 * progress), detects sign-in, CAPTCHA, errors and usage limits, and extracts
 * the structured Drive receipt for the dispatched assignment. On a limit it
 * pauses the researcher: it never switches accounts or sessions to get
 * around one.
 */
import type { ChatInspection } from '../../../shared/types/messages';
import { classifyPage, detectQuota, MAX_NOTICE_REPLY_CHARS } from './common';
import { researcherInstructions } from './researcher';
import type { AdapterState, Classification, ConversationExpectation, ProviderAdapter, ReplyWatch } from './types';

/** Perplexity-specific limit wording ("You've used all your Pro searches for today"). */
const PPLX_QUOTA_RE = /\b(?:used (?:all|up) (?:of )?your (?:\w+ ){0,3}(?:searches|queries|research(?:es)?)|no (?:\w+ ){0,2}(?:searches|queries) (?:left|remaining))\b/i;

function pplxQuota(ins: ChatInspection, newReply: boolean): Classification | undefined {
  const texts = [ins.blocker && ins.blocker.kind !== 'login' && ins.blocker.kind !== 'captcha' ? ins.blocker.message : '', newReply && ins.lastAssistantText.length <= MAX_NOTICE_REPLY_CHARS ? ins.lastAssistantText : ''];
  const hit = texts.find((t) => t && PPLX_QUOTA_RE.test(t));
  if (!hit) return undefined;
  const base = detectQuota({ ...ins, blocker: { kind: 'rate_limit', message: hit } });
  return { state: 'quota_limited', evidence: base?.evidence ?? `Usage limit notice: ${hit.slice(0, 200)}`, manualFallback: researcherInstructions('perplexity', 'quota_limited'), ...(base?.retryAfterMs !== undefined && { retryAfterMs: base.retryAfterMs }) };
}

export const perplexityAdapter: ProviderAdapter = {
  provider: 'perplexity',
  classify(ins: ChatInspection, expected: ConversationExpectation, watch?: ReplyWatch): Classification {
    return classifyPage('perplexity', ins, expected, (s) => perplexityAdapter.manualInstructions(s), watch, { notice: pplxQuota });
  },
  manualInstructions(state: AdapterState): string {
    return researcherInstructions('perplexity', state);
  },
};

