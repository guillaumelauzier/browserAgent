import { expect, FIXTURE, FIXTURE_OTHER, FIXTURE_OTHER_HOST, FIXTURE_PORT, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

/**
 * Scoped tab inventory in the real extension, with real Chrome tab IDs: the owner's live instruction lists the task's
 * own tab on 127.0.0.1:4173 (the fixture server). A second tab on that origin that the task does not own (#285) and a
 * tab on another origin (127.0.0.2:4173, standing in for a private conversation) stay out of every result, with zero
 * model requests and nothing switched, closed or navigated. Synthetic pages: not a live certification.
 */
let apiKey = '';
const chatRequests = async () => ((await (await fetch(`${FIXTURE}/mock-model/requests?key=${encodeURIComponent(apiKey)}`)).json()) as { count: number }).count;
const OTHER = FIXTURE_OTHER;

test.describe('scoped tab inventory (mock model request counter)', () => {
  test.beforeEach(async ({ send }, testInfo) => {
    apiKey = `test-key-tabs-${testInfo.workerIndex}-${testInfo.testId}-${Date.now()}`;
    expect((await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey } })).ok).toBe(true);
    await send({ type: 'updateSettings', patch: { executionMode: 'autonomous' } });
  });

  test("lists the task's own fixture tab with its Chrome IDs; unowned tabs and other origins are never in the result", async ({ send, openFixture, context, panel }) => {
    const a = await openFixture('/index.html');
    const b = await openFixture('/add-remove.html');
    const other = await context.newPage();
    await other.goto(`${OTHER}/chat.html?conversation=canary-private-e2e`);
    const otherId = await panel.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url?.includes('canary-private-e2e'))!.id!);
    const before = await panel.evaluate(async () => (await chrome.tabs.query({})).map((t) => [t.id, t.url] as const));

    const instruction = `List all open browser tabs belonging to ${new URL(FIXTURE).host}, including their tab IDs, titles and URLs. Do not switch, close or navigate any tabs.`;
    const started = await send<TaskRecord>({ type: 'startTask', instruction, tabId: a.tabId });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.data.scope).toMatchObject({ mode: 'page_read', parts: ['tabs'], answer: 'format', tabFilter: { origins: [{ host: '127.0.0.1', port: FIXTURE_PORT }] } });

    let t: TaskRecord | undefined;
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id: started.data.id });
        t = r.ok ? r.data : undefined;
        return t?.status;
      }, { timeout: 15_000 })
      .toBe('completed');
    const summary = t!.summary ?? '';
    const win = await panel.evaluate(async (id) => (await chrome.tabs.get(id)).windowId, a.tabId);
    expect(summary).toContain('Open tabs (1):');
    expect(summary).toMatch(new RegExp(`^- Tab ${a.tabId} \\(window ${win}\\): .*${FIXTURE}/index\\.html`, 'm'));
    expect(summary).toContain(`Filter: on ${new URL(FIXTURE).host}.`);
    expect(summary).toContain('Only tabs this task started on or opened can be listed');
    const results = JSON.stringify({ summary, variables: t!.variables, log: t!.log, report: t!.report, evidence: t!.evidence });
    expect(results).not.toContain(FIXTURE_OTHER_HOST);
    expect(results).not.toContain('canary-private-e2e');
    expect(results).not.toContain(`Tab ${otherId} `);
    expect(results).not.toContain(`Tab ${b.tabId} `);
    expect(results).not.toContain('/add-remove.html');
    expect(results).not.toContain('chrome-extension://');
    expect(t!.tabInventory).toMatchObject({ status: 'listed', listed: 1 });
    expect(t!.report?.objective.status).toBe('met');
    expect(t!.stats.modelCalls).toBe(0);
    expect(await chatRequests()).toBe(0);
    // Nothing switched, closed or navigated.
    expect(await panel.evaluate(async () => (await chrome.tabs.query({})).map((t) => [t.id, t.url] as const))).toEqual(before);
  });

  test('a qualifier that cannot be applied lists no tab and is not met', async ({ send, openFixture }) => {
    const a = await openFixture('/index.html');
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'List all open tabs belonging to the staging server', tabId: a.tabId });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    let t: TaskRecord | undefined;
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id: started.data.id });
        t = r.ok ? r.data : undefined;
        return t?.status;
      }, { timeout: 15_000 })
      .toMatch(/^(?:completed|failed)$/);
    expect(t!.report?.objective.status).toBe('not_met');
    expect(t!.tabInventory).toMatchObject({ status: 'unresolved', listed: 0 });
    expect(JSON.stringify({ summary: t!.summary, variables: t!.variables })).not.toContain(`${FIXTURE}/index.html`);
    expect(await chatRequests()).toBe(0);
  });

  test('an owned tab on another origin does not match the filter', async ({ send, openFixture }) => {
    const a = await openFixture('/index.html');
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'List all open browser tabs belonging to 127.0.0.1:9999', tabId: a.tabId });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    let t: TaskRecord | undefined;
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id: started.data.id });
        t = r.ok ? r.data : undefined;
        return t?.status;
      }, { timeout: 15_000 })
      .toBe('completed');
    expect(t!.tabInventory).toMatchObject({ status: 'listed', listed: 0, excluded: 1 });
    expect(t!.summary).toMatch(/^No matching tabs are available to this task\./);
    expect(t!.summary).not.toContain('/index.html');
    expect(await chatRequests()).toBe(0);
  });
});
