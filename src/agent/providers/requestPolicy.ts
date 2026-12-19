import { AgentError } from '../../shared/types/results';
import type { CompletionRequest, ModelProvider, ModelProviderConfig, RequestLimits, RequestPhase } from '../types';
import { supportsNoThinkSwitch } from './modelOutput';

/**
 * Time limits and reasoning per kind of request (#144). A slow local model is
 * not handled by one long timeout: each phase has its own limit, a streamed
 * answer must start within the first-token limit and keep coming within the
 * idle limit, and a reasoning model is stopped when it reasons too long
 * without starting its answer.
 */

export const DEFAULT_FIRST_TOKEN_MS = 30_000;
export const DEFAULT_IDLE_MS = 20_000;
/** About 1,500 tokens of reasoning: enough for a decision, not for a runaway. */
export const DEFAULT_REASONING_BUDGET_CHARS = 6_000;

export const TIMEOUT_BOUNDS = { min: 5_000, max: 300_000 } as const;
const clampMs = (v: number | undefined, fallback: number) =>
  Math.min(TIMEOUT_BOUNDS.max, Math.max(TIMEOUT_BOUNDS.min, Number.isFinite(v) && v ? Number(v) : fallback));

/** The total limit of a phase: planning and inference have their own settings, falling back to the general timeout. */
export function phaseTotalMs(config: ModelProviderConfig, phase: RequestPhase | undefined): number {
  const t = config.timeouts ?? {};
  if (phase === 'planning') return clampMs(t.planningMs, config.timeoutMs);
  if (phase === 'inference' || phase === 'answer') return clampMs(t.inferenceMs, config.timeoutMs);
  return clampMs(undefined, config.timeoutMs);
}

/** The reasoning mode of a request: 'auto' (and unset) turns Qwen3's reasoning off where it only adds latency. */
export function reasoningFor(config: ModelProviderConfig, phase: RequestPhase | undefined): 'default' | 'off' {
  const mode = config.reasoning ?? 'auto';
  if (mode === 'off') return 'off';
  if (mode === 'default') return 'default';
  // auto: interpreting, planning and writing an answer from data need no chain of thought; decisions keep it, budgeted.
  return phase === 'planning' || phase === 'answer' ? 'off' : 'default';
}

/** The limits of one request. The first-token and idle limits only apply to streamed answers (progress known). */
export function limitsFor(config: ModelProviderConfig, req: Pick<CompletionRequest, 'phase' | 'onProgress'>, reasoning: 'default' | 'off'): RequestLimits {
  const totalMs = phaseTotalMs(config, req.phase);
  const limits: RequestLimits = { totalMs };
  const streamed = !!req.onProgress && config.stream !== false;
  if (streamed) {
    limits.firstTokenMs = Math.min(totalMs, clampMs(config.timeouts?.firstTokenMs, DEFAULT_FIRST_TOKEN_MS));
    limits.idleMs = Math.min(totalMs, clampMs(config.timeouts?.idleMs, DEFAULT_IDLE_MS));
    const budget = config.reasoningBudgetChars ?? DEFAULT_REASONING_BUDGET_CHARS;
    // Only where a retry without reasoning is possible (Qwen3's switch): other models are never cut mid-thought.
    if (reasoning === 'default' && budget > 0 && supportsNoThinkSwitch(config.model)) limits.reasoningChars = budget;
  }
  return limits;
}

/** A provider whose requests get the limits and reasoning of their phase, unless the caller set them. */
export function withRequestPolicy(inner: ModelProvider, config: ModelProviderConfig): ModelProvider {
  return {
    complete: (req) => {
      const reasoning = req.reasoning ?? reasoningFor(config, req.phase);
      return inner.complete({ ...req, reasoning, limits: req.limits ?? limitsFor(config, req, reasoning) });
    },
  };
}

/** Whether an error is a request stopped by the reasoning budget (it can be retried once without reasoning). */
export const isReasoningBudget = (e: unknown): boolean => e instanceof AgentError && (e.details as { reason?: string } | undefined)?.reason === 'reasoning_budget';
