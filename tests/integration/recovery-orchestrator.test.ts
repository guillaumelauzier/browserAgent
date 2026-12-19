import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import { AgentError, type ActionResult, type PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { el, fail, ok } from '../agent/helpers';

/** Scripted model: fixed interpreter and plan; the actor answers from a queue. */
class ScriptedModel implements ModelProvider {
  actor: { name: string; args?: Record<string, unknown> }[] = [];
  failWith?: AgentError;
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    if (this.failWith) throw this.failWith;
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Pay the invoice', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: 'Pay the invoice' }] });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Summary.' } };
    const next = this.actor.shift() ?? { name: 'give_up', args: { reason: 'script exhausted' } };
    return reply(next.name, next.args ?? {});
  }
}

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

function snapshot(refFor: string): PageSnapshot {
  return {
    url: 'https://shop.test/invoice',
    title: 'Invoice',
    documentId: 'd1',
    viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 },
    elements: [el({ ref: refFor, role: 'button', name: 'Pay now' }), el({ ref: 'e9', role: 'link', name: 'Receipt' })],
    truncated: 0,
    frames: [],
    headings: [],
  };
}

function setup(execute: (a: BrowserAction, n: number) => ActionResult, opts: { describe?: { baseUrl: string; model: string } } = {}) {
  const repo = new MemoryTaskRepository();
  const model = new ScriptedModel();
  const actions: BrowserAction[] = [];
  let snaps = 0;
  const orch = new ExecutionOrchestrator({
    repo,
    // The "Pay now" button gets a new ref in each snapshot, as after a re-render.
    executeAction: async (a) => (a.type === 'snapshot' ? ok(a, 'not_applicable', snapshot(`e${++snaps}`)) : (actions.push(a), execute(a, actions.length))),
    getProvider: async () => model,
    ...(opts.describe && { describeProvider: async () => opts.describe! }),
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
    getTab: async () => undefined,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
  });
  const settle = async (id: string) => {
    await orch.idle(id);
    return (await orch.get(id))!;
  };
  return { orch, model, actions, settle };
}

describe('recovery supervisor in the agent loop (M8)', () => {
  it('never repeats a click whose outcome is unknown without the user, even under a new ref', async () => {
    const s = setup((a, n) => (n === 1 ? { ...fail(a, 'TIMEOUT', true), target: el({ ref: 'e1', role: 'button', name: 'Pay now' }) } : ok(a)));
    s.model.actor = [
      { name: 'click', args: { ref: 'e1' } }, // times out: outcome unknown
      { name: 'click', args: { ref: 'e2' } }, // the same button again, re-rendered with a new ref
    ];
    const t0 = await s.orch.start({ instruction: 'Pay the invoice', tabId: 1 });
    let t = await s.settle(t0.id);
    expect(s.actions.filter((a) => a.type === 'click')).toHaveLength(1);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'question', question: expect.stringContaining('may already have happened') });
    expect(t.recovery?.uncertain).toMatchObject({ stepKey: 's1', code: 'TIMEOUT', target: { name: 'Pay now' } });
    expect(t.log.some((e) => e.text.includes('Recovery: uncertain_effect (TIMEOUT) → reselect'))).toBe(true);
    expect(t.log.some((e) => e.text.includes('Not repeating'))).toBe(true);

    // The user decides: the click may now be repeated, once, and the step finishes.
    s.model.actor = [{ name: 'click', args: { ref: 'e3' } }, { name: 'step_done', args: { evidence: 'Paid' } }];
    await s.orch.answer(t.id, 'repeat it');
    t = await s.settle(t.id);
    expect(t.status).toBe('completed');
    expect(s.actions.filter((a) => a.type === 'click')).toHaveLength(2);
    expect(t.recovery).toEqual({ replans: 0 });
  });

  it('lets the model continue by observing or choosing another element after an uncertain click', async () => {
    const s = setup((a, n) => (n === 1 ? fail(a, 'CONTENT_SCRIPT_UNAVAILABLE', true) : ok(a)));
    s.model.actor = [
      { name: 'click', args: { ref: 'e1' } },
      { name: 'click', args: { ref: 'e9' } }, // "Receipt": a different element
      { name: 'step_done', args: { evidence: 'Receipt shown, payment went through' } },
    ];
    const t0 = await s.orch.start({ instruction: 'Pay the invoice', tabId: 1 });
    const t = await s.settle(t0.id);
    expect(t.status).toBe('completed');
    expect(s.actions.map((a) => (a.type === 'click' ? a.target.ref : a.type))).toEqual(['e1', 'e9']);
    // Completing the step clears the uncertain record.
    expect(t.recovery?.uncertain).toBeUndefined();
  });

  it('escalates repeated failed recoveries on a step to the user', async () => {
    const s = setup((a) => fail(a, 'TARGET_NOT_FOUND'));
    // Each decision clicks the button's current ref (refs not on the current page are refused before execution, #144).
    s.model.actor = Array.from({ length: 12 }, (_, i) => ({ name: 'click', args: { ref: `e${1 + i}` } }));
    const t0 = await s.orch.start({ instruction: 'Pay the invoice', tabId: 1 });
    const t = await s.settle(t0.id);
    expect(t.status).toBe('awaiting_user');
    // 4 failures in a row reach the consecutive-failure limit first.
    expect(s.actions).toHaveLength(4);
    expect(t.pending).toMatchObject({ question: expect.stringContaining('keep failing') });
  });

  it('pauses with local-server advice when Ollama is offline, without touching the page', async () => {
    const s = setup((a) => ok(a), { describe: { baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b' } });
    s.model.failWith = new AgentError('MODEL_ERROR', 'Cannot reach the model provider: Failed to fetch', true, { reason: 'offline' });
    const t0 = await s.orch.start({ instruction: 'Pay the invoice', tabId: 1 });
    const t = await s.settle(t0.id);
    expect(t.status).toBe('paused');
    expect(t.error).toMatch(/Ollama is not reachable.*ollama serve.*paused/);
    expect(t.log.at(-1)?.text).toMatch(/^\[provider_offline\]/);
    expect(s.actions).toEqual([]);
  });
});
