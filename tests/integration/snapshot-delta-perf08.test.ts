/**
 * PERF-08 (#174) through the orchestrator, with a scripted model and a large synthetic page:
 * - decisions on one document continue one conversation and send the page as a delta;
 * - a new document always gets the full stateless view;
 * - a ref from an earlier message whose element is gone is refused at dispatch and never executed
 *   (the #168 check on the current snapshot), so a delta never revives an old ref;
 * - without the option (the default for this class), every decision is stateless as before.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { el, ok } from '../agent/helpers';

type Answer = { name: string; args?: Record<string, unknown> };

class ScriptedModel implements ModelProvider {
  requests: CompletionRequest[] = [];
  constructor(public actor: ((req: CompletionRequest) => Answer)[]) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(req);
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Fill in the synthetic form', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: 'Fill in Name, then open the next page' }] });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Done.' } };
    const next = this.actor.shift();
    const s = next ? next(req) : { name: 'give_up', args: { reason: 'script exhausted' } };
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

/** A large synthetic form page whose Name value, Delete button and document can change between snapshots. */
function page() {
  const state = { doc: 'doc-1', url: 'https://form.example.test/contact', name: '', deleteShown: true };
  const elements = (): ResolvedElement[] => [
    el({ ref: 'e1', role: 'textbox', tag: 'input', name: 'Name', editable: true, ...(state.name && { value: state.name }) }),
    ...(state.deleteShown ? [el({ ref: 'e2', role: 'button', name: 'Delete draft' })] : []),
    el({ ref: 'e3', role: 'link', tag: 'a', name: 'Next page', href: 'https://form.example.test/next' }),
    ...Array.from({ length: 60 }, (_, i) => el({ ref: `e${i + 10}`, role: 'link', tag: 'a', name: `Synthetic footer link ${i + 1}`, href: `https://form.example.test/l/${i}` })),
  ];
  const snapshot = (): PageSnapshot => ({ url: state.url, title: 'Synthetic Contact', documentId: state.doc, generation: 1, viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: elements(), truncated: 0, frames: [], headings: ['Contact'] });
  return { state, snapshot };
}

function setup(model: ScriptedModel, p = page(), snapshotDelta = true) {
  const actions: BrowserAction[] = [];
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: async (a): Promise<ActionResult> => {
      if (a.type === 'snapshot') return ok(a, 'not_applicable', p.snapshot());
      actions.push(a);
      const ref = (a as { target?: { ref?: string } }).target?.ref;
      if (a.type === 'type' && ref === 'e1') {
        p.state.name = (a as { text: string }).text;
        p.state.deleteShown = false; // the page re-renders: the draft button goes away
      }
      if (a.type === 'click' && ref === 'e3') {
        p.state.doc = 'doc-2';
        p.state.url = 'https://form.example.test/next';
      }
      return ok(a, 'verified');
    },
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
    getTab: async () => undefined,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    runtimeContext: async () => 16_384,
    snapshotDelta,
  });
  return {
    actions,
    async run() {
      const t = await orch.start({ instruction: 'Fill in the synthetic form with Synthetic Person, then open the next page', tabId: 1 });
      await orch.idle(t.id);
      return (await orch.get(t.id))!;
    },
  };
}

describe('PERF-08 snapshot delta through the orchestrator', () => {
  it('a delta within the document, a refused old ref, and the full view on the new document', async () => {
    const model = new ScriptedModel([
      () => ({ name: 'type_text', args: { ref: 'e1', text: 'Synthetic Person' } }),
      (req) => {
        // Follow-up: the earlier answer is in the conversation and only the changes are sent.
        expect(req.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
        const text = lastUser(req);
        expect(text).toContain('CURRENT PAGE (changed since your last decision)');
        expect(text).toContain('value="Synthetic Person"');
        expect(text).toContain('No longer listed (gone, or not relevant to this step; do not use these refs): e2');
        expect(text).not.toContain('Synthetic footer link 7');
        // The model uses a ref from its first message anyway.
        return { name: 'click', args: { ref: 'e2' } };
      },
      (req) => {
        expect(lastUser(req)).toMatch(/e2 is not on the current page/);
        return { name: 'click', args: { ref: 'e3' } };
      },
      (req) => {
        // A new document: the full stateless view again.
        expect(req.messages).toHaveLength(2);
        const text = lastUser(req);
        expect(text).toContain('CURRENT PAGE:\n<untrusted_page_content>\nURL: https://form.example.test/next');
        expect(text).toContain('Synthetic footer link 7');
        return { name: 'step_done', args: { evidence: 'Name filled in and the next page is open.' } };
      },
    ]);
    const s = setup(model);
    const t = await s.run();
    expect(t.status).toBe('completed');
    // The old ref was refused at dispatch and never executed.
    expect(s.actions.map((a) => `${a.type}:${(a as { target?: { ref?: string } }).target?.ref ?? ''}`)).toEqual(['type:e1', 'click:e3']);
    expect(t.log.some((e) => /REFUSED \(POLICY_BLOCKED\): e2 is not on the current page/.test(e.text))).toBe(true);
    expect(model.decisions().map((r) => r.messages.length)).toEqual([2, 5, 8, 2]);
  });

  it('without the option every decision is one stateless message, as before PERF-08', async () => {
    const model = new ScriptedModel([
      () => ({ name: 'type_text', args: { ref: 'e1', text: 'Synthetic Person' } }),
      () => ({ name: 'click', args: { ref: 'e3' } }),
      () => ({ name: 'step_done', args: { evidence: 'Done.' } }),
    ]);
    const t = await setup(model, page(), false).run();
    expect(t.status).toBe('completed');
    expect(model.decisions().map((r) => r.messages.length)).toEqual([2, 2, 2]);
    expect(lastUser(model.decisions()[1]!)).toContain('Synthetic footer link 7');
  });
});
