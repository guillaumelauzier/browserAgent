/**
 * Timing and context limits for research requests (issue #6, M6-HARDEN).
 *
 * Three settings, deliberately kept apart because they bound different things:
 *
 * * **Request timeout** (`SessionApiConfig.timeoutMs`, per session): how long
 *   one API request may wait for its answer. Expiry makes the attempt
 *   `uncertain` (the platform may have received the prompt); it is never
 *   re-sent automatically.
 * * **Round deadline** (`ResearchProject.roundDeadlineMs`, per project,
 *   optional): how long a research round may collect answers, counted from
 *   when its requests were approved for sending. Expiry stops waiting
 *   (requests still in flight are cancelled and become `uncertain`), sends
 *   nothing new automatically, and hands the decision to the user.
 * * **Context budget** (`SessionApiConfig.contextBudgetChars`, per session,
 *   optional): the most characters one request may carry, the full replayed
 *   conversation included. A request over budget is not sent, and a
 *   provider's own "context too long" refusal is recognised. Both set an
 *   explicit `ContextOverflow` on the assignment; nothing is ever shortened.
 *   A budget in estimated tokens (`contextBudgetTokens`, #133) can be set
 *   too, for platforms with a token estimator (tokens.ts); characters remain
 *   the fallback where there is none.
 *
 * Everything here is deterministic and free of I/O so it can be tested with
 * a fake clock.
 */
import { estimateRequestTokens, tokenEstimatorFor } from './tokens';
import type { ContextOverflow, DispatchRequest, ResearchPlatform, ResearchRun, SessionApiConfig } from './types';

export const DEFAULT_RESEARCH_TIMEOUT_MS = 120_000;
export const MIN_REQUEST_TIMEOUT_MS = 5_000;
export const MAX_REQUEST_TIMEOUT_MS = 600_000;

export const MIN_ROUND_DEADLINE_MS = 60_000;
export const MAX_ROUND_DEADLINE_MS = 7 * 24 * 60 * 60_000;

export const MIN_CONTEXT_BUDGET_CHARS = 1_000;
export const MAX_CONTEXT_BUDGET_CHARS = 50_000_000;

export const MIN_CONTEXT_BUDGET_TOKENS = 500;
export const MAX_CONTEXT_BUDGET_TOKENS = 20_000_000;

/** The request timeout to store: clamped into range, the default when missing, zero or not a number. */
export function normalizeRequestTimeout(value: unknown): number {
  const n = Number(value) || DEFAULT_RESEARCH_TIMEOUT_MS;
  return Math.min(MAX_REQUEST_TIMEOUT_MS, Math.max(MIN_REQUEST_TIMEOUT_MS, Math.round(n)));
}

/** A context budget: undefined (no local limit) or a whole number in range. */
export function checkContextBudget(value: unknown): { value: number | undefined } | { error: string } {
  if (value === undefined || value === null || value === '' || value === 0) return { value: undefined };
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_CONTEXT_BUDGET_CHARS || n > MAX_CONTEXT_BUDGET_CHARS) {
    return { error: `The context budget must be a whole number of characters between ${MIN_CONTEXT_BUDGET_CHARS.toLocaleString('en')} and ${MAX_CONTEXT_BUDGET_CHARS.toLocaleString('en')}, or empty for none.` };
  }
  return { value: n };
}

/**
 * A token budget (#133): undefined (no token limit) or a whole number in
 * range, only for a platform with a token estimator.
 */
export function checkTokenBudget(value: unknown, platform: ResearchPlatform): { value: number | undefined } | { error: string } {
  if (value === undefined || value === null || value === '' || value === 0) return { value: undefined };
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_CONTEXT_BUDGET_TOKENS || n > MAX_CONTEXT_BUDGET_TOKENS) {
    return { error: `The token budget must be a whole number of tokens between ${MIN_CONTEXT_BUDGET_TOKENS.toLocaleString('en')} and ${MAX_CONTEXT_BUDGET_TOKENS.toLocaleString('en')}, or empty for none.` };
  }
  if (!tokenEstimatorFor(platform)) {
    return { error: 'Tokens cannot be estimated for a custom platform. Clear the token budget and use the context budget in characters instead.' };
  }
  return { value: n };
}

/** A round deadline: undefined (none) or a whole number of milliseconds in range. */
export function checkRoundDeadline(value: unknown): { value: number | undefined } | { error: string } {
  if (value === undefined || value === null || value === '' || value === 0) return { value: undefined };
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_ROUND_DEADLINE_MS || n > MAX_ROUND_DEADLINE_MS) {
    return { error: 'The round deadline must be between 1 minute and 7 days, or empty for none.' };
  }
  return { value: n };
}

/** Characters one request carries: every message, the replayed conversation included. */
export function measureContext(messages: DispatchRequest['messages']): number {
  let n = 0;
  for (const m of messages) n += m.content.length;
  return n;
}

/** The overflow, when a request over `budgetChars` would be sent. Nothing is cut to make it fit. */
export function budgetOverflow(messages: DispatchRequest['messages'], budgetChars: number | undefined, at: number): ContextOverflow | undefined {
  if (!budgetChars) return undefined;
  const measuredChars = measureContext(messages);
  if (measuredChars <= budgetChars) return undefined;
  return { source: 'budget', measuredChars, budgetChars, messages: messages.length, at };
}

/**
 * The overflow, when the request is over any budget the session sets (#6,
 * #133): characters, estimated tokens, or both (each is enforced). With a
 * token budget but no estimator for the platform (only possible for records
 * stored outside the registry's checks), the request is refused rather than
 * sent unmeasured. Nothing is cut to make it fit.
 */
export function contextOverflow(messages: DispatchRequest['messages'], api: Pick<SessionApiConfig, 'contextBudgetChars' | 'contextBudgetTokens'> | undefined, platform: ResearchPlatform, at: number): ContextOverflow | undefined {
  const budgetChars = api?.contextBudgetChars || undefined;
  const budgetTokens = api?.contextBudgetTokens || undefined;
  if (!budgetChars && !budgetTokens) return undefined;
  const measuredChars = measureContext(messages);
  const charsOver = budgetChars !== undefined && measuredChars > budgetChars;
  let tokens: Pick<ContextOverflow, 'measuredTokens' | 'budgetTokens' | 'tokenEstimator'> = {};
  let tokensOver = false;
  if (budgetTokens) {
    const est = tokenEstimatorFor(platform);
    if (!est) {
      tokens = { budgetTokens, tokenEstimator: 'none' };
      tokensOver = true;
    } else {
      const measuredTokens = estimateRequestTokens(messages, est);
      tokens = { measuredTokens, budgetTokens, tokenEstimator: est.family };
      tokensOver = measuredTokens > budgetTokens;
    }
  }
  if (!charsOver && !tokensOver) return undefined;
  return { source: 'budget', measuredChars, ...(budgetChars !== undefined && { budgetChars }), ...tokens, messages: messages.length, at };
}

/**
 * Whether an API error reply says the request was too long for the model's
 * context. Only client errors count (the provider refused before answering),
 * so treating it as "not answered" is safe.
 */
export function isProviderContextOverflow(status: number, body: string): boolean {
  if (status !== 400 && status !== 413 && status !== 422) return false;
  return /context[_ ]length[_ ]exceeded|maximum context length|context window|context_too_long|prompt is too long|too many (input )?tokens|input is too long|exceeds? the (model'?s? )?(maximum|max) (context|input|token)/i.test(body);
}

export function overflowMessage(o: ContextOverflow, sessionName: string): string {
  if (o.source === 'budget' && o.tokenEstimator === 'none') {
    return `Not sent: ${sessionName} has a token budget, but tokens cannot be estimated for its platform. Nothing was shortened. Clear the token budget and set the context budget in characters in Settings → Research sessions, paste an answer, or skip.`;
  }
  if (o.source === 'budget' && o.budgetTokens !== undefined && o.measuredTokens !== undefined && o.measuredTokens > o.budgetTokens) {
    return `Not sent: this request to ${sessionName} is an estimated ${o.measuredTokens.toLocaleString('en')} tokens (${o.measuredChars.toLocaleString('en')} characters; the full conversation is replayed), over its token budget of ${o.budgetTokens.toLocaleString('en')}. Nothing was shortened. Raise the budget in Settings → Research sessions, paste an answer, or skip.`;
  }
  if (o.source === 'budget') {
    return `Not sent: this request to ${sessionName} is ${o.measuredChars.toLocaleString('en')} characters (the full conversation is replayed), over its context budget of ${o.budgetChars!.toLocaleString('en')}. Nothing was shortened. Raise the budget in Settings → Research sessions, paste an answer, or skip.`;
  }
  return `${sessionName} refused the request as too long for its context window (${o.measuredChars.toLocaleString('en')} characters sent). Nothing was shortened and the request was not answered. Paste an answer, skip, or use a model with a larger context.`;
}

/** When the round's research requests were approved for sending (or the run began, for older runs). */
export function roundCollectStart(run: Pick<ResearchRun, 'startedAt' | 'collectingAt'>): number {
  return run.collectingAt ?? run.startedAt;
}

/** Time the round has spent paused, the pause still going on included: it does not count toward the deadline. */
export function roundPausedMs(run: Pick<ResearchRun, 'pausedMs' | 'pausedAt'>, now: number): number {
  return (run.pausedMs ?? 0) + (run.pausedAt !== undefined ? Math.max(0, now - run.pausedAt) : 0);
}

/**
 * Milliseconds until the round deadline (≤ 0: passed). undefined when the
 * project has none. Paused time is excluded, so the time left stays frozen
 * while the project is paused.
 */
export function roundDeadlineRemaining(run: Pick<ResearchRun, 'startedAt' | 'collectingAt' | 'pausedMs' | 'pausedAt'>, deadlineMs: number | undefined, now: number): number | undefined {
  if (!deadlineMs) return undefined;
  return roundCollectStart(run) + deadlineMs + roundPausedMs(run, now) - now;
}

export function roundDeadlineMessage(round: number, deadlineMs: number): string {
  return `Round ${round} passed its ${formatDuration(deadlineMs)} deadline. Nothing more is sent automatically; requests still waiting were cancelled and may have been received. Paste answers, send again, or skip the remaining requests.`;
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 120) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 120) return `${m} min`;
  const h = Math.round(m / 6) / 10;
  return `${h} h`;
}
