/**
 * Scoped tab inventory, through the real orchestrator: "List all open browser tabs belonging to 127.0.0.1:4173,
 * including their tab IDs, titles and URLs. Do not switch, close or navigate any tabs." (owner live regression: the
 * origin was ignored, private conversation URLs were listed, and the objective was marked met).
 *
 * Nine synthetic tabs in two windows. Two boundaries apply, in this order: the tabs the task owns (`visibleTabs`,
 * #285), then the owner's filter. `owned` gives a task more tabs than the one it started on, as if it had opened them.
 * Synthetic URLs only (example.test, 127.0.0.1); not a live certification.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import { projectTabsFrom } from '../../src/agent/tabScope';
import type { TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import { AgentError, type ActionResult, type TabInfo } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type ExecutionMode } from '../../src/shared/types/settings';

/** Synthetic stand-ins for private conversation URLs (#44): they must never reach a scoped task's results. */
const PRIVATE = ['https://chat.example.test/c/canary-private-conv-7f3a', 'https://code.example.test/session/canary-private-sess-91bd'];

const TABS: TabInfo[] = [
  { id: 101, windowId: 1, url: 'http://127.0.0.1:4173/', title: 'Local app — home', active: true, status: 'complete', agentControlled: false },
  { id: 102, windowId: 1, url: 'http://127.0.0.1:4173/settings?tab=general', title: 'Local app — settings', active: false, status: 'complete', agentControlled: false },
  { id: 103, windowId: 1, url: PRIVATE[0]!, title: 'Private conversation canary', active: false, status: 'complete', agentControlled: false },
  { id: 104, windowId: 1, url: 'http://127.0.0.1:5173/', title: 'Other local app (port 5173)', active: false, status: 'complete', agentControlled: false },
  { id: 205, windowId: 2, url: 'https://research-a.example.test/c/alpha-1', title: 'Alpha research 1', active: true, status: 'complete', agentControlled: false, groupId: 7 },
  { id: 206, windowId: 2, url: 'https://research-b.example.test/c/alpha-2', title: 'Alpha research 2', active: false, status: 'complete', agentControlled: false, groupId: 7 },
  { id: 207, windowId: 2, url: 'https://research-a.example.test/c/beta-1', title: 'Beta research 1', active: false, status: 'complete', agentControlled: false, groupId: 8 },
  { id: 208, windowId: 2, url: 'https://research-b.example.test/c/beta-2', title: 'Beta research 2', active: false, status: 'complete', agentControlled: false, groupId: 8 },
  { id: 209, windowId: 2, url: PRIVATE[1]!, title: 'Private session canary', active: false, status: 'complete', agentControlled: false },
];

const PROJECTS = [
  { id: 'p-alpha', name: 'Alpha' },
  { id: 'p-beta', name: 'Beta' },
];
const ASSOCIATIONS = [
  { projectId: 'p-alpha', tabId: 205, state: 'open' },
  { projectId: 'p-alpha', tabId: 206, state: 'open' },
  { projectId: 'p-beta', tabId: 207, state: 'open' },
  { projectId: 'p-beta', tabId: 208, state: 'needs_attention' },
];

const LIVE = 'List all open browser tabs belonging to 127.0.0.1:4173, including their tab IDs, titles and URLs. Do not switch, close or navigate any tabs.';

function setup(o: { mode?: ExecutionMode; startTab?: number; projects?: boolean; model?: (body: string) => void; owned?: number[] } = {}) {
  const actions: BrowserAction[] = [];
  let modelCalls = 0;
  const start = TABS.find((t) => t.id === (o.startTab ?? 101))!;
  const repo = new MemoryTaskRepository();
  const executeAction = async (a: BrowserAction): Promise<ActionResult> => {
    actions.push(a);
    if (a.type === 'inspectPage') {
      // The model path also reads the starting page (synthetic, the local app home).
      const page = { url: start.url, title: start.title, headings: [], text: 'Synthetic local app.' };
      return { success: true, action: a, verification: { status: 'not_applicable', evidence: [] }, durationMs: 1, result: page } as unknown as ActionResult;
    }
    if (a.type !== 'listTabs') throw new AgentError('INVALID_ACTION', `unexpected ${a.type}`);
    // Controlled by some task of the agent: that alone never makes a tab listable.
    const result = TABS.map((t) => ({ ...t, agentControlled: true }));
    return { success: true, action: a, verification: { status: 'not_applicable', evidence: [] }, durationMs: 1, result } as unknown as ActionResult;
  };
  const orch = new ExecutionOrchestrator({
    repo,
    executeAction,
    getProvider: async () => {
      if (!o.model) throw new Error('the model must not be called');
      const record = o.model;
      const fetchFn = async (_url: string, init: RequestInit): Promise<Response> => {
        modelCalls++;
        record(String(init.body));
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'One tab matches.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3 } }));
      };
      return new OpenAICompatibleProvider({ baseUrl: 'http://localhost:11434/v1', model: 'synthetic', supportsVision: false, timeoutMs: 5_000 }, undefined, fetchFn, 0, false);
    },
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { executionMode: o.mode ?? (o.owned ? 'supervised' : 'autonomous'), privacy: { allowExternalModelText: true } }),
    getTab: async (id) => TABS.find((t) => t.id === id),
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    nativeRoutes: true,
    ...(o.projects !== false && { projectTabs: async (name: string) => projectTabsFrom(PROJECTS, ASSOCIATIONS, name) }),
    tabGroupTitles: async (ids) => new Map(ids.flatMap((id): [number, string][] => (id === 7 ? [[7, 'Alpha']] : id === 8 ? [[8, 'Beta']] : []))),
  });
  const run = async (instruction: string): Promise<TaskRecord> => {
    const t0 = await orch.start({ instruction, tabId: start.id });
    await orch.idle(t0.id);
    let t = await orch.get(t0.id);
    if (t.status === 'awaiting_plan_approval') {
      if (o.owned) await repo.put({ ...t, ownedTabs: o.owned });
      await orch.approvePlan(t.id, true);
      await orch.idle(t.id);
      t = await orch.get(t.id);
    }
    return t;
  };
  return { run, actions, model: () => modelCalls };
}

/**
 * Every tab not in `keep` is absent from the task's results: the answer, the stored variables, the log, the report,
 * the evidence and any error. (`scope.origin` records the tab the task started on, as for every task.)
 */
function expectOnly(t: TaskRecord, keep: number[]) {
  const json = JSON.stringify({ summary: t.summary, variables: t.variables, log: t.log, report: t.report, tabInventory: t.tabInventory, evidence: t.evidence, error: t.error });
  for (const tab of TABS) {
    if (keep.includes(tab.id)) continue;
    expect(json, `tab ${tab.id} leaked`).not.toContain(tab.url);
    expect(json, `tab ${tab.id} title leaked`).not.toContain(tab.title);
  }
  const kept = TABS.filter((tab) => keep.includes(tab.id)).map((tab) => tab.url);
  for (const url of PRIVATE) if (!kept.includes(url)) expect(json).not.toContain(url);
  if (!PRIVATE.some((u) => kept.includes(u))) expect(json).not.toContain('canary-private');
}

const ALL = TABS.map((t) => t.id);
const NOTE = ['Only tabs this task started on or opened can be listed; other open tabs were not considered.', "Tab, window and group numbers are Chrome's own IDs, not positions in this list."];

describe('scoped tab inventory: the owner live regression', () => {
  for (const mode of ['autonomous', 'supervised'] as const) {
    it(`${mode}: lists the owned 127.0.0.1:4173 tab with its Chrome IDs; an unowned tab on the same origin is not listed`, async () => {
      const s = setup({ mode });
      const t = await s.run(LIVE);
      expect(t.status).toBe('completed');
      expect(t.scope).toMatchObject({ mode: 'page_read', parts: ['tabs'], answer: 'format', tabFilter: { origins: [{ host: '127.0.0.1', port: '4173' }] } });
      expect(t.spec?.readOnly).toBe(true);
      expect(s.model()).toBe(0);
      expect(t.stats.modelCalls).toBe(0);
      expect(s.actions.map((a) => a.type)).toEqual(['listTabs']);
      expect(t.summary).toBe(['Open tabs (1):', '- Tab 101 (window 1): Local app — home — http://127.0.0.1:4173/ (active in window)', `Filter: on 127.0.0.1:4173. ${NOTE[0]}`, NOTE[1]].join('\n'));
      expect(t.tabInventory).toEqual({ status: 'listed', listed: 1, excluded: 0, description: 'on 127.0.0.1:4173' });
      expect(t.report?.objective.status).toBe('met');
      expectOnly(t, [101]);
    });
  }

  it('from a tab on another origin: that tab does not match, so nothing is listed, and the answer says why', async () => {
    const t = await setup({ startTab: 209 }).run(LIVE);
    expect(t.status).toBe('completed');
    expect(t.summary).toBe(`No matching tabs are available to this task.\nFilter: on 127.0.0.1:4173. 1 other tab of this task did not match. ${NOTE[0]}`);
    expectOnly(t, []);
  });

  it('a task that owns every tab still lists only the ones on the origin', async () => {
    const t = await setup({ owned: ALL }).run(LIVE);
    expect(t.tabInventory).toMatchObject({ listed: 2, excluded: 7 });
    expect(t.summary).toContain('- Tab 102 (window 1): Local app — settings');
    expectOnly(t, [101, 102]);
  });
});

describe('scoped tab inventory: filters narrow the owned tabs', () => {
  const cases: [string, number[], number?][] = [
    ['List the open tabs on 127.0.0.1 with their tab IDs', [101, 102, 104]],
    ['List all tabs on research-a.example.test', [205, 207]],
    ['List the tabs on port 5173', [104]],
    ['List the tabs in window 1 with their tab IDs', [101, 102, 103, 104]],
    ['List the open tabs in this window', [205, 206, 207, 208, 209], 205],
    ['List only tabs 101 and 205', [101, 205]],
    ['List all tabs belonging to 127.0.0.1:9999', []],
    ['List the open tabs of the Alpha project', [205, 206]],
    ['List tabs for project Beta', [207, 208]],
    ['List the tabs of the Alpha project on research-b.example.test', [206]],
  ];
  for (const [instruction, ids, startTab] of cases) {
    it(`${instruction} → ${ids.join(', ') || 'none'}`, async () => {
      const t = await setup({ owned: ALL, ...(startTab && { startTab }) }).run(instruction);
      expect(t.status).toBe('completed');
      // No `excluded` check: tabs outside a named window or ID list are already dropped by visibleTabs (#285).
      expect(t.tabInventory).toMatchObject({ status: 'listed', listed: ids.length });
      expect([...(t.summary ?? '').matchAll(/^- Tab (\d+) /gm)].map((m) => Number(m[1]))).toEqual(ids);
      expect(t.report?.objective.status).toBe('met');
      expectOnly(t, ids);
    });
  }

  it('group membership on request', async () => {
    const t = await setup({ owned: ALL }).run('List the open tabs with their groups');
    expect(t.summary).toContain('- Tab 205 (window 2, group 7 "Alpha"): Alpha research 1');
    expect(t.summary).toContain('- Tab 101 (window 1, no group): Local app — home');
  });
});

describe('scoped tab inventory: isolation and constraints that cannot be applied', () => {
  it('naming a project gives no access to its tabs: a task that owns none of them lists none', async () => {
    const t = await setup().run('List the open tabs of the Alpha project');
    expect(t.tabInventory).toMatchObject({ status: 'listed', listed: 0 });
    expectOnly(t, []);
  });

  for (const [instruction, projects] of [
    ['List the tabs of the Gamma project', true],
    ['List the tabs of the Alpha project', false],
    ['List all open tabs belonging to the staging server', true],
    ['List all tabs from my bank, with their URLs', true],
  ] as const) {
    it(`${instruction} (project tabs ${projects ? 'available' : 'unavailable'}): nothing listed, not met`, async () => {
      const s = setup({ owned: ALL, projects });
      const t = await s.run(instruction);
      expect(s.model()).toBe(0);
      expect(t.tabInventory).toMatchObject({ status: 'unresolved', listed: 0 });
      expect(t.summary).toMatch(/^No tabs listed\. /);
      expect(t.report?.objective.status).toBe('not_met');
      expect(t.report?.objective.detail).not.toMatch(/Gamma|Alpha|staging|bank/);
      expectOnly(t, []);
    });
  }

  it('a plain list has no filter: the owned tabs, as before', async () => {
    const t = await setup().run('List my open tabs.');
    expect(t.scope?.tabFilter).toBeUndefined();
    expect(t.tabInventory).toBeUndefined();
    expect(t.summary).toContain('Open tabs (1):');
    expectOnly(t, [101]);
  });
});

describe('scoped tab inventory: filters apply before a model sees anything', () => {
  it('a question about the 127.0.0.1:4173 tabs gives the model only those, though the task owns every tab', async () => {
    const bodies: string[] = [];
    const t = await setup({ model: (b) => bodies.push(b), owned: ALL }).run('Which tabs on 127.0.0.1:4173 are about settings?');
    expect(t.scope).toMatchObject({ mode: 'page_read', answer: 'model' });
    expect(t.scope?.tabFilter?.unresolved).toBeUndefined();
    expect(t.tabInventory).toMatchObject({ status: 'listed', listed: 2, excluded: 7 });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('Local app — settings');
    for (const tab of TABS.filter((x) => x.id !== 101 && x.id !== 102)) {
      expect(bodies[0], `tab ${tab.id} sent to the model`).not.toContain(tab.title);
      expect(bodies[0], `tab ${tab.id} sent to the model`).not.toContain(tab.url);
    }
  });
});
