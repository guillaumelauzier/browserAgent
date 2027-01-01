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
import { classifyPage, detectQuota, MAX_NOTICE_REPLY_CHARS, replyMayBeNotice } from './common';
import { PPLX_QUOTA_RE } from './notices';
import { researcherInstructions } from './researcher';
import type { AdapterState, Classification, ConversationExpectation, ProviderAdapter, ReplyWatch } from './types';

export function detectPerplexityQuota(ins: ChatInspection, newReply: boolean): ReturnType<typeof detectQuota> {
  const blocker = ins.blocker;
  if (blocker?.kind === 'login' || blocker?.kind === 'captcha') return undefined;
  const reply = ins.lastAssistantText.trim();
  const hit = [blocker?.message, newReply && replyMayBeNotice(ins) && reply.length <= MAX_NOTICE_REPLY_CHARS ? reply : undefined]
    .find((text) => text && PPLX_QUOTA_RE.test(text.trim()));
  return hit ? detectQuota({ ...ins, blocker: { kind: 'rate_limit', message: hit } }) : detectQuota(ins, newReply);
}

function pplxQuota(ins: ChatInspection, newReply: boolean): Classification | undefined {
  const quota = detectPerplexityQuota(ins, newReply);
  return quota && { state: 'quota_limited', ...quota, manualFallback: researcherInstructions('perplexity', 'quota_limited') };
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

