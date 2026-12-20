/**
 * Live Test 04 regression: a multi-step task "go to an authorized destination,
 * then retrieve the page title" must run through without asking the owner:
 * navigation → destination verified → title read from the browser's tab
 * record (no model decision) → completed. Synthetic pages and a scripted
 * model that behaves like a small local model (it asks "what next?" instead
 * of declaring the step done).
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type SettingsPatch } from '../../src/shared/types/settings';
import { el, fail, ok } from '../agent/helpers';

const START = 'https://start.example.test/home';
const DEST = 'https://docs.example.test/guide';
const DEST_TITLE = 'Synthetic Guide — Getting started';

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

type Decide = (req: CompletionRequest, n: number) => { name: string; args?: Record<string, unknown> };

class Model implements ModelProvider {
  requests: CompletionRequest[] = [];
  actorCalls = 0;
  constructor(
    private steps: { id: string; kind: 'subgoal'; description: string }[],
    private decide: Decide,
  ) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(req);
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Open the synthetic guide and report its title', inputs: {}, constraints: [], success_criteria: ['The title of the guide page is reported'] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: this.steps });
    if (!names.length) {
      const user = String(req.messages.at(-1)?.content ?? '');
      return { finishReason: 'stop', message: { role: 'assistant', content: user.includes(DEST_TITLE) ? `The page title is "${DEST_TITLE}".` : 'Done.' } };
    }
    return reply(...((d) => [d.name, d.args ?? {}] as const)(this.decide(req, ++this.actorCalls)));
  }
}

function setup(model: Model, o: { settings?: SettingsPatch; loading?: boolean; redirectTo?: string; failNavigations?: number; rejectNavigation?: boolean } = {}) {
  let url = START;
  let failNavigations = o.failNavigations ?? 0;
  const actions: BrowserAction[] = [];
  const snapshot = (): PageSnapshot => ({
    url,
    title: url === DEST ? DEST_TITLE : 'Synthetic start',
    documentId: url,
    viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 },
    elements: [el({ ref: 'e1', role: 'link', name: 'Guide', tag: 'a' })],
    truncated: 0,
    frames: [],
    headings: [],
  });
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: async (a): Promise<ActionResult> => {
      if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
      actions.push(a);
      if (a.type === 'navigate') {
        if (o.rejectNavigation) return fail(a, 'APPROVAL_REJECTED');
        if (failNavigations > 0) {
          failNavigations--;
          return fail(a, 'NAVIGATION_FAILED', true);
        }
        url = o.redirectTo ?? a.url;
        return ok(a, 'verified', { url });
      }
      if (a.type === 'inspectPage') return ok(a, 'not_applicable', { url, title: url === DEST ? DEST_TITLE : 'Synthetic start' });
      return ok(a);
    },
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous', ...o.settings }),
    getTab: async (id) => ({ id, windowId: 1, url, title: url === DEST ? DEST_TITLE : 'Synthetic start', active: true, status: o.loading ? 'loading' : 'complete', agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
  });
  const run = async (instruction: string): Promise<TaskRecord> => {
    const t = await orch.start({ instruction, tabId: 1 });
    await orch.idle(t.id);
    return orch.get(t.id);
  };
  return { orch, actions, run, get url() {
    return url;
  } };
}

const PLAN = [
  { id: 's1', kind: 'subgoal' as const, description: `Navigate to ${DEST}` },
  { id: 's2', kind: 'subgoal' as const, description: 'Retrieve the webpage title' },
];
const INSTRUCTION = `Go to ${DEST} and tell me the page title.`;

describe('Live Test 04: navigation → verified destination → title → completed', () => {
  it('a model that asks "what next?" after the verified navigation does not stop the plan', async () => {
    const model = new Model(PLAN, (_req, n) => (n === 1 ? { name: 'navigate', args: { url: DEST } } : { name: 'ask_user', args: { question: 'I have navigated to the page. What would you like me to do next?' } }));
    const s = setup(model);
    const t = await s.run(INSTRUCTION);
    expect(t.pending).toBeUndefined();
    expect(t.status).toBe('completed');
    expect(t.completed).toEqual(['s1', 's2']);
    expect(s.actions.map((a) => a.type)).toEqual(['navigate']);
    // No decision at all: the plan's own address is opened directly, and the title comes from the browser's tab record.
    expect(model.actorCalls).toBe(0);
    expect(t.variables.page_title).toBe(DEST_TITLE);
    expect(t.summary).toContain(DEST_TITLE);
    expect(t.log.map((l) => l.text).join('\n')).toMatch(/destination verified/i);
    expect(t.stats.failed).toBe(0);
  });

  it('a step whose destination is already open is done from the tab record, with no navigation and no decision', async () => {
    const plan = [{ id: 's1', kind: 'subgoal' as const, description: `Navigate to ${START}` }, PLAN[1]!];
    const m2 = new Model(plan, () => ({ name: 'give_up', args: { reason: 'should not be asked' } }));
    const s2 = setup(m2);
    const t = await s2.run(`Go to ${START} and tell me the page title.`);
    expect(t.status).toBe('completed');
    expect(s2.actions).toEqual([]);
    expect(m2.actorCalls).toBe(0);
    expect(t.summary).toContain('already at');
    expect(t.variables.page_title).toBe('Synthetic start');
  });

  it('supervised mode: after plan approval the same plan runs to completion without a question', async () => {
    const model = new Model(PLAN, (_req, n) => (n === 1 ? { name: 'navigate', args: { url: DEST } } : { name: 'ask_user', args: { question: 'What should I do now?' } }));
    const s = setup(model, { settings: { executionMode: 'supervised' } });
    const t0 = await s.run(INSTRUCTION);
    expect(t0.status).toBe('awaiting_plan_approval');
    await s.orch.approvePlan(t0.id, true);
    await s.orch.idle(t0.id);
    const t = await s.orch.get(t0.id);
    expect(t.status).toBe('completed');
    expect(t.summary).toContain(DEST_TITLE);
  });

  it('a tab still loading: the title is read from the page itself (it waits for the document), still with no model decision', async () => {
    const model = new Model(PLAN, (_req, n) => (n === 1 ? { name: 'navigate', args: { url: DEST } } : { name: 'ask_user', args: { question: 'What next?' } }));
    const s = setup(model, { loading: true });
    const t = await s.run(INSTRUCTION);
    expect(t.status).toBe('completed');
    expect(s.actions.map((a) => a.type)).toEqual(['navigate', 'inspectPage']);
    expect(model.actorCalls).toBe(0);
    expect(t.variables.page_title).toBe(DEST_TITLE);
  });

  it('a navigation that ends elsewhere is not taken as the destination: the model continues the step (hybrid)', async () => {
    const model = new Model(PLAN, () => ({ name: 'ask_user', args: { question: 'The page is not the guide. Which page did you mean?' } }));
    const s = setup(model, { redirectTo: 'https://start.example.test/other' });
    const t = await s.run(INSTRUCTION);
    // Not at the planned destination: the step is not auto-completed, the model takes over, and its real question reaches the owner.
    expect(s.actions.map((a) => a.type)).toEqual(['navigate']);
    expect(model.actorCalls).toBe(1);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'question' });
    expect(t.completed).toEqual([]);
  });

  it('the owner rejects the direct navigation: the owner is asked how to continue; no model decision first, and no second navigation after the answer', async () => {
    const model = new Model(PLAN, () => ({ name: 'give_up', args: { reason: 'The owner declined the navigation.' } }));
    const s = setup(model, { rejectNavigation: true });
    let t = await s.run(INSTRUCTION);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'question', question: 'You rejected that action. How would you like me to continue with this step?' });
    expect(model.actorCalls).toBe(0);
    expect(s.actions.map((a) => a.type)).toEqual(['navigate']);
    t = await s.orch.answer(t.id, 'Do not open it.');
    await s.orch.idle(t.id);
    t = await s.orch.get(t.id);
    // The answer does not count as the navigation being done: the step stays with the model, and the task is not completed.
    expect(t.completed).not.toContain('s1');
    expect(t.status).not.toBe('completed');
    expect(model.actorCalls).toBeGreaterThan(0);
    expect(s.actions.filter((a) => a.type === 'navigate')).toHaveLength(1);
  });

  it('a genuine question (not "what next") still reaches the owner', async () => {
    const plan = [{ id: 's1', kind: 'subgoal' as const, description: 'Fill in the synthetic form' }];
    const model = new Model(plan, () => ({ name: 'ask_user', args: { question: 'Which shipping address should I use?' } }));
    const s = setup(model);
    const t = await s.run('Fill in the synthetic form on this page');
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'question', question: expect.stringMatching(/shipping address/) });
  });

  it('deterministic completion report: no summary model call, the report gives the verified destination and the exact title', async () => {
    const model = new Model(PLAN, (_req, n) => (n === 1 ? { name: 'navigate', args: { url: DEST } } : { name: 'ask_user', args: { question: 'What next?' } }));
    const s = setup(model);
    const t = await s.run(INSTRUCTION);
    expect(t.status).toBe('completed');
    expect(t.summary).toBe(`Opened ${DEST} (destination verified). Page title: "${DEST_TITLE}". Completed 2 plan steps: 2 verified, 0 failed.`);
    // Interpreter, planner and one actor decision; no summary request (a request without tools).
    expect(model.requests.filter((r) => !(r.tools ?? []).length)).toHaveLength(0);
    expect(t.log.filter((l) => /^Asking the user/.test(l.text))).toHaveLength(0);
  });

  it('after a failed direct navigation, an unrelated click is refused, its ref is withdrawn, and a repeat ends inference: the planned navigation completes the step', async () => {
    const model = new Model(PLAN, () => ({ name: 'click', args: { ref: 'e1' } }));
    const s = setup(model, { failNavigations: 1 });
    const t = await s.run(INSTRUCTION);
    expect(t.status).toBe('completed');
    // No click ever reached the browser: the failed direct navigation, then the bounded recovery's navigation.
    expect(s.actions.map((a) => a.type)).toEqual(['navigate', 'navigate']);
    // The first proposal is outside the step; the identical second one targets the withdrawn ref.
    expect(t.log.filter((l) => l.kind === 'result' && /^REFUSED \(POLICY_BLOCKED\): This step only opens/.test(l.text))).toHaveLength(1);
    expect(t.log.filter((l) => l.kind === 'result' && /^REFUSED \(POLICY_BLOCKED\)/.test(l.text))).toHaveLength(2);
    // Two decisions only (the second identical proposal ends inference on the step); the refused ref is not shown again.
    expect(model.actorCalls).toBe(2);
    const prompts = model.requests.filter((r) => (r.tools ?? []).some((x) => x.name === 'step_done')).map((r) => r.messages.map((m) => String(m.content ?? '')).join('\n'));
    expect(prompts[0]).toContain('[e1]');
    expect(prompts[1]).not.toContain('[e1]');
    expect(t.log.map((l) => l.text).join('\n')).toMatch(/same refused action was proposed again/);
    expect(t.variables.page_title).toBe(DEST_TITLE);
  });

  it('the Live Test 04 loop: a refused click proposed again in a non-navigation step ends inference after two decisions, with nothing executed', async () => {
    const plan = [{ id: 's1', kind: 'subgoal' as const, description: 'Find the installation section of the synthetic guide' }];
    const model = new Model(plan, () => ({ name: 'click', args: { ref: 'e12' } }));
    const s = setup(model);
    const t = await s.run('Find the installation section of this guide');
    // Bounded recovery: one plan revision, which the owner approves (never a third proposal of the refused click).
    expect(t.status).toBe('awaiting_plan_approval');
    expect(t.replans).toBe(1);
    expect(s.actions).toEqual([]);
    expect(model.actorCalls).toBe(2);
    expect(t.log.map((l) => l.text).join('\n')).toMatch(/same refused action was proposed again/);
    expect(t.log.filter((l) => /^REFUSED \(POLICY_BLOCKED\)/.test(l.text))).toHaveLength(2);
  });

  it('different refused proposals are bounded too: inference on the step ends after four refusals', async () => {
    const plan = [{ id: 's1', kind: 'subgoal' as const, description: 'Find the installation section of the synthetic guide' }];
    const model = new Model(plan, (_r, n) => ({ name: 'click', args: { ref: `e${10 + n}` } }));
    const s = setup(model);
    const t = await s.run('Find the installation section of this guide');
    expect(t.status).toBe('awaiting_plan_approval');
    expect(s.actions).toEqual([]);
    expect(model.actorCalls).toBe(4);
  });

  it('a question about internal element refs never reaches the owner; asked again in the step, the task pauses with the reason', async () => {
    const plan = [{ id: 's1', kind: 'subgoal' as const, description: 'Find the installation section of the synthetic guide' }];
    const model = new Model(plan, () => ({ name: 'ask_user', args: { question: 'Which element ref should I click, e1?' } }));
    const s = setup(model);
    const t = await s.run('Find the installation section of this guide');
    expect(t.status).toBe('paused');
    expect(t.pending).toBeUndefined();
    expect(t.error).toMatch(/internal element references/);
    expect(model.actorCalls).toBe(2);
    expect(t.log.filter((l) => /^Asking the user/.test(l.text))).toHaveLength(0);
  });

  it('a real question that mentions a reference (a booking reference) still reaches the owner', async () => {
    const plan = [{ id: 's1', kind: 'subgoal' as const, description: 'Fill in the synthetic form' }];
    const model = new Model(plan, () => ({ name: 'ask_user', args: { question: 'What is your booking reference for the form?' } }));
    const s = setup(model);
    const t = await s.run('Fill in the synthetic form on this page');
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ question: expect.stringMatching(/booking reference/) });
  });
});

describe('Live Test 04: every decision keeps the objective, the limits, the progress and the verified results', () => {
  const PLAN3 = [
    { id: 's1', kind: 'subgoal' as const, description: `Navigate to ${DEST}` },
    { id: 's2', kind: 'subgoal' as const, description: 'Find the installation section' },
    { id: 's3', kind: 'subgoal' as const, description: 'Retrieve the webpage title' },
  ];
  const INSTR3 = `Go to ${DEST}, find the installation section, then tell me the page title.`;
  const actorPrompts = (m: Model) => m.requests.filter((r) => (r.tools ?? []).some((t) => t.name === 'step_done')).map((r) => r.messages.map((x) => String(x.content ?? '')).join('\n'));

  it('the decision after the verified navigation carries the instruction, authorization, [done]/[now]/[next] and the verified result', async () => {
    const model = new Model(PLAN3, (_req, n) => (n === 1 ? { name: 'navigate', args: { url: DEST } } : { name: 'step_done', args: { evidence: 'The installation heading is visible.' } }));
    const s = setup(model, { settings: { domainPolicy: { mode: 'allowlist', allow: ['example.test'], block: [] } } });
    const t = await s.run(INSTR3);
    const prompts = actorPrompts(model);
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    const second = prompts[1]!;
    expect(second.match(/^TASK GOAL:/gm)).toHaveLength(1);
    expect(second).toContain(`OWNER'S INSTRUCTION (original words; the goal above is derived from it): ${INSTR3}`);
    expect(second).toMatch(/^AUTHORIZATION:\n(?:- .*\n)*- Sites allowed by the owner's settings: example\.test\./m);
    expect(second).toMatch(/\[done\].*Navigate to/);
    expect(second).toMatch(/\[now\].*Find the installation section/);
    expect(second).toMatch(/\[next\].*Retrieve the webpage title/);
    expect(second).toMatch(/^VERIFIED SO FAR:\n(?:- .*\n)*- \[s1\] Step done: destination verified/m);
    // The instruction is shown once, not repeated as an owner answer.
    expect(second).not.toMatch(/^OWNER'S ANSWERS/m);
    expect(t.status).toBe('completed');
    expect(t.variables.page_title).toBe(DEST_TITLE);
  });

  it("repeated owner intervention: the owner's answer is in the next decision, and a further what-next question pauses instead of asking again", async () => {
    const model = new Model(PLAN3, (_req, n) => (n === 1 ? { name: 'navigate', args: { url: DEST } } : { name: 'ask_user', args: { question: 'What should I do next?' } }));
    const s = setup(model);
    const t1 = await s.run(INSTR3);
    // Suppressed once in the step, then the second ask in the same step reaches the owner (it may be a real gap).
    expect(t1.status).toBe('awaiting_user');
    expect(t1.completed).toEqual(['s1']);
    await s.orch.answer(t1.id, 'Look for the heading named Installation.');
    await s.orch.idle(t1.id);
    const t2 = await s.orch.get(t1.id);
    expect(t2.status).toBe('paused');
    expect(t2.pending).toBeUndefined();
    expect(t2.error).toMatch(/asked again what to do/);
    const last = actorPrompts(model).at(-1)!;
    expect(last).toMatch(/^OWNER'S ANSWERS \(in this task\):\n- .*Look for the heading named Installation/m);
    expect(last).toContain(`OWNER'S INSTRUCTION (original words; the goal above is derived from it): ${INSTR3}`);
    expect(last).toMatch(/^VERIFIED SO FAR:/m);
    // The owner was asked exactly once in the whole task.
    expect(t2.log.filter((l) => /^Asking the user/.test(l.text))).toHaveLength(1);
  });

  it('context isolation: a later task carries nothing from an earlier, unrelated task', async () => {
    const model = new Model(PLAN3, (_req, n) => (n === 1 ? { name: 'navigate', args: { url: DEST } } : { name: 'step_done', args: { evidence: 'Done.' } }));
    const s = setup(model);
    const first = await s.run(INSTR3);
    expect(first.status).toBe('completed');
    const before = model.requests.length;
    const other = [{ id: 's1', kind: 'subgoal' as const, description: 'Click the synthetic counter button' }];
    (model as unknown as { steps: typeof other }).steps = other;
    const t2 = await s.run('Click the synthetic counter button');
    expect(t2.id).not.toBe(first.id);
    const later = model.requests.slice(before).filter((r) => (r.tools ?? []).some((x) => x.name === 'step_done')).map((r) => r.messages.map((m) => String(m.content ?? '')).join('\n'));
    expect(later.length).toBeGreaterThan(0);
    for (const p of later) {
      // The tab itself still shows the guide (live page data); the earlier task's words, plan and results are absent.
      expect(p).not.toContain('installation section');
      expect(p).not.toContain('Retrieve the webpage title');
      expect(p).not.toContain('destination verified');
      expect(p).not.toMatch(/^VERIFIED SO FAR:/m);
      expect(p).not.toMatch(/^OWNER'S ANSWERS/m);
    }
  });
});
