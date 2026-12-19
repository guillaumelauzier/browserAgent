/**
 * PERF-03 (#174): reasoning control per role and phase. The policy table of
 * spec §16, escalation of Balanced decisions, how the request policy applies
 * it (provider setting first, budget from the profile), and the /no_think
 * switch on the OpenAI-compatible transport (Qwen3 only, prompt otherwise
 * unchanged, no new wire fields). Synthetic fixtures only.
 */
import { describe, expect, it } from 'vitest';
import { ESCALATE_AFTER, isEscalated, reasoningFor, type ReasoningPhase } from '../../src/agent/perf/reasoning';
import { resolveProfile } from '../../src/agent/perf/profiles';
import { DEFAULT_REASONING_BUDGET_CHARS, effectiveReasoning, withRequestPolicy } from '../../src/agent/providers/requestPolicy';
import { OpenAICompatibleProvider, withNoThink, type FetchFn } from '../../src/agent/providers/OpenAICompatibleProvider';
import type { ChatMessage, CompletionRequest, ModelProviderConfig } from '../../src/agent/types';
import type { PerformanceProfile } from '../../src/shared/types/settings';

const PHASES: ReasoningPhase[] = ['interpret', 'plan', 'decide', 'answer', 'summary'];
const calm = { stepFailures: 0, idleDecisions: 0 };
const profile = (p: PerformanceProfile, budget?: number) => resolveProfile({ performance: { profile: p, ...(budget && { overrides: { [p]: { reasoningBudgetChars: budget } } }) } });
const thinkOf = (p: PerformanceProfile, ctx = calm) => Object.fromEntries(PHASES.map((ph) => [ph, reasoningFor(ph, profile(p), ctx).think]));

describe('reasoning policy per profile and phase (spec §16)', () => {
  it('Fast: every phase off, even after failures', () => {
    expect(thinkOf('fast')).toEqual({ interpret: 'off', plan: 'off', decide: 'off', answer: 'off', summary: 'off' });
    expect(thinkOf('fast', { stepFailures: 5, idleDecisions: 5 })).toEqual({ interpret: 'off', plan: 'off', decide: 'off', answer: 'off', summary: 'off' });
  });

  it('Balanced: every phase off while the step goes well', () => {
    expect(thinkOf('balanced')).toEqual({ interpret: 'off', plan: 'off', decide: 'off', answer: 'off', summary: 'off' });
    expect(reasoningFor('decide', profile('balanced'))).toEqual({ think: 'off' });
  });

  it('Advanced: answer and summary off; interpret, plan and decisions on with the profile budget', () => {
    expect(thinkOf('advanced')).toEqual({ interpret: 'on', plan: 'on', decide: 'on', answer: 'off', summary: 'off' });
    expect(reasoningFor('plan', profile('advanced'), calm)).toEqual({ think: 'on', budgetChars: 6_000 });
    expect(reasoningFor('decide', profile('advanced'), calm)).toEqual({ think: 'on', budgetChars: 6_000 });
  });

  it('Balanced escalates a decision after 2 failed decisions in the step', () => {
    expect(ESCALATE_AFTER).toBe(2);
    expect(reasoningFor('decide', profile('balanced'), { stepFailures: 1, idleDecisions: 0 })).toEqual({ think: 'off' });
    expect(reasoningFor('decide', profile('balanced'), { stepFailures: 2, idleDecisions: 0 })).toEqual({ think: 'on', budgetChars: 4_000 });
  });

  it('Balanced escalates a decision after 2 idle decisions in the step', () => {
    expect(reasoningFor('decide', profile('balanced'), { stepFailures: 0, idleDecisions: 1 })).toEqual({ think: 'off' });
    expect(reasoningFor('decide', profile('balanced'), { stepFailures: 0, idleDecisions: 2 })).toEqual({ think: 'on', budgetChars: 4_000 });
    // One failure and one idle decision are not two of either.
    expect(isEscalated({ stepFailures: 1, idleDecisions: 1 })).toBe(false);
  });

  it('escalation applies to decisions only, and resets with the step counts', () => {
    const escalated = { stepFailures: 2, idleDecisions: 2 };
    for (const ph of ['interpret', 'plan', 'answer', 'summary'] as const) expect(reasoningFor(ph, profile('balanced'), escalated).think).toBe('off');
    // A new step starts from zero counts: off again.
    expect(reasoningFor('decide', profile('balanced'), calm).think).toBe('off');
    expect(isEscalated(undefined)).toBe(false);
  });

  it('the budget comes from the profile, including its overrides', () => {
    expect(reasoningFor('decide', profile('fast'), { stepFailures: 9, idleDecisions: 0 })).toEqual({ think: 'off' });
    expect(reasoningFor('decide', profile('balanced', 2_500), { stepFailures: 2, idleDecisions: 0 })).toEqual({ think: 'on', budgetChars: 2_500 });
    expect(reasoningFor('plan', profile('advanced', 9_000), calm)).toEqual({ think: 'on', budgetChars: 9_000 });
  });
});

const qwen: ModelProviderConfig = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };
const progress = () => undefined;

describe('the request policy applies the profile reasoning (PERF-03)', () => {
  it('Auto follows the profile control; an explicit request value and the Off / Model default settings win', () => {
    const on = { think: 'on' as const, budgetChars: 4_000 };
    expect(effectiveReasoning(qwen, { phase: 'inference', reasoningControl: { think: 'off' } })).toEqual({ reasoning: 'off' });
    expect(effectiveReasoning(qwen, { phase: 'planning', reasoningControl: on })).toEqual({ reasoning: 'default', budgetChars: 4_000 });
    expect(effectiveReasoning(qwen, { phase: 'inference', reasoning: 'off', reasoningControl: on })).toEqual({ reasoning: 'off' });
    expect(effectiveReasoning({ ...qwen, reasoning: 'off' }, { phase: 'inference', reasoningControl: on })).toEqual({ reasoning: 'off' });
    expect(effectiveReasoning({ ...qwen, reasoning: 'default' }, { phase: 'inference', reasoningControl: { think: 'off' } })).toEqual({ reasoning: 'default' });
    // No control: the #144 phase default, unchanged.
    expect(effectiveReasoning(qwen, { phase: 'inference' })).toEqual({ reasoning: 'default' });
    expect(effectiveReasoning(qwen, { phase: 'planning' })).toEqual({ reasoning: 'off' });
  });

  it('sends the profile budget as the reasoning limit and reports the applied reasoning', async () => {
    const seen: CompletionRequest[] = [];
    const applied: unknown[] = [];
    const p = withRequestPolicy({ complete: async (r) => (seen.push(r), { message: { role: 'assistant', content: 'ok' }, finishReason: 'stop' }) as never }, { ...qwen, reasoningBudgetChars: 6_000 });
    const onReasoningApplied = (a: unknown) => applied.push(a);
    await p.complete({ messages: [], phase: 'inference', onProgress: progress, reasoningControl: { think: 'on', budgetChars: 2_000 }, onReasoningApplied });
    await p.complete({ messages: [], phase: 'inference', onProgress: progress, reasoningControl: { think: 'off' }, onReasoningApplied });
    await p.complete({ messages: [], phase: 'inference', onProgress: progress, onReasoningApplied });
    expect(seen[0]).toMatchObject({ reasoning: 'default', limits: { reasoningChars: 2_000 } });
    expect(seen[1]!.reasoning).toBe('off');
    expect(seen[1]!.limits?.reasoningChars).toBeUndefined();
    expect(seen[2]).toMatchObject({ reasoning: 'default', limits: { reasoningChars: 6_000 } });
    expect(applied).toEqual([{ think: 'on', budgetChars: 2_000 }, { think: 'off' }, { think: 'on', budgetChars: 6_000 }]);
    expect(DEFAULT_REASONING_BUDGET_CHARS).toBe(6_000);
  });
});

function capture() {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn: FetchFn = async (_url, init) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'Synthetic answer.' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });
  };
  return { bodies, fetchFn };
}

const messages: ChatMessage[] = [
  { role: 'system', content: 'Synthetic system prompt.' },
  { role: 'user', content: 'Synthetic instruction.' },
];

describe('/no_think on the OpenAI-compatible transport (PERF-03)', () => {
  it('is appended to the last user message for a Qwen3 model when the policy turns reasoning off; nothing else changes', async () => {
    const { bodies, fetchFn } = capture();
    const p = withRequestPolicy(new OpenAICompatibleProvider(qwen, undefined, fetchFn), qwen);
    await p.complete({ messages, phase: 'inference', reasoningControl: { think: 'off' } });
    await p.complete({ messages, phase: 'inference', reasoningControl: { think: 'on', budgetChars: 4_000 } });
    const sent = (i: number) => bodies[i]!.messages as { role: string; content: string }[];
    expect(sent(0)).toEqual([
      { role: 'system', content: 'Synthetic system prompt.' },
      { role: 'user', content: 'Synthetic instruction.\n\n/no_think' },
    ]);
    expect(sent(1)).toEqual(messages);
  });

  it('is never sent to other models, and no reasoning field is added to the request body', async () => {
    for (const model of ['llama3.1:8b', 'gpt-synthetic-0000', 'mistral-example']) {
      const { bodies, fetchFn } = capture();
      const cfg = { ...qwen, model, baseUrl: model.startsWith('gpt') ? 'https://api.example.com/v1' : qwen.baseUrl };
      const p = withRequestPolicy(new OpenAICompatibleProvider(cfg, undefined, fetchFn), cfg);
      await p.complete({ messages, phase: 'inference', reasoningControl: { think: 'off' } });
      await p.complete({ messages, phase: 'inference', reasoningControl: { think: 'on', budgetChars: 2_000 } });
      for (const b of bodies) {
        expect(JSON.stringify(b)).not.toContain('no_think');
        expect(Object.keys(b).sort()).toEqual(['messages', 'model', 'temperature']);
      }
    }
    const { bodies, fetchFn } = capture();
    await withRequestPolicy(new OpenAICompatibleProvider(qwen, undefined, fetchFn), qwen).complete({ messages, phase: 'inference', reasoningControl: { think: 'on' } });
    expect(Object.keys(bodies[0]!).sort()).toEqual(['messages', 'model', 'temperature']);
  });

  it('goes to the last system message when there is no user message', () => {
    expect(withNoThink([{ role: 'system', content: 'Synthetic system prompt.' }])).toEqual([{ role: 'system', content: 'Synthetic system prompt.\n\n/no_think' }]);
    expect(withNoThink([{ role: 'assistant', content: 'x' }])).toEqual([{ role: 'assistant', content: 'x' }]);
  });
});
