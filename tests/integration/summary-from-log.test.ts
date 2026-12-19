import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { summaryFromVerifiedLog } from '../../src/agent/orchestrator/logSummary';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { AgentLogEntry, CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { el, fail, ok } from '../agent/helpers';

/**
 * PERF-24 (#174): the summary of an all-verified act task is written from the
 * verified action log with no model call; any unverified, failed, refused or
 * skipped step, remembered value or question still goes to the model. The
 * summary never says less than the ledger (#144). Synthetic fixtures only.
 */

type ToolStep = { name: string; args?: Record<string, unknown> };
const MODEL_SUMMARY = 'Synthetic model summary.';

class ScriptedModel implements ModelProvider {
  requests: CompletionRequest[] = [];
  actor: ToolStep[] = [];
  constructor(public plan: unknown[]) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(req);
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Do the synthetic task', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: this.plan });
    if (names.includes('evaluate_condition')) return reply('evaluate_condition', { result: false, evidence: 'Synthetic: no banner.' });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: MODEL_SUMMARY } };
    const next = this.actor.shift() ?? { name: 'give_up', args: { reason: 'script exhausted' } };
    return reply(next.name, next.args ?? {});
  }
  /** Requests with no tools: the summary (or a page answer). */
  get summaryCalls(): number {
    return this.requests.filter((r) => !r.tools?.length).length;
  }
}

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

function snapshot(): PageSnapshot {
  return {
    url: 'https://synthetic-shop.example/',
    title: 'Synthetic page',
    documentId: 'd1',
    viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 },
    elements: [el({ ref: 'e1', name: 'Synthetic Submit' })],
    truncated: 0,
    frames: [],
    headings: [],
  };
}

function setup(opts: { plan?: unknown[]; execute?: (a: BrowserAction, n: number) => ActionResult; summaryFromLog?: boolean } = {}) {
  const model = new ScriptedModel(opts.plan ?? [{ id: 's1', kind: 'subgoal', description: 'Open the synthetic page' }, { id: 's2', kind: 'subgoal', description: 'Click Synthetic Submit' }]);
  const settings = mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' });
  let n = 0;
  const target = el({ ref: 'e1', role: 'button', name: 'Synthetic Submit' });
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: async (a) => {
      if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
      const r = opts.execute ? opts.execute(a, n++) : ok(a);
      if (a.type === 'navigate') return { ...r, result: { url: (a as { url: string }).url } };
      return a.type === 'click' ? { ...r, target } : r;
    },
    getProvider: async () => model,
    getSettings: async () => settings,
    getTab: async () => undefined,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    summaryFromLog: opts.summaryFromLog ?? true,
  });
  return {
    model,
    async run(instruction = 'Open the synthetic page and click Synthetic Submit') {
      const t = await orch.start({ instruction, tabId: 1 });
      await orch.idle(t.id);
      return (await orch.get(t.id))!;
    },
  };
}

const NAV_AND_CLICK: ToolStep[] = [
  { name: 'navigate', args: { url: 'https://synthetic-shop.example/form' } },
  { name: 'step_done', args: { evidence: 'The form page is open.' } },
  { name: 'click', args: { ref: 'e1' } },
  { name: 'step_done', args: { evidence: 'Submitted.' } },
];

/** Every verified action in the ledger appears in the summary, in order (#144: never say less than the log). */
function expectSummaryCoversLedger(task: TaskRecord) {
  const verified = task.log.filter((e) => e.kind === 'result' && e.outcome?.verification === 'verified');
  const lines = task.summary!.split('\n').filter((l) => /^\d+\. /.test(l));
  expect(lines).toHaveLength(verified.length);
  expect(lines.every((l) => l.endsWith('(verified)'))).toBe(true);
  expect(task.summary).toContain(`${task.stats.actions} action(s), all verified`);
}

describe('PERF-24: summary from the verified log (#174)', () => {
  it('an all-verified act task gets a truthful summary with 0 summary calls', async () => {
    const s = setup();
    s.model.actor = [...NAV_AND_CLICK];
    const t = await s.run();
    expect(t.status).toBe('completed');
    expect(t.stats).toMatchObject({ actions: 2, verified: 2, unverified: 0, failed: 0 });
    expect(s.model.summaryCalls).toBe(0);
    expect(t.summarySource).toBe('log');
    expect(t.summary).not.toBe(MODEL_SUMMARY);
    expect(t.summary).toContain('Click button "Synthetic Submit" (verified)');
    // The report says where the summary came from, not "reported by the model".
    expect(t.report?.objective.detail).toMatch(/verified action log/);
    expect(t.report?.actions).toMatchObject({ executed: 2, verified: 2, failed: 0, refused: 0 });
    expectSummaryCoversLedger(t);
    // No element reference reaches the user.
    expect(t.summary).not.toMatch(/\bref=|\be1\b/);
  });

  it('never omits a verified navigation (#144: the summary must not contradict the ledger)', async () => {
    const s = setup();
    s.model.actor = [...NAV_AND_CLICK];
    const t = await s.run();
    expect(t.pageLoads).toBe(1);
    expect(t.log.some((e) => e.kind === 'action' && e.text.startsWith('Navigate to'))).toBe(true);
    // This fails if the deterministic summary drops the navigation the ledger records.
    expect(t.summary).toMatch(/^1\. Navigate to synthetic-shop\.example\b.*\(verified\)$/m);
    expect(t.summary).toContain('The task loaded 1 page(s).');
    expect(t.summary).not.toMatch(/no navigation|did not navigate|without navigat/i);
  });

  it('is off unless enabled: the model writes the summary as before', async () => {
    const s = setup({ summaryFromLog: false });
    s.model.actor = [...NAV_AND_CLICK];
    const t = await s.run();
    expect(t.status).toBe('completed');
    expect(s.model.summaryCalls).toBe(1);
    expect(t.summary).toBe(MODEL_SUMMARY);
    expect(t.summarySource).toBeUndefined();
    expect(t.report?.objective.detail).toMatch(/Reported by the model/);
  });

  it('an unverified action still asks the model', async () => {
    const s = setup({ execute: (a) => (a.type === 'click' ? ok(a, 'no_observable_change') : ok(a)) });
    s.model.actor = [...NAV_AND_CLICK.slice(0, 3), { name: 'step_done', args: { evidence: 'Submitted.' } }, { name: 'step_done', args: { evidence: 'Submitted.' } }];
    const t = await s.run();
    expect(t.stats.unverified).toBeGreaterThan(0);
    expect(s.model.summaryCalls).toBe(1);
    expect(t.summarySource).toBeUndefined();
  });

  it('a failed action (even when a retry then succeeds) still asks the model', async () => {
    const s = setup({ execute: (a, n) => (n === 0 ? fail(a, 'NAVIGATION_FAILED', true) : ok(a)) });
    s.model.actor = [{ name: 'navigate', args: { url: 'https://synthetic-shop.example/missing' } }, ...NAV_AND_CLICK];
    const t = await s.run();
    expect(t.status).toBe('completed');
    expect(t.stats.failed).toBe(1);
    expect(s.model.summaryCalls).toBe(1);
    expect(t.summary).toBe(MODEL_SUMMARY);
  });

  it('a skipped branch (a condition step) still asks the model', async () => {
    const s = setup({ plan: [{ id: 's1', kind: 'subgoal', description: 'Click Synthetic Submit' }, { id: 'c1', kind: 'condition', description: 'Banner?', when: 'A banner is shown', then: [{ id: 'c1a', kind: 'subgoal', description: 'Close it' }], else: [] }] });
    s.model.actor = [NAV_AND_CLICK[2]!, NAV_AND_CLICK[3]!];
    const t = await s.run();
    expect(t.status).toBe('completed');
    expect(t.stats).toMatchObject({ actions: 1, verified: 1 });
    expect(s.model.summaryCalls).toBe(1);
    expect(t.summarySource).toBeUndefined();
  });

  it('a remembered value needs wording: the model writes the summary', async () => {
    const s = setup({ plan: [{ id: 's1', kind: 'subgoal', description: 'Click Synthetic Submit and keep the order number' }] });
    s.model.actor = [NAV_AND_CLICK[2]!, { name: 'remember', args: { key: 'order', value: 'SYNTHETIC-0000' } }, { name: 'step_done', args: { evidence: 'Order SYNTHETIC-0000.' } }];
    const t = await s.run('Click Synthetic Submit');
    expect(t.stats).toMatchObject({ actions: 1, verified: 1, failed: 0, unverified: 0 });
    expect(s.model.summaryCalls).toBe(1);
    expect(t.summary).toBe(MODEL_SUMMARY);
  });

  it('a question in the instruction needs wording: the model writes the answer', async () => {
    const s = setup();
    s.model.actor = [...NAV_AND_CLICK];
    const t = await s.run('Open the synthetic page, click Synthetic Submit and tell me what the confirmation says.');
    expect(t.stats).toMatchObject({ actions: 2, verified: 2 });
    expect(s.model.summaryCalls).toBe(1);
    expect(t.summary).toBe(MODEL_SUMMARY);
  });

  it('a step completed without any action of its own still asks the model', async () => {
    const s = setup();
    s.model.actor = [{ name: 'step_done', args: { evidence: 'Already open.' } }, NAV_AND_CLICK[2]!, NAV_AND_CLICK[3]!];
    const t = await s.run();
    expect(t.status).toBe('completed');
    expect(t.stats).toMatchObject({ actions: 1, verified: 1 });
    expect(s.model.summaryCalls).toBe(1);
  });
});

describe('summaryFromVerifiedLog (unit, synthetic records)', () => {
  const base = (log: AgentLogEntry[], extra: Partial<TaskRecord> = {}): TaskRecord => ({
    id: 't',
    instruction: 'Open the synthetic page and click Synthetic Submit',
    spec: { goal: 'g', inputs: {}, constraints: [], successCriteria: [] },
    plan: { steps: [{ id: 's1', kind: 'subgoal', description: 'Open and submit' }], revision: 1 },
    status: 'running',
    mode: 'autonomous',
    variables: {},
    completed: ['s1'],
    log: [{ at: 0, kind: 'user', text: 'Open the synthetic page and click Synthetic Submit' }, ...log],
    stats: { actions: 2, verified: 2, unverified: 0, failed: 0, modelCalls: 4 },
    createdAt: 0,
    updatedAt: 0,
    pageLoads: 1,
    ...extra,
  });
  const nav: AgentLogEntry[] = [
    { at: 1, kind: 'action', stepKey: 's1', text: 'Navigate to https://synthetic-shop.example/form' },
    { at: 2, kind: 'result', stepKey: 's1', text: 'VERIFIED: url changed', outcome: { success: true, verification: 'verified' } },
  ];
  const click: AgentLogEntry[] = [
    { at: 3, kind: 'action', stepKey: 's1', text: 'Click ref=e7' },
    { at: 4, kind: 'result', stepKey: 's1', text: 'VERIFIED on button "Synthetic Submit": synthetic page changed', outcome: { success: true, verification: 'verified' } },
  ];

  it('lists every verified action, the navigation first, with no reference or full address', () => {
    const s = summaryFromVerifiedLog(base([...nav, ...click]))!;
    expect(s.split('\n')).toEqual([
      'Completed 1 plan step(s) with 2 action(s), all verified on the page:',
      '1. Navigate to synthetic-shop.example (verified)',
      '2. Click button "Synthetic Submit" (verified)',
      'The task loaded 1 page(s).',
      'Written from the verified action log.',
    ]);
  });

  it('refuses (returns undefined) whenever the log holds anything but verified successes', () => {
    const refused: AgentLogEntry = { at: 5, kind: 'result', stepKey: 's1', text: 'REFUSED (POLICY_BLOCKED): x', outcome: { success: false, verification: 'not_applicable', errorCode: 'POLICY_BLOCKED' } };
    const read: AgentLogEntry = { at: 5, kind: 'result', stepKey: 's1', text: 'DONE (120 chars read)', outcome: { success: true, verification: 'not_applicable' } };
    const cases: [string, TaskRecord][] = [
      ['a refused action', base([...nav, ...click, refused], { stats: { actions: 2, verified: 2, unverified: 0, failed: 0, modelCalls: 4 } })],
      ['a read result', base([...nav, ...click, read], { stats: { actions: 3, verified: 2, unverified: 0, failed: 0, modelCalls: 4 } })],
      ['a step accepted on the model\'s evidence only', base([...nav, ...click, { at: 6, kind: 'thought', stepKey: 's1', text: "Step accepted on the model's evidence only (UNVERIFIED): x" }])],
      ['a visual judgement', base([...nav, ...click, { at: 6, kind: 'thought', stepKey: 's1', text: 'Step done (visual check)', visual: true }])],
      ['a user answer', base([...nav, ...click, { at: 6, kind: 'user', text: 'Q: which?\nA: the first' }])],
      ['an error entry', base([...nav, ...click, { at: 6, kind: 'error', text: 'No screenshot sent' }])],
      ['a remembered value', base([...nav, ...click, { at: 6, kind: 'thought', stepKey: 's1', text: 'Remembered order = "SYNTHETIC-0000"' }])],
      ['an incomplete plan', base([...nav, ...click], { plan: { steps: [{ id: 's1', kind: 'subgoal', description: 'a' }, { id: 's2', kind: 'subgoal', description: 'b' }], revision: 1 } })],
      ['a loop step', base([...nav, ...click], { plan: { steps: [{ id: 's1', kind: 'loop', description: 'each', over: 'items', as: 'item', body: [] }], revision: 1 } })],
      ['declared outputs', base([...nav, ...click], { spec: { goal: 'g', inputs: {}, constraints: [], successCriteria: [], outputs: ['price'] } })],
      ['a read-only task', base([...nav, ...click], { spec: { goal: 'g', inputs: {}, constraints: [], successCriteria: [], readOnly: true } })],
      ['an action with an unknown outcome', base([...nav, ...click], { recovery: { replans: 0, uncertain: { stepKey: 's1', summary: 'Click', at: 0 } as never } })],
      ['a revised plan', base([...nav, ...click], { replans: 1 })],
      ['a safety event', base([...nav, ...click], { safety: [{ kind: 'document_changed', detail: 'x', at: 0 } as never] })],
      ['no action at all', base([], { stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 3 } })],
      ['stats that disagree with the log', base([...nav], { stats: { actions: 2, verified: 2, unverified: 0, failed: 0, modelCalls: 4 } })],
    ];
    for (const [label, task] of cases) expect(summaryFromVerifiedLog(task), label).toBeUndefined();
  });
});
