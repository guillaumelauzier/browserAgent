/**
 * PERF-08 (#174): ActionSelector continues the conversation of the decision before it (a follow-up with the
 * page `unchanged` or as a delta) only when a local prompt cache still holds it and it clearly saves tokens.
 * Every other case is the stateless message, exactly as before. Synthetic pages and a scripted provider only.
 */
import { describe, expect, it } from 'vitest';
import { renderContext } from '../../src/agent/context/ContextManager';
import { ActionSelector, MAX_FOLLOW_UPS, type DecisionThreadOptions } from '../../src/agent/selector/ActionSelector';
import type { AgentContext, CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';
import type { ResolvedElement } from '../../src/shared/types/results';
import { element } from '../integration/fakes';

const ORIGIN = 'https://form.example.test';

function recorder(): { provider: ModelProvider; reqs: CompletionRequest[]; extra: () => void; count: () => number } {
  const reqs: CompletionRequest[] = [];
  let others = 0;
  const provider: ModelProvider = {
    async complete(req: CompletionRequest): Promise<CompletionResponse> {
      reqs.push(req);
      const condition = (req.tools ?? []).some((t) => t.name === 'evaluate_condition');
      const [name, args] = condition ? ['evaluate_condition', { result: true, evidence: 'Synthetic evidence' }] : ['remember', { key: 'synthetic', value: 'x' }];
      return { finishReason: 'tool_calls', message: { role: 'assistant', content: null, toolCalls: [{ id: `c${reqs.length}`, name: name as string, arguments: JSON.stringify(args) }] } };
    },
  };
  return { provider, reqs, extra: () => void others++, count: () => reqs.length + others };
}

/** A large synthetic form page: Name and Email, then `n` footer links. */
function elements(name?: string, n = 80): ResolvedElement[] {
  return [
    element({ ref: 'e1', role: 'textbox', tag: 'input', name: 'Name', editable: true, ...(name && { value: name }) }),
    element({ ref: 'e2', role: 'textbox', tag: 'input', name: 'Email', editable: true }),
    ...Array.from({ length: n }, (_, i) => element({ ref: `e${i + 10}`, role: 'link', tag: 'a', name: `Synthetic footer link ${i + 1}`, href: `${ORIGIN}/l/${i}` })),
  ];
}

function ctx(p: Partial<AgentContext> = {}, els = elements(), doc = 'doc-1'): AgentContext {
  return {
    goal: 'Fill in the synthetic form',
    constraints: [],
    planOutline: '1. [now] s1: Fill in Name and Email',
    currentStep: '[s1] Fill in Name and Email',
    stepKind: 'act',
    variables: {},
    history: [],
    notes: [],
    page: { url: `${ORIGIN}/contact`, title: 'Synthetic Contact', elements: els, headings: ['Contact'], truncated: 0, frames: [] },
    document: { id: doc, generation: 1 },
    ...p,
  };
}

const opts = (r: ReturnType<typeof recorder>, context = 16_384): DecisionThreadOptions => ({ contextTokens: async () => context, requests: r.count });
const userTexts = (req: CompletionRequest) => req.messages.filter((m) => m.role === 'user').map((m) => String(m.content));

describe('PERF-08 decision conversations (ActionSelector)', () => {
  it('without the option every decision is one stateless message (behaviour before PERF-08)', async () => {
    const r = recorder();
    const sel = new ActionSelector(r.provider);
    await sel.decide(ctx());
    await sel.decide(ctx({ history: ['ACTION type Name'] }, elements('Synthetic')));
    expect(r.reqs.map((q) => q.messages.length)).toEqual([2, 2]);
    expect(r.reqs[1]!.messages[1]!.content).toBe(renderContext(ctx({ history: ['ACTION type Name'] }, elements('Synthetic'))));
  });

  it('a small change on a large page: a follow-up with only the delta, after the earlier answer', async () => {
    const r = recorder();
    const sel = new ActionSelector(r.provider, opts(r));
    await sel.decide(ctx());
    expect(sel.lastTurn).toEqual({ kind: 'stateless', reason: 'first' });
    await sel.decide(ctx({ history: ['ACTION type Name', 'RESULT ok (verified)'] }, elements('Synthetic')));
    expect(sel.lastTurn).toEqual({ kind: 'follow_up', page: 'delta' });
    const m = r.reqs[1]!.messages;
    expect(m.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    // The earlier messages are sent unchanged, so a prompt cache holding them is reused.
    expect(m.slice(0, 2)).toEqual(r.reqs[0]!.messages);
    expect(m[2]!.toolCalls?.[0]?.id).toBe('c1');
    const last = String(m[4]!.content);
    expect(last).toContain('CURRENT PAGE (changed since your last decision)');
    expect(last).toContain('[e1] textbox "Name" value="Synthetic"');
    expect(last).not.toContain('Synthetic footer link 7');
    // Same tool set: the tool block stays the same.
    expect(r.reqs[1]!.tools).toEqual(r.reqs[0]!.tools);
  });

  it('an unchanged large page is not sent again in the next step (the plan progress changed before it)', async () => {
    const r = recorder();
    const sel = new ActionSelector(r.provider, opts(r));
    await sel.decide(ctx());
    await sel.decide(ctx({ planOutline: '1. [done] s1: Fill in Name\n2. [now] s2: Fill in Email', currentStep: '[s2] Fill in Email', history: ['ACTION step_done'] }));
    expect(sel.lastTurn).toEqual({ kind: 'follow_up', page: 'unchanged' });
    expect(userTexts(r.reqs[1]!).at(-1)).toContain('CURRENT PAGE (unchanged since your last decision)');
  });

  it('a new document always starts again with the full stateless view', async () => {
    const r = recorder();
    const sel = new ActionSelector(r.provider, opts(r));
    await sel.decide(ctx());
    await sel.decide(ctx({}, elements(), 'doc-2'));
    expect(sel.lastTurn).toEqual({ kind: 'stateless', reason: 'document' });
    expect(r.reqs[1]!.messages).toHaveLength(2);
    expect(String(r.reqs[1]!.messages[1]!.content)).toContain('Synthetic footer link 7');
  });

  it('another kind of decision, another tool set or another model request in between: stateless', async () => {
    const r = recorder();
    const sel = new ActionSelector(r.provider, opts(r));
    await sel.decide(ctx());
    await sel.decide(ctx({ stepKind: 'condition', currentStep: '[c1] Is the form filled?' }));
    expect(sel.lastTurn).toEqual({ kind: 'stateless', reason: 'kind' });
    await sel.decide(ctx());
    expect(sel.lastTurn).toEqual({ kind: 'stateless', reason: 'kind' });
    await sel.decide(ctx({ toolNeeds: new Set(['navigate']) }, elements('Synthetic')));
    expect(sel.lastTurn).toEqual({ kind: 'stateless', reason: 'tools' });
    r.extra(); // e.g. a replan: the local server's cache now holds another prompt
    await sel.decide(ctx({ toolNeeds: new Set(['navigate']) }, elements('Synthetic 2')));
    expect(sel.lastTurn).toEqual({ kind: 'stateless', reason: 'other_request' });
    // Nothing in between: the same change is a follow-up.
    await sel.decide(ctx({ toolNeeds: new Set(['navigate']) }, elements('Synthetic 3')));
    expect(sel.lastTurn).toEqual({ kind: 'follow_up', page: 'delta' });
  });

  it('a screenshot decision is stateless, and the image is never carried into a later message', async () => {
    const r = recorder();
    const sel = new ActionSelector(r.provider, opts(r));
    await sel.decide(ctx());
    await sel.decide(ctx({ vision: true, screenshot: { image: 'data:image/png;base64,AAAA', url: `${ORIGIN}/contact`, refs: ['e1'], maskedFields: 0, maskedFrames: 0 } }));
    expect(sel.lastTurn).toEqual({ kind: 'stateless', reason: 'screenshot' });
    await sel.decide(ctx({ vision: true }));
    expect(sel.lastTurn).toEqual({ kind: 'stateless', reason: 'first' });
    expect(JSON.stringify(r.reqs[2]!.messages)).not.toContain('data:image');
  });

  it('a small page gains too little: stateless, as before', async () => {
    const r = recorder();
    const sel = new ActionSelector(r.provider, opts(r));
    await sel.decide(ctx({}, elements(undefined, 2)));
    await sel.decide(ctx({ history: ['ACTION type Name'] }, elements('Synthetic', 2)));
    expect(sel.lastTurn).toEqual({ kind: 'stateless', reason: 'not_cheaper' });
  });

  it('the conversation must fit the model context (4,096 by default), and is bounded in length', async () => {
    const r = recorder();
    const small = new ActionSelector(r.provider, { requests: r.count });
    await small.decide(ctx({}, elements(undefined, 120)));
    await small.decide(ctx({ history: ['ACTION type Name'] }, elements('Synthetic', 120)));
    expect(small.lastTurn).toEqual({ kind: 'stateless', reason: 'context' });

    const r2 = recorder();
    const sel = new ActionSelector(r2.provider, opts(r2, 131_072));
    await sel.decide(ctx());
    for (let i = 1; i <= MAX_FOLLOW_UPS + 1; i++) await sel.decide(ctx({ history: Array.from({ length: i }, (_, k) => `ACTION ${k}`) }, elements(`Synthetic ${i}`)));
    expect(r2.reqs.map((q) => q.messages.length).slice(0, MAX_FOLLOW_UPS + 1)).toEqual(Array.from({ length: MAX_FOLLOW_UPS + 1 }, (_, i) => 2 + 3 * i));
    expect(sel.lastTurn).toEqual({ kind: 'stateless', reason: 'length' });
  });
});
