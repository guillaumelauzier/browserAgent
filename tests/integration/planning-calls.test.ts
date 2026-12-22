/**
 * PERF-10 (#174): fewer planning calls. Through the REAL orchestrator and
 * BrowserController (policy, approvals, manual-only sites) with a scripted
 * model that records every request. Synthetic pages only; these are mock
 * results, not live certification.
 *
 * - Any new task that is not planned in code is interpreted and planned in ONE
 *   `submit_task_and_plan` call.
 * - A single-step `simple` task (PERF-11 rules) that the Milestone 02 compiler
 *   and the PERF-13 native route did not take is planned in code when the
 *   profile's `skipPlannerForSingleStep` is on (Fast, Balanced).
 * - Plan approval, the read-only floor and every dispatch check are unchanged.
 */
import { describe, expect, it } from 'vitest';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { SUBMIT_TASK_AND_PLAN_TOOL, parseTaskAndPlan } from '../../src/agent/planner/TaskPlanner';
import { INTERPRET_AND_PLAN_SYSTEM, SECURITY_RULES } from '../../src/agent/prompts';
import { ToolArgumentError } from '../../src/agent/tools/browserTools';
import type { TaskRecord } from '../../src/agent/types';
import type { ResolvedElement } from '../../src/shared/types/results';
import { element, makeEnv, runTask, syntheticSite, type CallView, type SitePage, type Wire } from '../perf/inferenceHarness';

const ORIGIN = 'https://shop.example.test';
const page = (path: string, title: string, p: Partial<SitePage> = {}): SitePage => ({ url: `${ORIGIN}${path}`, title, elements: [], text: `${title}. Synthetic text.`, headings: [title], links: [], ...p });

function site(extra: ResolvedElement[] = []) {
  const form = page('/contact', 'Synthetic Contact Form', {
    text: 'Synthetic Contact Form. Write to the synthetic team.',
    elements: [
      element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true, inForm: true }),
      element({ ref: 'e2', role: 'textbox', tag: 'input', type: 'email', name: 'Email', editable: true, inForm: true }),
      element({ ref: 'e3', role: 'button', tag: 'button', type: 'submit', name: 'Submit', inForm: true }),
      element({ ref: 'e4', role: 'link', tag: 'a', name: 'Privacy', href: `${ORIGIN}/privacy` }),
      ...extra,
    ],
  });
  const privacy = page('/privacy', 'Synthetic Privacy');
  const thanks = page('/thanks', 'Synthetic Thanks');
  return syntheticSite({ [form.url]: form, [privacy.url]: privacy, [thanks.url]: thanks }, form.url, { onSubmit: { [form.url]: thanks.url } });
}

/** Two buttons named Save: PERF-13 falls back (ambiguous), so the single-step task reaches PERF-10. */
const TWO_SAVES = [element({ ref: 'e5', role: 'button', name: 'Save' }), element({ ref: 'e6', role: 'button', name: 'Save' })];
const SINGLE = 'Click the Save button';
/**
 * The native route cannot resolve the target (the only "Save" is a link, not the button the owner named), so the step
 * goes to the model. (Two identical Save buttons no longer reach the model: the owner is asked which one first.)
 */
const SAVE_LINK_ONLY = [element({ ref: 'e5', role: 'link', name: 'Save' })];
const COMPLEX = 'Type "Synthetic Person" into Name, then click Submit.';

/** Plans one step; the first decision does `act`, then step_done. */
function model(act: Wire = { name: 'click', args: { ref: 'e5' } }, spec: Record<string, unknown> = {}, steps: unknown[] = [{ id: 's1', kind: 'subgoal', description: 'Synthetic step' }]) {
  return (c: CallView): Wire => {
    if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'Synthetic goal', inputs: {}, constraints: [], success_criteria: [], ...spec } };
    if (c.purpose === 'plan') return { name: 'submit_plan', args: { steps } };
    if (c.purpose === 'decide') return c.n === 1 ? act : { name: 'step_done', args: { evidence: 'Done.' } };
    return 'Synthetic summary.';
  };
}

const performed = (r: { content: { calls: { type: string; body?: unknown }[] } }) => r.content.calls.filter((c) => c.type === 'perform').map((c) => (c.body as { action: { type: string; target?: { ref?: string } } }).action);
/** Model calls before the first decision (the first action is chosen by the first decision). */
const beforeFirstDecision = (calls: { purpose: string }[]) => {
  const i = calls.findIndex((c) => c.purpose === 'decide' || c.purpose === 'condition');
  return i < 0 ? calls.length : i;
};

describe('PERF-10 combined interpret + plan', () => {
  it('a multi-step task is interpreted and planned in one call (2 → 1 before the first action), with the same actions', async () => {
    const steps = [{ id: 's1', kind: 'subgoal', description: 'Type Synthetic Person into Name and click Submit', idempotent: false }];
    const onThanks = (c: CallView) => c.user.includes(`URL: ${ORIGIN}/thanks\n`);
    const act = (c: CallView): Wire =>
      c.purpose !== 'decide' ? model(undefined, {}, steps)(c) : onThanks(c) ? { name: 'step_done', args: { evidence: 'The thank-you page is shown.' } } : !/"Name"[^\n]*value=/.test(c.user) ? { name: 'type_text', args: { ref: 'e1', text: 'Synthetic Person' } } : { name: 'click', args: { ref: 'e3' } };
    const before = await runTask({ instruction: COMPLEX, site: site(), decide: act, fewerPlanningCalls: false, nativeRoutes: false });
    const after = await runTask({ instruction: COMPLEX, site: site(), decide: act, nativeRoutes: false });
    expect(before.task.status).toBe('completed');
    expect(after.task.status).toBe('completed');
    expect(before.calls.slice(0, 2).map((c) => c.purpose)).toEqual(['interpret', 'plan']);
    expect(after.calls[0]).toMatchObject({ purpose: 'interpret_plan', tools: ['submit_task_and_plan'] });
    expect(beforeFirstDecision(before.calls)).toBe(2);
    expect(beforeFirstDecision(after.calls)).toBe(1);
    expect(after.calls.length).toBe(before.calls.length - 1);
    expect(performed(after)).toEqual(performed(before));
    expect(after.task.spec).toEqual(before.task.spec);
    expect(after.task.plan).toEqual(before.task.plan);
  });

  it('the combined prompt carries the security rules and the user text only as the instruction', () => {
    expect(INTERPRET_AND_PLAN_SYSTEM).toContain(SECURITY_RULES);
    expect(INTERPRET_AND_PLAN_SYSTEM).toContain('Call submit_task_and_plan exactly once');
    const props = (SUBMIT_TASK_AND_PLAN_TOOL.parameters as { properties: Record<string, unknown>; required: string[] });
    expect(Object.keys(props.properties).sort()).toEqual(['constraints', 'goal', 'inputs', 'read_only', 'steps', 'success_criteria']);
    expect(props.required).toContain('steps');
  });

  it('both halves are validated as the separate calls validate them', () => {
    const call = (args: unknown) => ({ id: 'c1', name: 'submit_task_and_plan', arguments: JSON.stringify(args) });
    expect(() => parseTaskAndPlan(call({ goal: '', inputs: {}, constraints: [], success_criteria: [], steps: [{ id: 's1', kind: 'subgoal', description: 'x' }] }))).toThrow(ToolArgumentError);
    expect(() => parseTaskAndPlan(call({ goal: 'Synthetic', inputs: {}, constraints: [], success_criteria: [], steps: [] }))).toThrow(ToolArgumentError);
    expect(() => parseTaskAndPlan(call({ goal: 'Synthetic', inputs: {}, constraints: [], success_criteria: [], steps: [{ id: 's1', kind: 'shell', description: 'x' }] }))).toThrow(ToolArgumentError);
    const ok = parseTaskAndPlan(call({ goal: 'Synthetic', inputs: { a: 1 }, constraints: [], success_criteria: [], read_only: true, steps: [{ id: 's1', kind: 'subgoal', description: 'Read the page' }] }));
    expect(ok.spec).toMatchObject({ goal: 'Synthetic', readOnly: true });
    expect(ok.steps).toEqual([{ id: 's1', kind: 'subgoal', description: 'Read the page' }]);
  });

  it('off (the dependency absent): interpret and plan are two calls, as before', async () => {
    const r = await runTask({ instruction: COMPLEX, site: site(), decide: model({ name: 'give_up', args: { reason: 'Synthetic.' } }), fewerPlanningCalls: false, nativeRoutes: false });
    expect(r.calls.slice(0, 2).map((c) => c.purpose)).toEqual(['interpret', 'plan']);
  });
});

describe('PERF-10 single-step simple task planned in code', () => {
  it('no interpret or plan call: the spec and one step are built in code, only the decision loop uses the model', async () => {
    const r = await runTask({ instruction: SINGLE, site: site(SAVE_LINK_ONLY), decide: model() });
    expect(r.task.status).toBe('completed');
    expect(r.calls.map((c) => c.purpose)).toEqual(['decide', 'decide']);
    expect(beforeFirstDecision(r.calls)).toBe(0);
    expect(r.task.plan?.steps).toEqual([{ id: 's1', kind: 'subgoal', description: SINGLE, idempotent: false }]);
    expect(r.task.spec).toMatchObject({ goal: SINGLE, inputs: {} });
    expect(r.task.spec?.readOnly).toBeUndefined();
    expect(r.task.complexity).toMatchObject({ complexity: 'simple', taskClass: 'simple_interaction', steps: 1, native: { outcome: 'fallback' } });
    expect(performed(r)).toEqual([expect.objectContaining({ type: 'click', target: expect.objectContaining({ ref: 'e5' }) })]);
  });

  it('a native route still takes its forms first (no overlap): 0 model calls', async () => {
    const r = await runTask({ instruction: 'Click the Privacy link', site: site(), decide: () => { throw new Error('the model must not be called'); } });
    expect(r.calls).toHaveLength(0);
    expect(r.task.complexity?.native?.outcome).toBe('executed');
    expect((r.task.plan?.steps[0] as { native?: unknown } | undefined)?.native).toBeDefined();
  });

  it('Advanced (skipPlannerForSingleStep off) and a Balanced override off use the one combined call instead', async () => {
    for (const settings of [(s: { performance?: unknown }) => (s.performance = { profile: 'advanced' }), (s: { performance?: unknown }) => (s.performance = { profile: 'balanced', overrides: { balanced: { skipPlannerForSingleStep: false } } })]) {
      const r = await runTask({ instruction: SINGLE, site: site(SAVE_LINK_ONLY), decide: model(), settings });
      expect(r.task.status).toBe('completed');
      expect(r.calls[0]!.purpose).toBe('interpret_plan');
      expect(beforeFirstDecision(r.calls)).toBe(1);
    }
  });

  it('a multi-step or unclear instruction is never planned in code', async () => {
    // The last one is classed simple by the PERF-11 rules (one click on a long name); PERF-10 also requires one sentence.
    for (const instruction of [COMPLEX, 'Click the Save button if it is enabled', 'Make it nicer', 'Click the Save button exactly once. Verify that a message appears. Complete the task.']) {
      const r = await runTask({ instruction, site: site(TWO_SAVES), decide: model({ name: 'give_up', args: { reason: 'Synthetic.' } }), nativeRoutes: false });
      expect(r.calls[0]?.purpose, instruction).toBe('interpret_plan');
    }
  });
});

describe('PERF-10 security: approvals, the read-only floor and dispatch checks unchanged', () => {
  it('supervised: the plan is still approved before anything is dispatched (code-planned: 0 calls; combined: 1 call)', async () => {
    for (const [instruction, calls] of [[SINGLE, 0], [COMPLEX, 1]] as const) {
      const s = site(TWO_SAVES);
      const e = makeEnv({ site: s, decide: model(), nativeRoutes: false });
      const started = await e.orch.start({ instruction, tabId: 1 });
      await e.orch.idle(started.id);
      const t = await e.orch.get(started.id);
      expect(t.status, instruction).toBe('awaiting_plan_approval');
      expect(t.pending).toEqual({ kind: 'plan_approval' });
      expect(e.model.calls, instruction).toHaveLength(calls);
      expect(s.content.calls.some((c) => c.type === 'perform')).toBe(false);
      // Rejecting the plan dispatches nothing.
      await e.orch.approvePlan(started.id, false);
      await e.orch.idle(started.id);
      expect(s.content.calls.some((c) => c.type === 'perform')).toBe(false);
    }
  });

  it('a code-planned form submit asks for the same approval as the two-call path; rejected means not performed', async () => {
    const out: Record<string, { summary: string; reasons: string[] }[]> = {};
    for (const fewerPlanningCalls of [true, false]) {
      const s = site();
      const r = await runTask({ instruction: 'Click the Submit button', site: s, decide: model({ name: 'click', args: { ref: 'e3' } }), nativeRoutes: false, fewerPlanningCalls, approve: false });
      out[String(fewerPlanningCalls)] = r.approvalRequests;
      expect(r.approvalsAsked).toBeGreaterThanOrEqual(1);
      expect(performed(r)).toEqual([]);
      expect(s.current().url).toBe(`${ORIGIN}/contact`);
    }
    // The same request (summary and reasons); the code-planned step's click also names the target's role and name.
    expect({ summary: out.true![0]!.summary, reasons: out.true![0]!.reasons }).toEqual({ summary: out.false![0]!.summary, reasons: out.false![0]!.reasons });
    expect(out.true![0]!.reasons.join(' ')).toMatch(/submits a form/i);
  });

  it('read_only from the combined answer: reading steps are compacted and a click is refused at dispatch', async () => {
    const steps = [
      { id: 's1', kind: 'subgoal', description: 'Read the title' },
      { id: 's2', kind: 'subgoal', description: 'Read the headings' },
    ];
    const r = await runTask({ instruction: 'Look at the Synthetic team section and tell me what it says, read only', site: site(), decide: model({ name: 'click', args: { ref: 'e4' } }, { read_only: true }, steps) });
    expect(r.calls[0]!.purpose).toBe('interpret_plan');
    expect(r.task.spec?.readOnly).toBe(true);
    expect(r.task.plan?.steps).toHaveLength(1);
    expect(performed(r)).toEqual([]);
  });

  it('the scope floor applies to the merged result: a read scope makes the task read-only whatever the model says', async () => {
    const repo = new MemoryTaskRepository();
    const s = site();
    const e = makeEnv({ site: s, decide: model({ name: 'click', args: { ref: 'e4' } }, { read_only: false }, [{ id: 's1', kind: 'subgoal', description: 'Click the Privacy link' }]), repo, settings: (st) => (st.executionMode = 'autonomous') });
    const t = 1_700_000_000_000;
    const seeded: TaskRecord = {
      id: 'task_synthetic_read',
      instruction: 'Synthetic read-only task about the contact page',
      status: 'paused',
      mode: 'autonomous',
      variables: {},
      completed: [],
      log: [],
      stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 },
      createdAt: t,
      updatedAt: t,
      tabId: 1,
      ownedTabs: [1],
      scope: { mode: 'read', reason: 'Synthetic read scope.' },
    };
    await repo.put(seeded);
    await e.orch.resume(seeded.id);
    await e.orch.idle(seeded.id);
    const done = await e.orch.get(seeded.id);
    expect(e.model.calls[0]!.purpose).toBe('interpret_plan');
    expect(done.spec?.readOnly).toBe(true);
    expect(performed({ content: s.content })).toEqual([]);
    expect(s.current().url).toBe(`${ORIGIN}/contact`);
  });

  it('LinkedIn stays manual-only on the combined path: nothing is opened', async () => {
    const url = 'https://www.linkedin.com/in/synthetic-person-0000';
    const s = site();
    const r = await runTask({ instruction: `Open ${url} and read the headline, then come back`, site: s, decide: model({ name: 'navigate', args: { url } }) });
    expect(r.calls[0]!.purpose).toBe('interpret_plan');
    expect(r.actions.filter((a) => a.type === 'navigate' && a.ok)).toHaveLength(0);
    expect(s.current().url).toBe(`${ORIGIN}/contact`);
  });
});
