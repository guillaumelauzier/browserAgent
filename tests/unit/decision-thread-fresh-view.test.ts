/**
 * PERF-08 (#174) safety points: after a navigation, a failed or uncertain action, or an approval, the next decision
 * starts a new conversation with the full page view (never `unchanged` or a delta), whatever the page looks like.
 * Synthetic pages and a scripted provider only.
 */
import { describe, expect, it } from 'vitest';
import { renderContext, renderFollowUp, sentContext } from '../../src/agent/context/ContextManager';
import { ActionSelector, freshViewAfter, type FreshViewReason } from '../../src/agent/selector/ActionSelector';
import type { AgentContext, CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, ResolvedElement, VerificationStatus } from '../../src/shared/types/results';
import { element } from '../integration/fakes';

const ORIGIN = 'https://form.example.test';

function recorder() {
  const reqs: CompletionRequest[] = [];
  const provider: ModelProvider = {
    async complete(req: CompletionRequest): Promise<CompletionResponse> {
      reqs.push(req);
      return { finishReason: 'tool_calls', message: { role: 'assistant', content: null, toolCalls: [{ id: `c${reqs.length}`, name: 'remember', arguments: JSON.stringify({ key: 'synthetic', value: 'x' }) }] } };
    },
  };
  return { provider, reqs };
}

function elements(name?: string): ResolvedElement[] {
  return [
    element({ ref: 'e1', role: 'textbox', tag: 'input', name: 'Name', editable: true, ...(name && { value: name }) }),
    ...Array.from({ length: 80 }, (_, i) => element({ ref: `e${i + 10}`, role: 'link', tag: 'a', name: `Synthetic footer link ${i + 1}`, href: `${ORIGIN}/l/${i}` })),
  ];
}

function ctx(p: Partial<AgentContext> = {}, els = elements()): AgentContext {
  return {
    goal: 'Fill in the synthetic form',
    constraints: [],
    planOutline: '1. [now] s1: Fill in Name',
    currentStep: '[s1] Fill in Name',
    stepKind: 'act',
    variables: {},
    history: [],
    notes: [],
    page: { url: `${ORIGIN}/contact`, title: 'Synthetic Contact', elements: els, headings: ['Contact'], truncated: 0, frames: [] },
    document: { id: 'doc-1', generation: 1 },
    ...p,
  };
}

/** The next step on the same, unchanged page: the plan progress above the page changed, so a follow-up pays off. */
const nextStep = (history: string[], els = elements()) => ctx({ planOutline: '1. [done] s1: Fill in Name\n2. [now] s2: Check Name', currentStep: '[s2] Check Name', history }, els);

const result = (success: boolean, status: VerificationStatus, approved = false): Pick<ActionResult, 'success' | 'verification' | 'approved'> => ({ success, verification: { status, evidence: [] }, ...(approved && { approved: true as const }) });
const act = (type: BrowserAction['type']) => ({ type });

describe('freshViewAfter: which action results reset the decision conversation', () => {
  it('navigation, tab changes, failures, uncertain results and approvals do; verified and read-only results do not', () => {
    const cases: [BrowserAction['type'], ReturnType<typeof result>, FreshViewReason | undefined][] = [
      ['type', result(true, 'verified'), undefined],
      ['click', result(true, 'verified'), undefined],
      ['extractText', result(true, 'not_applicable'), undefined],
      ['inspectPage', result(true, 'not_applicable'), undefined],
      ['scroll', result(true, 'verified'), undefined],
      ['click', result(true, 'no_observable_change'), 'uncertain'],
      ['type', result(true, 'failed'), 'uncertain'],
      ['click', result(false, 'not_applicable'), 'failure'],
      ['extractText', result(false, 'not_applicable'), 'failure'],
      ['click', result(true, 'verified', true), 'approval'],
      ['navigate', result(true, 'verified', true), 'approval'],
      ...(['navigate', 'back', 'forward', 'reload', 'openTab', 'switchTab', 'closeTab'] as const).map((t): [BrowserAction['type'], ReturnType<typeof result>, FreshViewReason] => [t, result(true, 'verified'), 'navigation']),
    ];
    for (const [type, r, want] of cases) expect(freshViewAfter(act(type), r), `${type} ${JSON.stringify(r)}`).toBe(want);
  });
});

describe('ActionSelector.restart: the next decision gets the full view', () => {
  for (const reason of ['navigation', 'failure', 'uncertain', 'approval'] as const) {
    it(`after ${reason}: stateless with the full listing, although the page is unchanged`, async () => {
      const r = recorder();
      const sel = new ActionSelector(r.provider, { contextTokens: async () => 16_384, requests: () => r.reqs.length });
      await sel.decide(ctx());
      sel.restart(reason);
      const next = nextStep(['ACTION synthetic', `RESULT ${reason}`]);
      await sel.decide(next);
      expect(sel.lastTurn).toEqual({ kind: 'stateless', reason });
      expect(r.reqs[1]!.messages).toHaveLength(2);
      // Byte for byte the stateless message, with the untrusted marking around the whole listing.
      expect(r.reqs[1]!.messages[1]!.content).toBe(renderContext(next));
      expect(String(r.reqs[1]!.messages[1]!.content)).toContain('CURRENT PAGE:\n<untrusted_page_content>\nURL: https://form.example.test/contact');
      expect(String(r.reqs[1]!.messages[1]!.content)).toContain('Synthetic footer link 80');
      // The reset is for one decision: the one after it may continue that new conversation again.
      await sel.decide(nextStep(['ACTION synthetic', `RESULT ${reason}`, 'ACTION type Name'], elements('Synthetic')));
      expect(sel.lastTurn).toEqual({ kind: 'follow_up', page: 'delta' });
    });
  }

  it('control: without a reset the same unchanged page is a follow-up (`unchanged`), not resent', async () => {
    const r = recorder();
    const sel = new ActionSelector(r.provider, { contextTokens: async () => 16_384, requests: () => r.reqs.length });
    await sel.decide(ctx());
    await sel.decide(nextStep(['ACTION synthetic', 'RESULT ok']));
    expect(sel.lastTurn).toEqual({ kind: 'follow_up', page: 'unchanged' });
    const last = String(r.reqs[1]!.messages.at(-1)!.content);
    expect(last).toContain('CURRENT PAGE (unchanged since your last decision):\n<untrusted_page_content>');
    expect(last).not.toContain('Synthetic footer link 80');
  });

  it('without the PERF-08 option a reset changes nothing: every decision is stateless already', async () => {
    const r = recorder();
    const sel = new ActionSelector(r.provider);
    await sel.decide(ctx());
    sel.restart('failure');
    await sel.decide(ctx());
    expect(sel.lastTurn).toEqual({ kind: 'stateless', reason: 'off' });
    expect(r.reqs.map((q) => q.messages.length)).toEqual([2, 2]);
  });
});

describe('a delta never hides an element that appeared, disappeared or changed state', () => {
  const base = (): ResolvedElement[] => [
    element({ ref: 'e1', role: 'textbox', tag: 'input', name: 'Name', editable: true, value: 'Synthetic Person' }),
    element({ ref: 'e2', role: 'checkbox', tag: 'input', name: 'Synthetic terms', checked: false }),
    element({ ref: 'e3', role: 'button', tag: 'button', name: 'Submit' }),
    element({ ref: 'e4', role: 'button', tag: 'button', name: 'Synthetic details', expanded: false }),
    element({ ref: 'e5', role: 'button', tag: 'button', name: 'Delete synthetic draft' }),
    ...Array.from({ length: 40 }, (_, i) => element({ ref: `e${i + 10}`, role: 'link', tag: 'a', name: `Synthetic footer link ${i + 1}`, href: `${ORIGIN}/l/${i}` })),
  ];

  it('each change is in the follow-up, inside the untrusted block; nothing else of the page is repeated', () => {
    const before = ctx({}, base());
    const after = base()
      .filter((e) => e.ref !== 'e5') // disappeared
      .map((e) => (e.ref === 'e1' ? { ...e, value: '' } : e.ref === 'e2' ? { ...e, checked: true } : e.ref === 'e3' ? { ...e, disabled: true } : e.ref === 'e4' ? { ...e, expanded: true } : e));
    after.splice(4, 0, element({ ref: 'e6', role: 'alert', tag: 'div', name: 'Synthetic error: Name is required' })); // appeared
    const f = renderFollowUp(ctx({}, after), sentContext(before))!;
    expect(f.page).toBe('delta');
    const block = f.text.slice(f.text.indexOf('CURRENT PAGE ('), f.text.indexOf('</untrusted_page_content>') + 1);
    expect(block).toMatch(/^CURRENT PAGE \(changed since your last decision\):\n<untrusted_page_content>\n/);
    expect(block).toContain('New elements:\n[e6] alert "Synthetic error: Name is required"');
    expect(block).toMatch(/\[e1\] textbox "Name"(?![^\n]*value=)/); // the value was cleared: the line says so by its absence
    expect(block).toMatch(/\[e2\] checkbox "Synthetic terms"[^\n]* checked/);
    expect(block).toMatch(/\[e3\] button "Submit"[^\n]* disabled/);
    expect(block).toMatch(/\[e4\] button "Synthetic details"[^\n]* expanded/);
    expect(block).toContain('No longer listed (gone, or not relevant to this step; do not use these refs): e5');
    expect(block).not.toContain('Synthetic footer link 7');
  });
});
