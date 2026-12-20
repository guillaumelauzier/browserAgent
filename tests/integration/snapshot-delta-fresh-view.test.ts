/**
 * PERF-08 (#174) safety points through the orchestrator, with a scripted model and a large synthetic page on which
 * every action changes one element (so a delta follow-up pays off, as the control case shows): after an action
 * that failed, had no observable effect, was approved by the owner, or navigated (even to the same address in the
 * same document), the next decision gets the full page view in a new conversation, never `unchanged` or a delta.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { el, fail, ok } from '../agent/helpers';

type Answer = { name: string; args?: Record<string, unknown> };
const URL_ = 'https://form.example.test/contact';

class ScriptedModel implements ModelProvider {
  requests: CompletionRequest[] = [];
  constructor(
    private actor: Answer[],
    private step: string,
  ) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(req);
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Fill in the synthetic form', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: this.step }] });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Done.' } };
    const s = this.actor.shift() ?? { name: 'step_done', args: { evidence: 'Synthetic evidence.' } };
    return reply(s.name, s.args ?? {});
  }
  decisions() {
    return this.requests.filter((r) => (r.tools ?? []).some((t) => t.name === 'step_done'));
  }
}

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}_${Math.random().toString(36).slice(2, 6)}`, name, arguments: JSON.stringify(args) }] },
});

const lastUser = (req: CompletionRequest) => String(req.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '');

/** A large synthetic page: same document and address throughout; each action executed sets a new Name value. */
const state = { n: 0 };
const elements = (): ResolvedElement[] => [
  el({ ref: 'e1', role: 'textbox', tag: 'input', name: 'Name', editable: true, ...(state.n && { value: `Synthetic ${state.n}` }) }),
  ...Array.from({ length: 60 }, (_, i) => el({ ref: `e${i + 10}`, role: 'link', tag: 'a', name: `Synthetic footer link ${i + 1}`, href: `https://form.example.test/l/${i}` })),
];
const snapshot = (): PageSnapshot => ({ url: URL_, title: 'Synthetic Contact', documentId: 'doc-1', generation: 1, viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: elements(), truncated: 0, frames: [], headings: ['Contact'] });

/** Runs one task whose first decision's action gets `outcome`; returns the decision requests. */
async function run(first: Answer, outcome: (a: BrowserAction) => ActionResult, step = 'Fill in the Name field of the synthetic form') {
  state.n = 0;
  const model = new ScriptedModel([first], step);
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: async (a): Promise<ActionResult> => (a.type === 'snapshot' ? ok(a, 'not_applicable', snapshot()) : (state.n++, outcome(a))),
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
    getTab: async () => undefined,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    runtimeContext: async () => 16_384,
    snapshotDelta: true,
  });
  const t = await orch.start({ instruction: 'Fill in the Name field of the synthetic form with Synthetic Person', tabId: 1 });
  await orch.idle(t.id);
  return model.decisions();
}

const TYPE: Answer = { name: 'type_text', args: { ref: 'e1', text: 'Synthetic Person' } };

function expectFullView(req: CompletionRequest) {
  expect(req.messages.map((m) => m.role)).toEqual(['system', 'user']);
  const text = lastUser(req);
  expect(text).toContain(`CURRENT PAGE:\n<untrusted_page_content>\nURL: ${URL_}`);
  expect(text).toContain('Synthetic footer link 60');
  expect(text).toContain('</untrusted_page_content>');
  expect(text).not.toContain('since your last decision');
}

describe('PERF-08: the full view after a failure, an uncertain result, an approval or a navigation', () => {
  it('control: after a verified action the next decision is a follow-up with only the change (a delta)', async () => {
    const d = await run(TYPE, (a) => ok(a, 'verified'));
    expect(d.length).toBeGreaterThanOrEqual(2);
    expect(d[1]!.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    const text = lastUser(d[1]!);
    expect(text).toContain('CURRENT PAGE (changed since your last decision):\n<untrusted_page_content>');
    expect(text).toContain('value="Synthetic 1"');
    expect(text).not.toContain('Synthetic footer link 60');
  });

  it('a failed action: full view next', async () => {
    const d = await run(TYPE, (a) => fail(a, 'ELEMENT_NOT_INTERACTABLE'));
    expect(d.length).toBeGreaterThanOrEqual(2);
    expectFullView(d[1]!);
  });

  it('a stale element (nothing ran, the page re-rendered): full view next', async () => {
    const d = await run(TYPE, (a) => fail(a, 'STALE_REF', true));
    expect(d.length).toBeGreaterThanOrEqual(2);
    expectFullView(d[1]!);
  });

  it('an action with no observable change (uncertain): full view next', async () => {
    const d = await run(TYPE, (a) => ok(a, 'no_observable_change'));
    expect(d.length).toBeGreaterThanOrEqual(2);
    expectFullView(d[1]!);
  });

  it('an action the owner approved: full view next', async () => {
    const d = await run(TYPE, (a) => ({ ...ok(a, 'verified'), approved: true }));
    expect(d.length).toBeGreaterThanOrEqual(2);
    expectFullView(d[1]!);
  });

  it('a navigation that lands on the same address and document id: full view next', async () => {
    const d = await run({ name: 'navigate', args: { url: URL_ } }, (a) => ok(a, 'verified', { url: URL_ }), `Open ${URL_} and fill in the Name field`);
    expect(d[0]!.tools?.some((t) => t.name === 'navigate')).toBe(true);
    expect(d.length).toBeGreaterThanOrEqual(2);
    expectFullView(d[1]!);
  });
});
