/**
 * Local, deterministic token estimates for the research context budget (#133).
 *
 * No tokenizer is downloaded or bundled: each provider family gets a
 * conservative characters-per-token heuristic, chosen to over-estimate
 * (block a little early) rather than under-estimate (send over budget):
 *
 * * ASCII characters: `ceil(asciiChars / charsPerToken)` per message. The
 *   ratios sit below each family's typical English average (about 4 for the
 *   OpenAI, Gemini, Grok and Llama-based Perplexity tokenizers, about 3.3
 *   for DeepSeek), so ordinary prose and code are over-counted.
 * * Every other code point (accented letters, CJK, emoji, …) counts as one
 *   whole token, since byte-level tokenizers rarely merge them.
 * * Chat framing: `perMessageTokens` per message and `perRequestTokens` once
 *   (role markers and reply priming).
 *
 * This is an estimate, not the provider's count: the provider's own "context
 * too long" refusal is still recognised (see limits.ts). A platform without a
 * known tokenizer family (`custom`) has no estimator; its budget stays in
 * characters.
 */
import type { DispatchRequest, ResearchPlatform, TokenFamily } from './types';

export type { TokenFamily };

export interface TokenEstimator {
  family: TokenFamily;
  /** Shown to the user next to an estimate. */
  label: string;
  /** ASCII characters counted per token (lower is more conservative). */
  charsPerToken: number;
  perMessageTokens: number;
  perRequestTokens: number;
}

const estimator = (family: TokenFamily, label: string, charsPerToken: number): TokenEstimator => ({ family, label, charsPerToken, perMessageTokens: 4, perRequestTokens: 3 });

/** Per configured platform; `undefined`: no estimator, characters are the fallback. */
export const TOKEN_ESTIMATORS: Readonly<Record<ResearchPlatform, TokenEstimator | undefined>> = {
  chatgpt: estimator('openai', 'OpenAI', 3),
  gemini: estimator('gemini', 'Gemini', 3),
  perplexity: estimator('perplexity', 'Perplexity', 3),
  grok: estimator('grok', 'Grok', 3),
  deepseek: estimator('deepseek', 'DeepSeek', 2.5),
  custom: undefined,
};

export function tokenEstimatorFor(platform: ResearchPlatform): TokenEstimator | undefined {
  return TOKEN_ESTIMATORS[platform];
}

/** Estimated tokens of one text, without chat framing. */
export function estimateTextTokens(text: string, est: TokenEstimator): number {
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) < 0x80) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / est.charsPerToken) + other;
}

/** Estimated tokens of a whole request: every message, the replayed conversation included, plus framing. */
export function estimateRequestTokens(messages: DispatchRequest['messages'], est: TokenEstimator): number {
  let n = est.perRequestTokens;
  for (const m of messages) n += est.perMessageTokens + estimateTextTokens(m.content, est);
  return n;
}
