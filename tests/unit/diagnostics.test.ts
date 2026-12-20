/**
 * Browser self-test and diagnostics export (#144). Synthetic tabs, pages and
 * tasks only; private canaries (instruction text, a chat-like conversation
 * URL, page text, an element name) must never reach the export.
 */
import { describe, expect, it } from 'vitest';
import { actionTypeOf, buildDiagnostics, Diagnostics, runSelfTest, userAgentMajor, type SelfTestDeps } from '../../src/background/diagnostics';
import { routeRequest, type RouterDeps } from '../../src/background/router';
import type { TaskRecord } from '../../src/agent/types';
import type { ProviderStatusView } from '../../src/agent/providers/ProviderHealth';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';
import { AgentError } from '../../src/shared/types/results';
import { findPrivateLeaks, originOnly, withoutRefsAndPaths } from '../../src/shared/privacy/redaction';
import type { LogRecord } from '../../src/shared/logging/logger';
import { CANARIES } from '../privacyCanaries';

const BUILD = { version: '0.1.0', commit: 'abc123def456', dirty: false, buildDate: '2026-12-19T00:00:00Z', dateSource: 'commit' as const };
const PAGE_URL = 'https://chat.example.test/c/abc123';
const PAGE_TITLE = 'Quarterly plan for Project Nightingale';
const INSTRUCTION = 'Tell me the title of this page, nothing else (canary-instruction-7731)';
const PAGE_TEXT = 'canary-page-text-5521';
const ELEMENT_NAME = 'canary-element-Open sidebar';

function ok(action: BrowserAction, result: unknown): ActionResult {
  return { success: true, action, result, verification: { status: 'not_applicable', evidence: [] }, timestamp: 0, durationMs: 1 };
}

function deps(over: Partial<SelfTestDeps> = {}) {
  const actions: BrowserAction[] = [];
  let t = 1_000;
  const d: SelfTestDeps = {
    build: BUILD,
    now: () => (t += 5),
    getTab: async (id) => (id === 7 ? { id: 7, url: PAGE_URL, title: PAGE_TITLE, status: 'complete' } : undefined),
    hostAccess: async () => true,
    content: { ensureInjected: async () => undefined, probe: async () => ({ state: 'ok', build: BUILD.commit }) },
    executeAction: async (a) => {
      actions.push(a);
      if (a.type === 'inspectPage') return ok(a, { url: PAGE_URL, title: PAGE_TITLE, headings: [{ level: 1, text: PAGE_TEXT }], links: [{ text: ELEMENT_NAME, href: `${PAGE_URL}/x`, sameOrigin: true }], linksOmitted: 3 });
      if (a.type === 'listTabs') return ok(a, [{ id: 7, url: PAGE_URL, title: PAGE_TITLE, active: true }]);
      if (a.type === 'snapshot') return ok(a, { url: PAGE_URL, title: PAGE_TITLE, elements: [{ ref: 'e1001', name: ELEMENT_NAME }], truncated: 0 });
      throw new Error(`unexpected action ${a.type}`);
    },
    providerStatus: async () => ({ configured: true, kind: 'ollama', status: 'ready' }),
    ...over,
  };
  return { d, actions };
}

const PRIVATE = [PAGE_TITLE, PAGE_TEXT, ELEMENT_NAME, '/c/abc123', 'abc123/'];

describe('browser self-test', () => {
  it('runs without any model provider, and names a title the browser and the page disagree on (lengths only)', async () => {
    const { d } = deps({
      getTab: async (id) => ({ id, url: PAGE_URL, title: `${PAGE_TITLE} (old)`, status: 'complete' }),
      providerStatus: async () => {
        throw new Error('no provider');
      },
    });
    const r = await runSelfTest(d, { tabId: 7 });
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(byId.routing).toMatchObject({ ok: true });
    expect(byId.title).toMatchObject({ ok: false, code: 'TITLE_MISMATCH' });
    expect(byId.title!.detail).not.toContain(PAGE_TITLE);
    // Only the provider check depends on a model provider; every browser check ran and passed.
    expect(r.checks.filter((c) => !c.ok).map((c) => c.id).sort()).toEqual(['provider', 'title']);
  });

  it('runs the checks in order, reads only, and always names the given tab', async () => {
    const { d, actions } = deps();
    const r = await runSelfTest(d, { tabId: 7 });
    expect(r.checks.map((c) => c.id)).toEqual(['build', 'routing', 'active_tab', 'restricted', 'host_permission', 'content_script', 'tab_info', 'title', 'inspect', 'visible_text', 'tab_list', 'snapshot', 'provider']);
    expect(r.checks.every((c) => c.ok)).toBe(true);
    expect(r.build.commit).toBe(BUILD.commit);
    // Read-only actions only, each with the explicit tab id (never the working tab).
    expect(actions.map((a) => a.type)).toEqual(['inspectPage', 'inspectPage', 'inspectPage', 'listTabs', 'snapshot']);
    expect(actions.filter((a) => a.type !== 'listTabs').every((a) => a.tabId === 7)).toBe(true);
    // Visible text is read as a page-read task reads it (#144), with no model.
    expect(actions[0]).toMatchObject({ include: [] });
    expect(actions[2]).toMatchObject({ include: ['text'], maxTextLength: 50_000 });
    expect(actions[1]).toMatchObject({ include: ['meta', 'headings', 'links'], maxLinks: 20, maxTextLength: 0 });
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(byId.active_tab!.detail).toBe('Tab 7 on https://chat.example.test');
    expect(byId.inspect!.detail).toBe('1 heading(s), 1 link(s) (+3 omitted); title present.');
    expect(byId.snapshot!.detail).toBe('1 interactive element(s).');
    expect(byId.tab_info!.detail).toBe(`Title ${PAGE_TITLE.length} characters; address readable; complete.`);
    expect(byId.provider!.detail).toBe('ollama: ready');
    // #144: the owner's live-test reads are planned without the model, and the browser's title is the page's title.
    expect(byId.routing!.detail).toBe('7/7 live-test reads (01–07) run directly: 0 model calls, read-only actions only.');
    expect(byId.title!.detail).toBe(`Both report the same ${PAGE_TITLE.length}-character title.`);
    for (const c of r.checks) expect(c.ms).toBeGreaterThanOrEqual(0);
    const text = JSON.stringify(r);
    for (const p of PRIVATE) expect(text).not.toContain(p);
  });

  it('without a tab: the tab checks are skipped, the provider is still checked', async () => {
    const { d, actions } = deps();
    const r = await runSelfTest(d, {});
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(byId.active_tab).toMatchObject({ ok: false, code: 'TAB_NOT_FOUND' });
    for (const id of ['restricted', 'host_permission', 'content_script', 'tab_info', 'title', 'inspect', 'visible_text', 'snapshot']) expect(byId[id]).toMatchObject({ ok: false, skipped: true, code: 'SKIPPED' });
    expect(byId.provider!.ok).toBe(true);
    expect(actions.filter((a) => a.type !== 'listTabs')).toEqual([]); // the tab list needs no page
  });

  it('a restricted page skips injection and page reads', async () => {
    const injected: number[] = [];
    const { d, actions } = deps({ getTab: async (id) => ({ id, url: 'chrome://settings/', title: 'Settings' }), content: { ensureInjected: async (id) => void injected.push(id), probe: async () => ({ state: 'absent' }) } });
    const r = await runSelfTest(d, { tabId: 3 });
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(byId.restricted).toMatchObject({ ok: false, code: 'RESTRICTED_PAGE' });
    expect(byId.content_script).toMatchObject({ skipped: true });
    expect(byId.inspect).toMatchObject({ skipped: true });
    expect(byId.tab_info!.ok).toBe(true);
    expect(injected).toEqual([]);
    expect(actions.filter((a) => a.type !== 'listTabs')).toEqual([]); // the tab list needs no page
  });

  it('missing host access is reported but does not stop the test (activeTab may allow it)', async () => {
    const { d } = deps({ hostAccess: async () => false });
    const r = await runSelfTest(d, { tabId: 7 });
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(byId.host_permission).toMatchObject({ ok: false, code: 'NO_HOST_PERMISSION' });
    expect(byId.inspect!.ok).toBe(true);
  });

  it('an injection failure is classified and blocks the page reads; a content script of another build is named', async () => {
    const failing = deps({
      content: {
        ensureInjected: async () => {
          throw new AgentError('PERMISSION_REQUIRED', `Access to chat.example.test has not been granted (${PAGE_URL}).`);
        },
        probe: async () => ({ state: 'absent' }),
      },
    });
    const r = await runSelfTest(failing.d, { tabId: 7 });
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(byId.content_script).toMatchObject({ ok: false, code: 'PERMISSION_REQUIRED' });
    expect(byId.content_script!.detail).not.toContain('/c/abc123');
    expect(byId.inspect).toMatchObject({ skipped: true });
    expect(failing.actions.filter((a) => a.type !== 'listTabs')).toEqual([]);

    const stale = deps({ content: { ensureInjected: async () => undefined, probe: async () => ({ state: 'ok', build: '000000000000' }) } });
    const s = await runSelfTest(stale.d, { tabId: 7 });
    expect(s.checks.find((c) => c.id === 'content_script')).toMatchObject({ ok: false, code: 'BUILD_MISMATCH' });
    expect(s.checks.find((c) => c.id === 'inspect')!.ok).toBe(true);
  });

  it('a failed page read keeps its error code; element references and URL paths are stripped from details', async () => {
    const { d } = deps({
      executeAction: async (a) => ({ success: false, action: a, verification: { status: 'not_applicable', evidence: [] }, error: { code: 'TIMEOUT', message: `inspect of ${PAGE_URL} timed out near e1042 and f2:e7`, retryable: true }, timestamp: 0, durationMs: 1 }),
    });
    const r = await runSelfTest(d, { tabId: 7 });
    const inspect = r.checks.find((c) => c.id === 'inspect')!;
    expect(inspect).toMatchObject({ ok: false, code: 'TIMEOUT', detail: 'inspect of https://chat.example.test timed out near an element and an element' });
  });
});

function task(over: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task_1',
    instruction: INSTRUCTION,
    spec: { goal: INSTRUCTION, inputs: { url: PAGE_URL }, constraints: [], successCriteria: [] },
    plan: { steps: [{ id: 's1', kind: 'subgoal', description: `Read ${PAGE_TITLE}` }, { id: 's2', kind: 'subgoal', description: 'Report' }], revision: 1 },
    status: 'completed',
    mode: 'supervised',
    tabId: 7,
    variables: { title: PAGE_TITLE },
    completed: ['s1'],
    currentUrl: PAGE_URL,
    currentStepDescription: `Reading ${PAGE_TEXT}`,
    pending: { kind: 'question', question: `Which of ${ELEMENT_NAME} should I open?` } as TaskRecord['pending'],
    log: [
      { at: 1, kind: 'info', text: `Task: ${INSTRUCTION}` },
      { at: 2, kind: 'action', text: `Click link "${ELEMENT_NAME}" (e1042)`, stepKey: 's1' },
      { at: 3, kind: 'result', text: `REFUSED (POLICY_BLOCKED): ${PAGE_URL}`, stepKey: 's1', outcome: { success: false, verification: 'not_applicable', errorCode: 'POLICY_BLOCKED' } },
      { at: 4, kind: 'action', text: 'Inspect page (meta, headings; read-only)', stepKey: 's1' },
      { at: 5, kind: 'result', text: `OK: ${PAGE_TITLE}`, stepKey: 's1', outcome: { success: true, verification: 'verified' } },
      { at: 6, kind: 'summary', text: `The title is ${PAGE_TITLE}` },
    ],
    stats: { actions: 2, verified: 1, unverified: 0, failed: 1, modelCalls: 3 },
    createdAt: 1,
    updatedAt: 6,
    summary: `The title is ${PAGE_TITLE}`,
    build: BUILD.commit,
    scope: { mode: 'page_read', reason: `The instruction "${INSTRUCTION}" asks only for page parts.`, parts: ['title'], answer: 'format', tabId: 7, origin: { url: PAGE_URL, title: PAGE_TITLE } },
    evidence: [{ at: 4, kind: 'tab_info', parts: ['title'], tabId: 7, sameDocument: true }],
    safety: [{ at: 3, kind: 'blocked_out_of_scope', detail: 'A click was blocked: the task is read-only (near e1042).' }],
    report: {
      objective: { status: 'met', detail: 'Title read from the tab record.' },
      actions: { executed: 1, verified: 1, failed: 0, refused: 1 },
      authorization: { status: 'within_scope', scope: 'page_read', detail: 'One out-of-scope action was blocked before dispatch.' },
      identity: 'same_document',
      modelCalls: 0,
      durationMs: 1200,
    },
    metrics: { model: { calls: 3, retries: 0, totalMs: 900, maxMs: 500, promptTokens: 1000, completionTokens: 50, failures: 0 }, tools: { count: 2, totalMs: 40, maxMs: 30, failures: 1 }, idleDecisions: 0, recent: [{ at: 1, purpose: `choosing decision 1 for step s1 ${PAGE_TEXT}`, ms: 300, promptTokens: 400 }] },
    stage: { kind: 'browser', label: `Inspecting ${PAGE_TITLE}`, since: 1 },
    ...over,
  };
}

const PROVIDER: ProviderStatusView = { configured: true, kind: 'ollama', baseUrl: `http://localhost:11434/v1?key=${CANARIES['openai-key']}`, model: 'qwen3:8b', localOnly: true, status: 'ready', problems: [`see ${PAGE_URL}`], runtimeContext: 8192, contextLength: 40960 };
const LOGS: LogRecord[] = [
  { ts: 1, level: 'warn', scope: 'content-bridge', msg: `injection failed on ${PAGE_URL}`, data: { url: PAGE_URL, title: PAGE_TITLE } },
  { ts: 2, level: 'info', scope: 'background', msg: `opened ${CANARIES['chatgpt-conversation']}` },
];

describe('diagnostics export', () => {
  const exportDeps = (tasks: TaskRecord[]) => ({
    build: BUILD,
    now: () => Date.UTC(2026, 11, 19, 15),
    getSettings: async () => ({ ...DEFAULT_SETTINGS, agent: { ...DEFAULT_SETTINGS.agent, delegation: { enabled: true } } }),
    providerStatus: async () => PROVIDER,
    listTasks: async (n: number) => tasks.slice(0, n),
    recentLogs: () => LOGS,
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.7499.40 Safari/537.36',
  });

  it('is allow-listed: build, switches, provider kind/status/origin, task counts and codes, and no private content', async () => {
    const f = await buildDiagnostics(exportDeps([task(), task({ id: 'task_2', status: 'safety_violation', build: 'fffffffffff0', scope: undefined, report: undefined })]));
    expect(f.name).toBe('bia-diagnostics-2026-12-19.json');
    const data = JSON.parse(f.json) as Record<string, any>;
    expect(data).toMatchObject({ format: 'bia-diagnostics', version: 1, build: BUILD, userAgentMajor: 'Chrome/143', settings: { executionMode: 'supervised', delegationEnabled: true, localOnly: true } });
    expect(data.provider).toEqual({ kind: 'ollama', status: 'ready', model: 'qwen3:8b', origin: 'http://localhost:11434', localOnly: true, runtimeContext: 8192, contextLength: 40960 });
    const t = data.tasks[0];
    expect(t).toMatchObject({ id: 'task_1', status: 'completed', mode: 'supervised', build: BUILD.commit, stage: 'browser', stats: { actions: 2, failed: 1 } });
    expect(t.scope).toEqual({ mode: 'page_read', reason: 'The instruction "…" asks only for page parts.', parts: ['title'], needsModel: false, tabIdPresent: true, originHost: 'https://chat.example.test' });
    expect(t.plan).toEqual({ steps: 2, revision: 1, completed: 1 });
    expect(t.evidence).toEqual([{ at: 4, kind: 'tab_info', parts: ['title'], sameDocument: true }]);
    expect(t.safety).toEqual([{ at: 3, kind: 'blocked_out_of_scope', detail: 'A click was blocked: the task is read-only (near an element).' }]);
    expect(t.report).toMatchObject({ objective: { status: 'met' }, actions: { refused: 1 }, authorization: { status: 'within_scope', scope: 'page_read' }, identity: 'same_document' });
    expect(t.metrics.recent).toEqual([{ at: 1, ms: 300, promptTokens: 400 }]);
    expect(t.log).toEqual([
      { at: 1, kind: 'info' },
      { at: 2, kind: 'action', stepKey: 's1', actionType: 'Click' },
      { at: 3, kind: 'result', stepKey: 's1', success: false, verification: 'not_applicable', errorCode: 'POLICY_BLOCKED' },
      { at: 4, kind: 'action', stepKey: 's1', actionType: 'Inspect page' },
      { at: 5, kind: 'result', stepKey: 's1', success: true, verification: 'verified' },
      { at: 6, kind: 'summary' },
    ]);
    expect(data.tasks[1]).toMatchObject({ status: 'safety_violation', build: 'fffffffffff0' });
    expect(data.recentLogs).toEqual([
      { level: 'warn', scope: 'content-bridge', msg: 'injection failed on https://chat.example.test' },
      { level: 'info', scope: 'background', msg: 'opened [private:chatgpt-conversation]' },
    ]);
    // No instruction, goal, summary, log text, variables, current URL, question, element names or page content.
    expect(findPrivateLeaks(f.json, [INSTRUCTION, 'canary-instruction-7731', PAGE_TITLE, PAGE_TEXT, ELEMENT_NAME, '/c/abc123', 'e1042', CANARIES['openai-key']!])).toEqual([]);
    const keys = new Set<string>();
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) keys.add(k), walk(x);
    };
    walk(data);
    for (const key of ['instruction', 'goal', 'summary', 'variables', 'currentUrl', 'pending', 'currentStepDescription', 'text', 'question', 'title', 'url', 'purpose', 'label', 'data']) expect(keys.has(key)).toBe(false);
  });

  it('includes the last self-test kept in memory, and caps tasks at ten', async () => {
    const { d } = deps();
    const tasks = Array.from({ length: 14 }, (_, i) => task({ id: `task_${i}` }));
    const diag = new Diagnostics({ ...d, ...exportDeps(tasks), providerStatus: async () => PROVIDER });
    const st = await diag.selfTest({ tabId: 7 });
    expect(st.checks).toHaveLength(13);
    const data = JSON.parse((await diag.export()).json) as Record<string, any>;
    expect(data.tasks).toHaveLength(10);
    expect(data.lastSelfTest.checks.map((c: { id: string }) => c.id)).toContain('inspect');
    expect(data.lastSelfTest.build).toBe(BUILD.commit);
    expect(findPrivateLeaks(JSON.stringify(data), [PAGE_TITLE, PAGE_TEXT, ELEMENT_NAME, '/c/abc123'])).toEqual([]);
  });

  it('#238: a DOM query exports counts and timings only, never element names, option text or input values', async () => {
    const domQuery: TaskRecord['domQuery'] = {
      kind: 'options',
      description: `the options of the "${ELEMENT_NAME}" dropdown`,
      outcome: 'answered',
      total: 2,
      hidden: 0,
      matches: [{ ordinal: 1, role: 'combobox', name: ELEMENT_NAME, visible: true, enabled: true, selected: PAGE_TEXT, value: 'canary-input-value-3307' }, { ordinal: 2, role: 'textbox', name: 'Password', visible: true, enabled: true, sensitive: true, value: '[redacted]', valueLength: 9 }],
      options: [{ ordinal: 1, text: PAGE_TEXT, value: 'canary-option-value-6620', selected: true, disabled: false, group: PAGE_TITLE }],
      complete: true,
      readMs: 4,
      evalMs: 0.2,
      modelCalls: 0,
    };
    const f = await buildDiagnostics(exportDeps([task({ domQuery })]));
    const data = JSON.parse(f.json) as Record<string, any>;
    expect(data.tasks[0].domQuery).toEqual({ kind: 'options', outcome: 'answered', total: 2, hidden: 0, matches: 2, options: 1, complete: true, readMs: 4, evalMs: 0.2, modelCalls: 0 });
    for (const canary of [...PRIVATE, 'canary-input-value-3307', 'canary-option-value-6620']) expect(f.json).not.toContain(canary);
  });

  it('survives unavailable settings, provider and tasks', async () => {
    const f = await buildDiagnostics({ build: BUILD, getSettings: () => Promise.reject(new Error('x')), providerStatus: () => Promise.reject(new Error('y')), listTasks: () => Promise.reject(new Error('z')), recentLogs: () => [] });
    expect(JSON.parse(f.json)).toMatchObject({ settings: null, provider: null, tasks: [], recentLogs: [] });
  });
});

describe('helpers', () => {
  it('actionTypeOf keeps only a known summary prefix', () => {
    expect(actionTypeOf(`Click link "${ELEMENT_NAME}"`)).toBe('Click');
    expect(actionTypeOf('Click at (10, 20): the menu')).toBe('Click at');
    expect(actionTypeOf('Inspect page (meta; read-only)')).toBe('Inspect page');
    expect(actionTypeOf(`Navigate to ${PAGE_URL}`)).toBe('Navigate to');
    expect(actionTypeOf(`${PAGE_TITLE} please`)).toBe('other');
  });

  it('originOnly and withoutRefsAndPaths', () => {
    expect(originOnly(PAGE_URL)).toBe('https://chat.example.test');
    expect(originOnly('https://user:pw@a.example.test:8443/p?q#h')).toBe('https://a.example.test:8443');
    expect(originOnly('not a url')).toBe('[invalid-url]');
    expect(originOnly(undefined)).toBe('[invalid-url]');
    expect(withoutRefsAndPaths(`Click e12 then f3:e40 on ${PAGE_URL}.`)).toBe('Click an element then an element on https://chat.example.test.');
    expect(withoutRefsAndPaths(`open ${CANARIES['chatgpt-conversation']}`)).toBe('open [private:chatgpt-conversation]');
    // Words that merely contain e+digits are kept.
    expect(withoutRefsAndPaths('use e2e mode, code E12')).toBe('use e2e mode, code E12');
  });

  it('userAgentMajor', () => {
    expect(userAgentMajor('Mozilla/5.0 Chrome/131.0.1 Safari/537.36')).toBe('Chrome/131');
    expect(userAgentMajor(undefined)).toBeUndefined();
  });
});

describe('router', () => {
  const routerDeps = (over: Partial<RouterDeps> = {}) => ({ ...over }) as unknown as RouterDeps;

  it('getBuildInfo returns the worker build; browserSelfTest and exportDiagnostics use the diagnostics service', async () => {
    const calls: unknown[] = [];
    const diagnostics = {
      selfTest: async (o: { tabId?: number }) => (calls.push(o), { build: BUILD, at: 1, checks: [] }),
      export: async () => ({ name: 'bia-diagnostics-2026-12-19.json', json: '{}' }),
    };
    const d = routerDeps({ diagnostics, build: BUILD });
    expect(await routeRequest({ type: 'getBuildInfo' }, d)).toEqual({ ok: true, data: BUILD });
    expect(await routeRequest({ type: 'browserSelfTest', tabId: 7 }, d)).toMatchObject({ ok: true, data: { build: BUILD } });
    expect(await routeRequest({ type: 'browserSelfTest' }, d)).toMatchObject({ ok: true });
    expect(calls).toEqual([{ tabId: 7 }, {}]);
    expect(await routeRequest({ type: 'exportDiagnostics' }, d)).toEqual({ ok: true, data: { name: 'bia-diagnostics-2026-12-19.json', json: '{}' } });
    expect(await routeRequest({ type: 'browserSelfTest', tabId: -1 }, d)).toMatchObject({ ok: false, error: { code: 'INVALID_ACTION' } });
  });

  it('without the service: refused; getBuildInfo falls back to the bundle (unknown in tests)', async () => {
    expect(await routeRequest({ type: 'exportDiagnostics' }, routerDeps())).toMatchObject({ ok: false, error: { code: 'INVALID_STATE' } });
    expect(await routeRequest({ type: 'browserSelfTest', tabId: 1 }, routerDeps())).toMatchObject({ ok: false, error: { code: 'INVALID_STATE' } });
    expect(await routeRequest({ type: 'getBuildInfo' }, routerDeps())).toMatchObject({ ok: true, data: { commit: 'unknown', version: 'unknown' } });
  });
});
