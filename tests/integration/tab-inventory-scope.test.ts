/**
 * Scoped tab inventory, through the real orchestrator: "List all open browser tabs belonging to 127.0.0.1:4173,
 * including their tab IDs, titles and URLs. Do not switch, close or navigate any tabs." (owner live regression: every
 * tab was listed, private conversation URLs included, tab IDs were missing, and the objective was marked met).
 *
 * Nine synthetic tabs in two windows: three on the local app (two ports), two of project Alpha and two of project
 * Beta (#66 associations), and two private-conversation-style tabs. A model that fails the test when called.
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

function setup(o: { mode?: ExecutionMode; startTab?: number; projects?: boolean; model?: (body: string) => void; agentTabs?: number[] } = {}) {
  const actions: BrowserAction[] = [];
  let modelCalls = 0;
  const start = TABS.find((t) => t.id === (o.startTab ?? 101))!;
  const executeAction = async (a: BrowserAction): Promise<ActionResult> => {
    actions.push(a);
    if (a.type === 'inspectPage') {
      // The model path also reads the starting page (synthetic, the local app home).
      const page = { url: start.url, title: start.title, headings: [], text: 'Synthetic local app.' };
      return { success: true, action: a, verification: { status: 'not_applicable', evidence: [] }, durationMs: 1, result: page } as unknown as ActionResult;
    }
    if (a.type !== 'listTabs') throw new AgentError('INVALID_ACTION', `unexpected ${a.type}`);
    const result = TABS.map((t) => ({ ...t, agentControlled: !!o.agentTabs?.includes(t.id) }));
    return { success: true, action: a, verification: { status: 'not_applicable', evidence: [] }, durationMs: 1, result } as unknown as ActionResult;
  };
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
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
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { executionMode: o.mode ?? 'autonomous', privacy: { allowExternalModelText: true } }),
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

describe('scoped tab inventory: the owner live regression', () => {
  for (const mode of ['autonomous', 'supervised'] as const) {
    it(`${mode}: lists only the 127.0.0.1:4173 tabs, with Chrome tab and window IDs, and nothing else`, async () => {
      const s = setup({ mode });
      const t = await s.run(LIVE);
      expect(t.status).toBe('completed');
      expect(t.scope).toMatchObject({ mode: 'page_read', parts: ['tabs'], answer: 'format', tabFilter: { origins: [{ host: '127.0.0.1', port: '4173' }], show: { tabIds: true } } });
      expect(t.spec?.readOnly).toBe(true);
      expect(s.model()).toBe(0);
      expect(t.stats.modelCalls).toBe(0);
      expect(s.actions.map((a) => a.type)).toEqual(['listTabs']);
      expect(t.summary).toBe(
        [
          'Open tabs on 127.0.0.1:4173 (2; 7 other open tabs were not listed):',
          '1. [tab ID 101, window ID 1] Local app — home — http://127.0.0.1:4173/ (active)',
          '2. [tab ID 102, window ID 1] Local app — settings — http://127.0.0.1:4173/settings?tab=general',
          "The numbers 1, 2… are positions in this list; the tab and window IDs are Chrome's own and stay the same while the tab is open.",
        ].join('\n'),
      );
      expect(t.tabInventory).toEqual({ status: 'listed', listed: 2, excluded: 7, description: 'on 127.0.0.1:4173' });
      expect(t.report?.objective).toMatchObject({ status: 'met' });
      expect(t.report?.objective.detail).toBe("Filtered in code from the browser's tab records: 2 tab(s) listed, 7 left out (not shown).");
      // Port 5173 on the same host, other hosts and the private conversations never reach the task's results.
      expectOnly(t, [101, 102]);
    });
  }

  it('the same instruction from a tab in another window still finds the tabs by origin (window is not a filter here)', async () => {
    const t = await setup({ startTab: 209 }).run(LIVE);
    expect(t.status).toBe('completed');
    expect(t.tabInventory).toMatchObject({ listed: 2, excluded: 7 });
    expectOnly(t, [101, 102]);
  });
});

describe('scoped tab inventory: origin, port, window and groups', () => {
  it('hostname without a port matches every port of that host only', async () => {
    const t = await setup().run('List the open tabs on 127.0.0.1 with their tab IDs');
    expect(t.tabInventory).toMatchObject({ status: 'listed', listed: 3 });
    expect(t.summary).toMatch(/tab ID 104/);
    expectOnly(t, [101, 102, 104]);
  });

  it('an exact hostname never matches another host of the same domain', async () => {
    const t = await setup().run('List all tabs on research-a.example.test');
    expect(t.tabInventory).toMatchObject({ status: 'listed', listed: 2 });
    expectOnly(t, [205, 207]);
  });

  it('a port alone', async () => {
    const t = await setup().run('List the tabs on port 5173');
    expect(t.tabInventory).toMatchObject({ status: 'listed', listed: 1 });
    expectOnly(t, [104]);
  });

  it('"in this window" is the window of the tab the task started on', async () => {
    const t = await setup({ startTab: 205 }).run('List the open tabs in this window with their tab IDs and groups');
    expect(t.tabInventory).toMatchObject({ status: 'listed', listed: 5, excluded: 4 });
    expect(t.summary).toContain('1. [tab ID 205, window ID 2, group "Alpha" (group ID 7)] Alpha research 1');
    expect(t.summary).toContain('5. [tab ID 209, window ID 2, no group] Private session canary');
    expectOnly(t, [205, 206, 207, 208, 209]);
  });

  it('a window ID', async () => {
    const t = await setup().run('List the tabs in window 1 with their tab IDs');
    expect(t.tabInventory).toMatchObject({ listed: 4 });
    expectOnly(t, [101, 102, 103, 104]);
  });

  it('an origin with no open tab: an empty list is a correct answer, not every tab', async () => {
    const t = await setup().run('List all tabs belonging to 127.0.0.1:9999');
    expect(t.status).toBe('completed');
    expect(t.summary).toBe('No open tabs on 127.0.0.1:9999. 9 other open tabs were not listed.');
    expect(t.report?.objective.status).toBe('met');
    expectOnly(t, []);
  });
});

describe('scoped tab inventory: multi-project isolation (#66)', () => {
  it('the Alpha project lists only its own associated tabs, never Beta’s or unassociated tabs on the same hosts', async () => {
    const t = await setup().run('List the open tabs of the Alpha project with their tab IDs and groups');
    expect(t.status).toBe('completed');
    expect(t.tabInventory).toMatchObject({ status: 'listed', listed: 2, excluded: 7 });
    expect(t.summary).toContain('[tab ID 205, window ID 2, group "Alpha" (group ID 7)]');
    expect(t.summary).toContain('[tab ID 206, window ID 2, group "Alpha" (group ID 7)]');
    expectOnly(t, [205, 206]);
    expect(t.report?.objective.status).toBe('met');
  });

  it('Beta lists its tabs, including one that needs attention, and nothing of Alpha', async () => {
    const t = await setup().run('List tabs for project Beta');
    expect(t.tabInventory).toMatchObject({ listed: 2 });
    expectOnly(t, [207, 208]);
  });

  it('a project filter combined with an origin narrows to both', async () => {
    const t = await setup().run('List the tabs of the Alpha project on research-b.example.test');
    expect(t.tabInventory).toMatchObject({ listed: 1 });
    expectOnly(t, [206]);
  });

  it('an unknown project lists nothing and is not met', async () => {
    const t = await setup().run('List the tabs of the Gamma project');
    expect(t.tabInventory).toMatchObject({ status: 'unresolved', listed: 0, excluded: 9 });
    expect(t.summary).toBe('No tabs listed. No configured project is named "Gamma", so no tab is listed.');
    expect(t.report?.objective.status).toBe('not_met');
    expect(t.report?.objective.detail).not.toContain('Gamma');
    expectOnly(t, []);
  });

  it('without the project-tab service, a project filter lists nothing (never every tab)', async () => {
    const t = await setup({ projects: false }).run('List the tabs of the Alpha project');
    expect(t.tabInventory?.status).toBe('unresolved');
    expect(t.report?.objective.status).toBe('not_met');
    expectOnly(t, []);
  });
});

describe('scoped tab inventory: constraints are never ignored', () => {
  for (const instruction of ['List all open tabs belonging to the staging server', 'List all tabs from my bank, with their URLs']) {
    it(`${JSON.stringify(instruction)}: an unsupported qualifier lists nothing and is not met`, async () => {
      const s = setup();
      const t = await s.run(instruction);
      expect(s.model()).toBe(0);
      expect(t.tabInventory).toMatchObject({ status: 'unresolved', listed: 0, excluded: 9 });
      expect(t.summary).toMatch(/^No tabs listed\. ".+" could not be applied as a tab filter/);
      expect(t.report?.objective.status).toBe('not_met');
      expectOnly(t, []);
    });
  }

  it('an unscoped request still lists every tab, as the owner asked (unchanged), with no tab filter', async () => {
    const t = await setup().run('List all currently open browser tabs with their titles and URLs. Do not switch, navigate or close any tabs.');
    expect(t.status).toBe('completed');
    expect(t.scope?.tabFilter).toBeUndefined();
    expect(t.tabInventory).toBeUndefined();
    expect(t.summary).toContain('Open tabs (9):');
    expect(t.report?.objective.status).toBe('met');
  });

  it('IDs on request without a filter: every tab, with positions and IDs kept apart', async () => {
    const t = await setup().run('List my open tabs with their tab IDs');
    expect(t.tabInventory).toMatchObject({ status: 'listed', listed: 9, excluded: 0 });
    expect(t.summary).toMatch(/^Open tabs \(9\):\n1\. \[tab ID 101, window ID 1\]/);
    expect(t.summary).toMatch(/9\. \[tab ID 209, window ID 2\]/);
  });
});

describe('scoped tab inventory: filters apply before a model sees anything', () => {
  it('a question about the 127.0.0.1:4173 tabs gives the model only those tabs (and only tabs this task may use)', async () => {
    const bodies: string[] = [];
    // The model only ever sees tabs this task owns (the starting tab, 101); the filter applies on top of that.
    const s = setup({ model: (b) => bodies.push(b), agentTabs: TABS.map((t) => t.id) });
    const t = await s.run('Which tabs on 127.0.0.1:4173 are about settings?');
    expect(t.scope).toMatchObject({ mode: 'page_read', answer: 'model', tabFilter: { origins: [{ host: '127.0.0.1', port: '4173' }] } });
    // The topic is the model's question, not an unapplied filter.
    expect(t.scope?.tabFilter?.unresolved).toBeUndefined();
    expect(t.tabInventory).toMatchObject({ status: 'listed', listed: 1 });
    expect(bodies).toHaveLength(1);
    const prompt = bodies.join('\n');
    expect(prompt).toContain('Local app — home');
    for (const tab of TABS.filter((x) => x.id !== 101)) expect(prompt, `tab ${tab.id} sent to the model`).not.toContain(tab.title);
    for (const url of PRIVATE) expect(prompt).not.toContain(url);
  });
});
