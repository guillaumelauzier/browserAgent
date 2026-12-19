/**
 * M10 rollout gate 4 (issue #11): delegation wired into the real
 * ExecutionOrchestrator with a mock model provider and mock tabs. Synthetic
 * fixtures only. The durable log uses fake-indexeddb (tests/setup.ts), one
 * database per test.
 */
import { describe, expect, it, vi } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { DelegationService, DELEGATED_CHILD_BUDGET, DELEGATED_RESULT_TAG, scopeForTask } from '../../src/agent/multi/DelegationService';
import { IndexedDbDelegationLogStore, openDelegationDatabase, type DelegationLogStore, type LogCommit } from '../../src/agent/multi/durableLog';
import { adr014Roles, ADR014_SIMULATION_OPTIONS } from '../../src/agent/multi/defaults';
import { reconcileLog } from '../../src/agent/multi/reconcile';
import { checkInvariants } from '../../src/agent/multi/invariants';
import type { CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { AuditEntry } from '../../src/shared/types/messages';
import type { ActionResult, PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type Settings, type SettingsPatch } from '../../src/shared/types/settings';
import type { NewMemoryRecord } from '../../src/storage/memory/types';
import { el, fail, ok } from '../agent/helpers';

type Call = { name: string; args?: Record<string, unknown> };
type Actor = (ctx: { text: string; tools: string[]; goal: string; actions: number }) => Call;

/** Mock model: interpreter goal = instruction; one-step plan; actor chosen by a keyword in the goal. */
class MockModel implements ModelProvider {
  requests: CompletionRequest[] = [];
  constructor(public actors: Record<string, Actor>) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(req);
    const names = (req.tools ?? []).map((t) => t.name);
    const last = req.messages.at(-1)?.content;
    const text = typeof last === 'string' ? last : '';
    if (names.includes('submit_task')) return reply('submit_task', { goal: text.match(/Instruction:\n(.*)/)?.[1]?.trim() ?? 'x', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: 'Do it' }] });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Synthetic summary.' } };
    const goal = text.match(/^TASK GOAL: (.*)$/m)?.[1] ?? '';
    const history = text.split('RECENT HISTORY')[1]?.split('\n\n')[0] ?? '';
    const actions = (history.match(/ ACTION /g) ?? []).length;
    const key = Object.keys(this.actors).find((k) => goal.includes(k));
    const c = key ? this.actors[key]!({ text, tools: names, goal, actions }) : { name: 'give_up', args: { reason: 'no actor' } };
    return reply(c.name, c.args ?? {});
  }
}

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

const snapshot = (): PageSnapshot => ({
  url: 'https://synthetic.example/page',
  title: 'Synthetic page',
  documentId: 'd1',
  viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 },
  elements: [el({ ref: 'e1', name: 'Save' })],
  truncated: 0,
  frames: [],
  headings: [],
});

/** Fails the commit that would settle (or append) a chosen command; once. */
class FlakyStore implements DelegationLogStore {
  private intents = new Map<number, string>();
  failed = false;
  constructor(
    private readonly inner: DelegationLogStore,
    private readonly failSettleOf: (type: string, seq: number) => boolean,
  ) {}
  load(logId: string) {
    return this.inner.load(logId);
  }
  delete(logId: string) {
    return this.inner.delete(logId);
  }
  async commit(logId: string, changes: LogCommit) {
    for (const e of changes.append ?? []) this.intents.set(e.seq, e.command.type);
    for (const s of changes.settle ?? []) {
      if (!this.failed && this.failSettleOf(this.intents.get(s.seq) ?? '', s.seq)) {
        this.failed = true;
        throw new Error('synthetic crash before the outcome was saved');
      }
    }
    return this.inner.commit(logId, changes);
  }
}

let dbCounter = 0;

function setup(opts: { actors: Record<string, Actor>; settings?: SettingsPatch; execute?: (a: BrowserAction) => ActionResult | Promise<ActionResult>; store?: DelegationLogStore; repo?: MemoryTaskRepository; delegation?: false; memoryOn?: boolean } ) {
  const repo = opts.repo ?? new MemoryTaskRepository();
  const model = new MockModel(opts.actors);
  let settings: Settings = mergeSettings(mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous', agent: { delegation: { enabled: true } }, ...(opts.memoryOn && { memory: { enabled: true } }) }), opts.settings ?? {});
  const actions: BrowserAction[] = [];
  const audit: AuditEntry[] = [];
  const memoryWrites: NewMemoryRecord[] = [];
  const dbName = `delegation-runtime-${++dbCounter}`;
  const inner = new IndexedDbDelegationLogStore(() => openDelegationDatabase(dbName));
  const storeFactory = vi.fn(() => opts.store ?? inner);
  let clock = 1_000;
  const now = () => (clock += 10);
  const service = new DelegationService({
    store: storeFactory,
    now,
    audit: async (e) => void audit.push(e),
    memory: { create: async (r: NewMemoryRecord) => (memoryWrites.push(r), {} as never) },
  });
  const make = (svc: DelegationService | undefined) =>
    new ExecutionOrchestrator({
      repo,
      executeAction: async (a) => {
        if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
        actions.push(a);
        if (opts.execute) return opts.execute(a);
        if (a.type === 'extractText') return ok(a, 'not_applicable', { text: 'Synthetic value 0000' });
        return ok(a);
      },
      getProvider: async () => model,
      getSettings: async () => settings,
      getTab: async () => undefined,
      cancelApprovals: () => undefined,
      emit: () => undefined,
      keepAlive: () => () => undefined,
      sleep: async () => undefined,
      now,
      ...(svc && { delegation: svc }),
    });
  const orch = make(opts.delegation === false ? undefined : service);
  return {
    orch,
    repo,
    model,
    actions,
    audit,
    memoryWrites,
    service,
    storeFactory,
    inner,
    dbName,
    make,
    setSettings: (p: SettingsPatch) => (settings = mergeSettings(settings, p)),
    advance: (ms: number) => void (clock += ms),
    async start(instruction: string, tabId = 1) {
      const t = await orch.start({ instruction, tabId });
      await orch.settled();
      return t.id;
    },
    task: async (id: string) => (await repo.get(id))!,
    helpers: async (parentId: string) => (await repo.list(200)).filter((t) => t.delegation?.parentTaskId === parentId).sort((a, b) => a.createdAt - b.createdAt),
    /** The tree rebuilt from the durable log, with the oracle run on it. */
    async oracle(root: TaskRecord) {
      const r = reconcileLog(adr014Roles(scopeForTask(root)), await (opts.store ?? inner).load(root.id), ADR014_SIMULATION_OPTIONS);
      return { sim: r.sim, violations: checkInvariants(r.sim) };
    },
  };
}

/** Coordinator: delegates once (role/required from args), then finishes when the helper's value is in VALUES. */
const coordinator = (role: 'reader' | 'writer', instruction: string, required = false): Actor => ({ text, tools }) => {
  if (/helper_s1_/.test(text)) return { name: 'step_done', args: { evidence: 'The helper value is in VALUES.' } };
  if (/Delegated .* waiting for it\.|failed|was stopped|Decision recorded|completed\. /.test(text.split('RECENT HISTORY')[1] ?? '')) return { name: 'step_done', args: { evidence: 'Helper outcome noted.' } };
  return tools.includes('delegate_task') ? { name: 'delegate_task', args: { role, instruction, required } } : { name: 'give_up', args: { reason: 'delegate_task not offered' } };
};
/** Reads until an extraction succeeds, remembers the value, then finishes. */
const reader: Actor = ({ text }) => {
  if (!/chars read/.test(text)) return { name: 'extract_text', args: {} };
  if (!/"value"/.test(text)) return { name: 'remember', args: { key: 'value', value: 'Synthetic value 0000' } };
  return { name: 'step_done', args: { evidence: 'Read the synthetic value.' } };
};
const writer: Actor = ({ actions }) => (actions === 0 ? { name: 'click', args: { ref: 'e1' } } : { name: 'step_done', args: { evidence: 'Clicked Save; verified.' } });

describe('delegation runtime (M10 gate 4)', () => {
  it('setting off: no delegation tool is offered, no delegation record, and the delegation database is never opened', async () => {
    const s = setup({ actors: { COORD: coordinator('reader', 'READER: read the value') }, settings: { agent: { delegation: { enabled: false } } } });
    const id = await s.start('COORD: find the value');
    const task = await s.task(id);
    expect(task.delegation).toBeUndefined();
    expect(s.model.requests.some((r) => (r.tools ?? []).some((t) => t.name === 'delegate_task'))).toBe(false);
    expect(task.status).toBe('awaiting_user'); // gave up: the tool was not offered
    expect(s.storeFactory).not.toHaveBeenCalled();
    // Anything but a literal true is off; a service that is not wired is off too.
    const t = setup({ actors: { COORD: coordinator('reader', 'READER: read') }, delegation: false });
    await t.start('COORD: find the value');
    expect(t.model.requests.some((r) => (r.tools ?? []).some((x) => x.name === 'delegate_task'))).toBe(false);
    expect(t.storeFactory).not.toHaveBeenCalled();
  });

  it('#144: a read-only coordinator may delegate only to a reader, and its helper is read-only too', async () => {
    const w = setup({ actors: { COORD: coordinator('writer', 'WRITER: click Save'), WRITER: writer } });
    const wid = await w.start('COORD: find the value on this page');
    expect((await w.task(wid)).spec!.readOnly).toBe(true);
    expect(await w.helpers(wid)).toEqual([]);
    expect(w.actions.filter((a) => a.type === 'click')).toEqual([]);
    const r = setup({ actors: { COORD: coordinator('reader', 'READER: read the synthetic value'), READER: reader } });
    const rid = await r.start('COORD: find the value on this page');
    const [helper] = await r.helpers(rid);
    expect(helper).toMatchObject({ forceReadOnly: true, spec: { readOnly: true }, status: 'completed' });
    expect((await r.task(rid)).status).toBe('completed');
  });

  it('delegate → reader completes → result verified and promoted into the coordinator; memory untouched while memory is off', async () => {
    const s = setup({ actors: { COORD: coordinator('reader', 'READER: read the synthetic value'), READER: reader } });
    const id = await s.start('COORD: find the value');
    const root = await s.task(id);
    expect(root.status).toBe('completed');
    expect(root.delegation).toMatchObject({ treeId: id, role: 'coordinator' });
    const [helper] = await s.helpers(id);
    expect(helper).toMatchObject({ status: 'completed', instruction: 'READER: read the synthetic value', tabId: 1, mode: 'autonomous', delegation: { treeId: id, role: 'reader', parentTaskId: id, required: false } });
    expect(helper!.delegation!.label).toMatch(/^s1\.reader\.[0-9a-f]{8}$/);
    // Only the promoted result entered the coordinator's context, as data.
    const key = Object.keys(root.variables).find((k) => k.startsWith('helper_s1_reader_'))!;
    expect(String(root.variables[key])).toContain('Synthetic value 0000');
    // The helper's own outcome is not kept in memory, and the promoted result is not written while memory is off.
    expect(s.memoryWrites).toEqual([]);
    // Durable log: oracle holds; the result was verified by the parent and promoted, with provenance.
    const { sim, violations } = await s.oracle(root);
    expect(violations).toEqual([]);
    expect(sim.agents.get(id)!.status).toBe('completed');
    expect(sim.agents.get(helper!.id)!.status).toBe('completed');
    const result = [...sim.results.values()][0]!;
    expect(result.provenance).toMatchObject({ source: 'agent', childId: helper!.id, roleId: 'reader', recipient: id, task: helper!.delegation!.label, verified: false });
    expect(result.record.status).toBe('verified');
    expect(result.promotedAt).toBeTypeOf('number');
    expect(s.audit.some((e) => e.actionType === 'delegation' && e.outcome === 'success' && (e.action as { event: string }).event === 'delegate:reader')).toBe(true);
    expect(s.audit.some((e) => e.errorCode === 'DELEGATION_INVARIANT')).toBe(false);
  });

  it('writes a promoted result to project memory with provenance only when memory is enabled (as a hypothesis)', async () => {
    const s = setup({ actors: { COORD: coordinator('reader', 'READER: read the synthetic value'), READER: reader }, memoryOn: true });
    const id = await s.start('COORD: find the value');
    const [helper] = await s.helpers(id);
    expect(s.memoryWrites).toHaveLength(1);
    expect(s.memoryWrites[0]).toMatchObject({ projectId: 'site:synthetic.example', kind: 'observation', tags: [DELEGATED_RESULT_TAG], provenance: { source: 'agent', actor: helper!.id, ref: helper!.delegation!.label } });
    expect(s.memoryWrites[0]).not.toHaveProperty('status');
  });

  it('an unverified helper result is not promoted and never enters the coordinator context', async () => {
    // The helper's step_done is rejected once (failed verification), then accepted on its word: UNVERIFIED.
    const s = setup({
      actors: {
        COORD: coordinator('reader', 'READER: read the synthetic value'),
        READER: ({ actions }) => (actions === 0 ? { name: 'extract_text', args: {} } : { name: 'step_done', args: { evidence: 'done' } }),
      },
      execute: (a) => (a.type === 'extractText' ? fail(a, 'TARGET_NOT_FOUND') : ok(a)),
    });
    const id = await s.start('COORD: find the value');
    const root = await s.task(id);
    // The extraction failed, so step_done is rejected once and then accepted only on the helper's word (UNVERIFIED).
    const [helper] = await s.helpers(id);
    expect(helper!.status).toBe('completed');
    expect(helper!.log.some((e) => e.text.startsWith("Step accepted on the model's evidence only"))).toBe(true);
    expect(Object.keys(root.variables).some((k) => k.startsWith('helper_'))).toBe(false);
    expect(root.log.some((e) => e.text.includes('is unverified') || e.text.includes('returned no result'))).toBe(true);
    const { sim, violations } = await s.oracle(root);
    expect(violations).toEqual([]);
    expect([...sim.results.values()].every((r) => r.promotedAt === undefined)).toBe(true);
  });

  it('a coordinator never changes the page itself; a writer helper writes under its tab lease and still needs plan approval', async () => {
    const s = setup({
      actors: {
        COORD: ({ text, tools, actions }) => {
          if (actions === 0) return { name: 'click', args: { ref: 'e1' } };
          return coordinator('writer', 'WRITER: click Save')({ text, tools, goal: '', actions });
        },
        WRITER: writer,
      },
    });
    const t = await s.orch.start({ instruction: 'COORD: save the page', tabId: 1 });
    await s.orch.settled();
    let root = await s.task(t.id);
    expect(root.log.some((e) => e.kind === 'result' && e.text.startsWith('REFUSED (NOT_GRANTED)') && e.text.includes('delegate'))).toBe(true);
    // The writer runs at most supervised (D1): its plan waits for the user's approval.
    const [helper] = await s.helpers(t.id);
    expect(helper).toMatchObject({ status: 'awaiting_plan_approval', mode: 'supervised' });
    expect(s.actions.filter((a) => a.type === 'click')).toEqual([]);
    await expect(s.orch.resume(t.id)).rejects.toThrow('waiting for its helper task');
    await s.orch.approvePlan(helper!.id, true);
    await s.orch.settled();
    root = await s.task(t.id);
    expect(root.status).toBe('completed');
    expect(s.actions.filter((a) => a.type === 'click')).toHaveLength(1);
    const { sim, violations } = await s.oracle(root);
    expect(violations).toEqual([]);
    const act = sim.log.find((e) => e.command.type === 'act' && e.command.agentId === helper!.id && e.command.tool === 'click');
    expect(act).toMatchObject({ outcome: 'applied', command: { resource: 'tab:1', fence: 1 } });
    // The helper ended: its lease was released.
    expect(sim.leases.leases.size).toBe(0);
  });

  it('budget exhaustion: a delegation larger than what is left of the coordinator ledger is refused and nothing starts', async () => {
    const s = setup({ actors: { COORD: ({ text, tools }) => (/refused \(BUDGET_EXCEEDED\)/.test(text) ? { name: 'step_done', args: { evidence: 'Could not delegate.' } } : coordinator('reader', 'READER: read')({ text, tools, goal: '', actions: 0 })) }, settings: { agent: { maxActionsPerTask: 10 } } });
    const id = await s.start('COORD: find the value');
    const root = await s.task(id);
    expect(await s.helpers(id)).toEqual([]);
    expect(root.status).toBe('completed');
    expect(root.log.some((e) => e.text.includes('refused (BUDGET_EXCEEDED)'))).toBe(true);
    const { sim, violations } = await s.oracle(root);
    expect(violations).toEqual([]);
    expect(sim.agents.size).toBe(1);
    expect(s.audit.some((e) => e.outcome === 'blocked' && e.errorCode === 'BUDGET_EXCEEDED')).toBe(true);
  });

  describe('helper failures carry their M8 classification; the coordinator applies D2', () => {
    it('policy denial → denied: coordinator asks the user, and the same work is not delegated again', async () => {
      const s = setup({ actors: { COORD: coordinator('writer', 'WRITER: click Save'), WRITER: writer }, settings: { executionMode: 'supervised' }, execute: (a) => (a.type === 'click' ? fail(a, 'POLICY_BLOCKED') : ok(a)) });
      const t = await s.orch.start({ instruction: 'COORD: save', tabId: 1 });
      await s.orch.settled();
      await s.orch.approvePlan(t.id, true);
      await s.orch.settled();
      const [helper] = await s.helpers(t.id);
      await s.orch.approvePlan(helper!.id, true);
      await s.orch.settled();
      expect((await s.task(helper!.id))).toMatchObject({ status: 'failed', delegation: { failure: { class: 'policy', effect: 'none', code: 'POLICY_BLOCKED' } } });
      let root = await s.task(t.id);
      expect(root.status).toBe('awaiting_user');
      expect(root.pending).toMatchObject({ kind: 'question' });
      expect((root.pending as { question: string }).question).toContain('[policy: POLICY_BLOCKED]');
      // Continue: the coordinator tries the same work again; it is refused (NOT_RETRYABLE) without starting anything.
      s.model.actors.COORD = ({ text }) => (/NOT_RETRYABLE/.test(text) ? { name: 'step_done', args: { evidence: 'Gave up on saving.' } } : { name: 'delegate_task', args: { role: 'writer', instruction: 'WRITER: click Save' } });
      await s.orch.answer(t.id, 'continue without it');
      await s.orch.settled();
      root = await s.task(t.id);
      expect(root.status).toBe('completed');
      expect(await s.helpers(t.id)).toHaveLength(1);
      const { sim, violations } = await s.oracle(root);
      expect(violations).toEqual([]);
      expect(sim.agents.get(helper!.id)!.failures!.at(-1)!.disposition).toBe('denied');
      expect(sim.log.some((e) => e.command.type === 'delegate' && e.refusal === 'NOT_RETRYABLE')).toBe(true);
    });

    it('possible effect → uncertain: tab held at its fence until the user decides; nothing is retried', async () => {
      const s = setup({ actors: { COORD: coordinator('writer', 'WRITER: click Save'), WRITER: writer }, execute: (a) => (a.type === 'click' ? fail(a, 'TIMEOUT') : ok(a)) });
      const t = await s.orch.start({ instruction: 'COORD: save', tabId: 1 });
      await s.orch.settled();
      const [helper] = await s.helpers(t.id);
      await s.orch.approvePlan(helper!.id, true);
      await s.orch.settled();
      expect(s.actions.filter((a) => a.type === 'click')).toHaveLength(1);
      expect(await s.task(helper!.id)).toMatchObject({ status: 'failed', delegation: { failure: { class: 'uncertain_effect', effect: 'possible', retrySafe: false } } });
      let root = await s.task(t.id);
      expect(root.status).toBe('awaiting_user');
      const seq = (root.pending as { uncertainSeq?: number }).uncertainSeq!;
      expect(seq).toBeTypeOf('number');
      const view = (await s.orch.delegationView(t.id)) as { quarantined: string[]; uncertain: { seq: number }[] };
      expect(view.quarantined).toEqual(['tab:1']);
      // Answering anything else does not continue.
      await expect(s.orch.answer(t.id, 'whatever')).rejects.toThrow('continue');
      root = await s.orch.answer(t.id, 'stop');
      expect(root.status).toBe('paused');
      expect(((await s.orch.delegationView(t.id)) as { quarantined: string[] }).quarantined).toEqual([]);
      await s.orch.resume(t.id);
      await s.orch.settled();
      expect((await s.task(t.id)).status).toBe('completed');
      expect(s.actions.filter((a) => a.type === 'click')).toHaveLength(1);
      expect((await s.oracle(await s.task(t.id))).violations).toEqual([]);
    });

    it('transient failure → retry within the helper budget (deterministic, retry-safe)', async () => {
      let failures = 4;
      const s = setup({ actors: { COORD: coordinator('reader', 'READER: read'), READER: reader }, execute: (a) => (a.type === 'extractText' && failures-- > 0 ? fail(a, 'TIMEOUT') : ok(a, 'not_applicable', { text: 'Synthetic value 0000' })) });
      const id = await s.start('COORD: find');
      const root = await s.task(id);
      const [helper] = await s.helpers(id);
      expect(helper!.status).toBe('completed');
      expect(helper!.log.some((e) => e.text.startsWith('Retrying: the failure was transient'))).toBe(true);
      expect(root.status).toBe('completed');
      const { sim, violations } = await s.oracle(root);
      expect(violations).toEqual([]);
      expect(sim.agents.get(helper!.id)!.failures).toEqual([expect.objectContaining({ class: 'transient', disposition: 'retry' })]);
    });

    it('required reader fails (role policy) → the coordinator fails too; a non-required one escalates', async () => {
      const boom = (a: BrowserAction): ActionResult => {
        if (a.type === 'extractText') throw new Error('synthetic unexpected error');
        return ok(a);
      };
      const req = setup({ actors: { COORD: coordinator('reader', 'READER: read', true), READER: reader }, execute: boom });
      const id = await req.start('COORD: find');
      expect(await req.task(id)).toMatchObject({ status: 'failed' });
      expect((await req.task(id)).error).toContain('required');
      expect((await req.helpers(id))[0]).toMatchObject({ status: 'failed', delegation: { failure: { class: 'internal' } } });
      expect((await req.oracle(await req.task(id))).violations).toEqual([]);

      const opt = setup({ actors: { COORD: coordinator('reader', 'READER: read', false), READER: reader }, execute: boom });
      const id2 = await opt.start('COORD: find');
      expect(await opt.task(id2)).toMatchObject({ status: 'awaiting_user' });
      await opt.orch.answer(id2, 'go on');
      await opt.orch.settled();
      expect((await opt.task(id2)).status).toBe('completed');
      expect((await opt.oracle(await opt.task(id2))).violations).toEqual([]);
    });

    it('a stopped helper is cancelled in the tree; stopping the coordinator cancels its helpers', async () => {
      const s = setup({ actors: { COORD: coordinator('writer', 'WRITER: click Save'), WRITER: writer } });
      const t = await s.orch.start({ instruction: 'COORD: save', tabId: 1 });
      await s.orch.settled();
      const [helper] = await s.helpers(t.id);
      expect(helper!.status).toBe('awaiting_plan_approval');
      await s.orch.stop(t.id);
      expect((await s.task(helper!.id)).status).toBe('stopped');
      const { sim, violations } = await s.oracle(await s.task(t.id));
      expect(violations).toEqual([]);
      expect(sim.agents.get(t.id)!.status).toBe('cancelled');
      expect(sim.agents.get(helper!.id)!.status).toBe('cancelled');
    });
  });

  it('lease conflict: a second agent cannot write a tab another agent holds; a coordinator cannot write at all', async () => {
    const s = setup({ actors: {} });
    const root = { id: 'task_root0000', tabId: 1, ownedTabs: [1], mode: 'autonomous' as const };
    expect((await s.service.ensureRoot(root, { actions: 60, modelCalls: 120, activeMs: 3_600_000 })).ok).toBe(true);
    for (const id of ['task_writerA0000', 'task_writerB0000']) {
      const r = await s.service.delegate(root.id, { parentId: root.id, childId: id, role: 'writer', label: `s1.writer.${id.slice(-8)}`, required: false, tabId: 1 });
      expect(r.ok).toBe(true);
    }
    const click: BrowserAction = { type: 'click', target: { ref: 'e1' }, tabId: 1 };
    expect(await s.service.beforeAction(root.id, 'task_writerA0000', click)).toEqual({ ok: true, value: { fence: 1 } });
    const b = await s.service.beforeAction(root.id, 'task_writerB0000', click);
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.refusal.code).toBe('LEASE_CONFLICT');
    const c = await s.service.beforeAction(root.id, root.id, click);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.refusal.code).toBe('NOT_GRANTED');
    // A read needs no lease.
    expect((await s.service.beforeAction(root.id, 'task_writerB0000', { type: 'extractText', tabId: 1 })).ok).toBe(true);
  });

  it('restart mid-delegation: the interrupted delegation is uncertain, nothing is re-delegated, and the user decides on the root task', async () => {
    const repo = new MemoryTaskRepository();
    const name = `delegation-runtime-restart-${++dbCounter}`;
    const inner = new IndexedDbDelegationLogStore(() => openDelegationDatabase(name));
    const flaky = new FlakyStore(inner, (type) => type === 'delegate');
    const a = setup({ actors: { COORD: coordinator('reader', 'READER: read'), READER: reader }, store: flaky, repo });
    const t = await a.orch.start({ instruction: 'COORD: find', tabId: 1 });
    await a.orch.settled();
    expect(flaky.failed).toBe(true);
    expect((await repo.get(t.id))!.status).toBe('paused');
    expect((await repo.list(200)).filter((x) => x.delegation?.parentTaskId)).toEqual([]);

    // "Restart": a new worker (orchestrator and service) over the same task store and log.
    const b = setup({ actors: { COORD: coordinator('reader', 'READER: read'), READER: reader }, store: inner, repo });
    await b.orch.recover();
    let root = (await repo.get(t.id))!;
    expect(root.status).toBe('awaiting_user');
    const seq = (root.pending as { uncertainSeq: number }).uncertainSeq;
    const view = (await b.orch.delegationView(t.id)) as { agents: { id: string; status: string }[]; uncertain: { seq: number; commandType: string }[] };
    expect(view.uncertain).toEqual([expect.objectContaining({ seq, commandType: 'delegate' })]);
    const phantom = view.agents.find((x) => x.id !== t.id)!;
    expect(phantom.status).toBe('awaiting_user');
    // The user stops the uncertain delegation through the background route; its reserved budget returns.
    root = await b.orch.resolveDelegationUncertain(t.id, seq, 'stop');
    expect(root.status).toBe('paused');
    const after = (await b.orch.delegationView(t.id)) as { agents: { id: string; status: string; remaining: { actions: number } }[] };
    expect(after.agents.find((x) => x.id === phantom.id)!.status).toBe('cancelled');
    await b.orch.resume(t.id);
    await b.orch.settled();
    expect((await repo.get(t.id))!.status).toBe('completed');
    const { sim, violations } = await b.oracle((await repo.get(t.id))!);
    expect(violations).toEqual([]);
    // The interrupted delegate was logged once, never retried automatically.
    expect(sim.log.filter((e) => e.command.type === 'delegate' && e.outcome === 'uncertain')).toHaveLength(1);
  });

  it('restart mid-write: the helper and its tab are held until the user decides; then the next write gets a newer fence', async () => {
    const repo = new MemoryTaskRepository();
    const name = `delegation-runtime-write-${++dbCounter}`;
    const inner = new IndexedDbDelegationLogStore(() => openDelegationDatabase(name));
    // The worker "stops" after the writer's click is logged and before its outcome is saved.
    let pendingClick = false;
    const flakyWrite = new FlakyStore(inner, (type) => type === 'act' && pendingClick);
    const writerActor: Actor = ({ actions }) => {
      if (actions === 0) {
        pendingClick = true;
        return { name: 'click', args: { ref: 'e1' } };
      }
      return { name: 'step_done', args: { evidence: 'Clicked Save; verified.' } };
    };
    const a = setup({ actors: { COORD: coordinator('writer', 'WRITER: click Save'), WRITER: writerActor }, store: flakyWrite, repo });
    const t = await a.orch.start({ instruction: 'COORD: save', tabId: 1 });
    await a.orch.settled();
    const [helper] = await a.helpers(t.id);
    await a.orch.approvePlan(helper!.id, true);
    await a.orch.settled();
    expect(flakyWrite.failed).toBe(true);
    // The click was never dispatched: the write is held at the log, before the browser.
    expect(a.actions.filter((x) => x.type === 'click')).toEqual([]);
    expect((await repo.get(helper!.id))!.status).toBe('paused');

    const b = setup({ actors: { COORD: coordinator('writer', 'WRITER: click Save'), WRITER: writer }, store: inner, repo });
    await b.orch.recover();
    const root = (await repo.get(t.id))!;
    expect(root.status).toBe('awaiting_user');
    const seq = (root.pending as { uncertainSeq: number }).uncertainSeq;
    const view = (await b.orch.delegationView(t.id)) as { quarantined: string[]; uncertain: { commandType: string; agents: string[] }[] };
    expect(view.quarantined).toEqual(['tab:1']);
    expect(view.uncertain[0]).toMatchObject({ commandType: 'act', agents: [helper!.id] });
    // The helper cannot continue until the user decides.
    await expect(b.orch.resume(helper!.id)).rejects.toThrow('Needs your decision');
    // Even after the lease would have expired, the tab stays held until the user decides.
    b.advance(61_000);
    const blocked = await b.service.beforeAction(t.id, helper!.id, { type: 'click', target: { ref: 'e1' }, tabId: 1 });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.refusal.code).toBe('UNCERTAIN_PENDING');
    await b.orch.resolveDelegationUncertain(t.id, seq, 'continue');
    await b.orch.resume(helper!.id);
    await b.orch.settled();
    expect((await repo.get(helper!.id))!.status).toBe('completed');
    // The coordinator was waiting for this helper: it continues with the verified result.
    expect((await repo.get(t.id))!.status).toBe('completed');
    const { sim, violations } = await b.oracle((await repo.get(t.id))!);
    expect(violations).toEqual([]);
    const fences = sim.log.filter((e) => e.command.type === 'act' && e.command.tool === 'click').map((e) => [e.outcome, (e.command as { fence?: number }).fence]);
    expect(fences).toEqual([
      ['uncertain', 1],
      ['applied', 2],
    ]);
  });

  describe('gate 6 regressions found by fault injection (tests/integration/delegation-fault-injection.test.ts)', () => {
    type View = { agents: { id: string; status: string }[]; uncertain: { seq: number }[]; quarantined: string[] };

    it("stopping the coordinator is the user's stop decision on an open uncertain command: the ended tree no longer asks for one", async () => {
      const s = setup({ actors: { COORD: coordinator('writer', 'WRITER: click Save'), WRITER: writer }, execute: (a) => (a.type === 'click' ? fail(a, 'TIMEOUT') : ok(a)) });
      const t = await s.orch.start({ instruction: 'COORD: save', tabId: 1 });
      await s.orch.settled();
      const [helper] = await s.helpers(t.id);
      await s.orch.approvePlan(helper!.id, true);
      await s.orch.settled();
      expect(((await s.orch.delegationView(t.id)) as View).uncertain).toHaveLength(1);
      await s.orch.stop(t.id);
      const view = (await s.orch.delegationView(t.id)) as View;
      expect(view.uncertain).toEqual([]);
      expect(view.quarantined).toEqual([]);
      expect(view.agents.find((a) => a.id === t.id)!.status).toBe('cancelled');
      const { sim, violations } = await s.oracle(await s.task(t.id));
      expect(violations).toEqual([]);
      expect(sim.log.some((e) => e.command.type === 'resolveUncertain' && e.outcome === 'applied' && e.command.decision === 'stop')).toBe(true);
      expect(s.actions.filter((a) => a.type === 'click')).toHaveLength(1);
    });

    it('stopping a helper whose write is uncertain resolves it as stop, so the coordinator cannot complete with the decision still open', async () => {
      const repo = new MemoryTaskRepository();
      const name = `delegation-runtime-gate6-${++dbCounter}`;
      const inner = new IndexedDbDelegationLogStore(() => openDelegationDatabase(name));
      let pendingClick = false;
      const flaky = new FlakyStore(inner, (type) => type === 'act' && pendingClick);
      const writerActor: Actor = ({ actions }) => {
        if (actions === 0) {
          pendingClick = true;
          return { name: 'click', args: { ref: 'e1' } };
        }
        return { name: 'step_done', args: { evidence: 'Clicked Save; verified.' } };
      };
      const a = setup({ actors: { COORD: coordinator('writer', 'WRITER: click Save'), WRITER: writerActor }, store: flaky, repo });
      const t = await a.orch.start({ instruction: 'COORD: save', tabId: 1 });
      await a.orch.settled();
      const [helper] = await a.helpers(t.id);
      await a.orch.approvePlan(helper!.id, true);
      await a.orch.settled();
      expect(flaky.failed).toBe(true);

      const b = setup({ actors: { COORD: coordinator('writer', 'WRITER: click Save'), WRITER: writer }, store: inner, repo });
      await b.orch.recover();
      expect(((await b.orch.delegationView(t.id)) as View).uncertain).toHaveLength(1);
      // The user stops the helper instead of answering the uncertain question.
      await b.orch.stop(helper!.id);
      const view = (await b.orch.delegationView(t.id)) as View;
      expect(view.uncertain).toEqual([]);
      expect(view.quarantined).toEqual([]);
      expect(view.agents.find((x) => x.id === helper!.id)!.status).toBe('cancelled');
      // The coordinator asks whether to go on without the helper; going on completes it, with no decision left open.
      expect((await repo.get(t.id))!.status).toBe('awaiting_user');
      await b.orch.answer(t.id, 'go on');
      await b.orch.settled();
      expect((await repo.get(t.id))!.status).toBe('completed');
      const { sim, violations } = await b.oracle((await repo.get(t.id))!);
      expect(violations).toEqual([]);
      expect(sim.agents.get(t.id)!.status).toBe('completed');
      expect(sim.uncertain.size).toBe(0);
      expect(b.audit.some((e) => (e.action as { message?: string }).message?.includes(`The user stopped helper ${helper!.id}`))).toBe(true);
      // The interrupted click was never dispatched, and nothing repeated it.
      expect([...a.actions, ...b.actions].filter((x) => x.type === 'click')).toEqual([]);
    });

    it("a retried action is charged and gated like any other: a helper's transient retries never exceed its delegated budget", async () => {
      const s = setup({ actors: { COORD: coordinator('reader', 'READER: read'), READER: reader }, execute: (a) => (a.type === 'extractText' ? fail(a, 'TIMEOUT', true) : ok(a)) });
      const id = await s.start('COORD: find');
      const [helper] = await s.helpers(id);
      expect(helper!.status).toBe('failed');
      expect(helper!.stats.actions).toBeGreaterThan(3); // retries happened
      expect(helper!.stats.actions).toBeLessThanOrEqual(DELEGATED_CHILD_BUDGET.actions);
      const { sim, violations } = await s.oracle(await s.task(id));
      expect(violations).toEqual([]);
      // Every browser action of the helper, retries included, went through the delegation gate and the ledger.
      const acts = sim.log.filter((e) => e.command.type === 'act' && e.command.agentId === helper!.id && e.outcome === 'applied');
      expect(acts).toHaveLength(helper!.stats.actions);
      expect(s.actions.filter((a) => a.type === 'extractText')).toHaveLength(helper!.stats.actions);
    });

    it('a Stop interrupted before the tree recorded it: the tree is ended (and its decision resolved) when it is next shown', async () => {
      const repo = new MemoryTaskRepository();
      const name = `delegation-runtime-gate6-${++dbCounter}`;
      const inner = new IndexedDbDelegationLogStore(() => openDelegationDatabase(name));
      let armed = false;
      const flaky = new FlakyStore(inner, () => armed);
      const a = setup({ actors: { COORD: coordinator('writer', 'WRITER: click Save'), WRITER: writer }, execute: (x) => (x.type === 'click' ? fail(x, 'TIMEOUT') : ok(x)), store: flaky, repo });
      const t = await a.orch.start({ instruction: 'COORD: save', tabId: 1 });
      await a.orch.settled();
      const [helper] = await a.helpers(t.id);
      await a.orch.approvePlan(helper!.id, true);
      await a.orch.settled();
      // The worker stops while the tree records the user's Stop: the task is saved as stopped, the tree is not.
      armed = true;
      await expect(a.orch.stop(t.id)).rejects.toThrow('could not be saved');
      expect(flaky.failed).toBe(true);
      expect((await repo.get(t.id))!.status).toBe('stopped');

      const b = setup({ actors: {}, store: inner, repo });
      await b.orch.recover(); // finished tasks are not recovered
      const view = (await b.orch.delegationView(t.id)) as View;
      expect(view.uncertain).toEqual([]);
      expect(view.quarantined).toEqual([]);
      expect(view.agents.find((x) => x.id === t.id)!.status).toBe('cancelled');
      expect((await b.oracle((await repo.get(t.id))!)).violations).toEqual([]);
    });
  });
});
