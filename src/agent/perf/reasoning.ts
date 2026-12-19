/**
 * Reasoning control per role and phase (#174, PERF-03): the "Think" rows of
 * spec §16 (docs/PERFORMANCE-ARCHITECTURE.md §6 and §16) as a pure policy.
 *
 * | Phase                 | Fast | Balanced (default)                | Advanced           |
 * |-----------------------|------|-----------------------------------|--------------------|
 * | interpret, plan       | off  | off                               | on, budgeted       |
 * | answer, summary       | off  | off                               | off                |
 * | decide (in a step)    | off  | off; on, budgeted, once escalated | on, budgeted       |
 *
 * A Balanced decision escalates after {@link ESCALATE_AFTER} failed decisions
 * or {@link ESCALATE_AFTER} idle decisions (decisions that led to no browser
 * action) in a row in the same step. It then stays on for the rest of that
 * step (the orchestrator keeps the peak counts); the counts start again with
 * each step.
 *
 * The result is transport-neutral (`CompletionRequest.reasoningControl`):
 * the OpenAI-compatible transport maps `think: 'off'` to Qwen3's `/no_think`
 * soft switch, and the Ollama native transport (PERF-02, Session 01) is to
 * map it to `think: false` / `think: true`. The budget bounds reasoning
 * characters before the answer starts (the existing #144 reasoning budget).
 *
 * Profiles change reasoning only: nothing here touches tool parsing, request
 * limits other than the reasoning budget, approvals or safety checks.
 */
import type { PerformanceProfile, ProfileParameters } from '../../shared/types/settings';

/** The model phases of a task, finer than the request phase (planning / inference / answer). */
export type ReasoningPhase = 'interpret' | 'plan' | 'decide' | 'answer' | 'summary';

/** Transport-neutral reasoning of one request. */
export interface ReasoningControl {
  think: 'off' | 'on';
  /** Reasoning characters allowed before the answer starts (think on only). */
  budgetChars?: number;
}

/** What the step has seen so far; both counts reset at the start of each step. */
export interface ReasoningContext {
  /** Decisions in this step whose action failed. */
  stepFailures: number;
  /** The longest run of decisions in this step that led to no browser action (before this decision). */
  idleDecisions: number;
}

/** Failed or idle decisions in a step after which a Balanced decision reasons (spec §16, "Escalate … after 2"). */
export const ESCALATE_AFTER = 2;

/** Whether a decision in this step is escalated (Balanced turns its reasoning on). */
export const isEscalated = (ctx: ReasoningContext | undefined): boolean => !!ctx && (ctx.stepFailures >= ESCALATE_AFTER || ctx.idleDecisions >= ESCALATE_AFTER);

const OFF: ReasoningControl = { think: 'off' };

/**
 * The reasoning of one request from the active profile (resolveProfile()),
 * the phase and, for decisions, the step's failed and idle decisions.
 */
export function reasoningFor(phase: ReasoningPhase, profile: Pick<ProfileParameters, 'reasoningBudgetChars'> & { profile: PerformanceProfile }, ctx?: ReasoningContext): ReasoningControl {
  const on: ReasoningControl = { think: 'on', budgetChars: profile.reasoningBudgetChars };
  if (phase === 'answer' || phase === 'summary') return OFF;
  switch (profile.profile) {
    case 'fast':
      return OFF;
    case 'balanced':
      return phase === 'decide' && isEscalated(ctx) ? on : OFF;
    case 'advanced':
      return on;
  }
}
