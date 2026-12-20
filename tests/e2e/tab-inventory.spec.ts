import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

/**
 * Scoped tab inventory in the real extension, with real Chrome tab IDs: the owner's live instruction lists only the
 * tabs on 127.0.0.1:4173 (the fixture server), never a tab on another origin (127.0.0.2:4173 stands in for an
 * unrelated private conversation), with zero model requests and nothing switched, closed or navigated. Synthetic
 * pages and a mock model: not a live certification.
 */
let apiKey = '';
const chatRequests = async () => ((await (await fetch(`${FIXTURE}/mock-model/requests?key=${encodeURIComponent(apiKey)}`)).json()) as { count: number }).count;
const OTHER = FIXTURE.replace('127.0.0.1', '127.0.0.2');

test.describe('scoped tab inventory (mock model request counter)', () => {
  test.beforeEach(async ({ send }, testInfo) => {
    apiKey = `test-key-tabs-${testInfo.workerIndex}-${testInfo.testId}-${Date.now()}`;
    expect((await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey } })).ok).toBe(true);
    await send({ type: 'updateSettings', patch: { executionMode: 'autonomous' } });
  });

  test('lists only the 127.0.0.1:4173 tabs with their Chrome tab IDs; another origin is never in the result', async ({ send, openFixture, context, panel }) => {
    const a = await openFixture('/index.html');
    const b = await openFixture('/add-remove.html');
    const other = await context.newPage();
    await other.goto(`${OTHER}/chat.html?conversation=canary-private-e2e`);
    const otherId = await panel.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url?.includes('canary-private-e2e'))!.id!);
    const before = await panel.evaluate(async () => (await chrome.tabs.query({})).map((t) => [t.id, t.url] as const));

    const instruction = 'List all open browser tabs belonging to 127.0.0.1:4173, including their tab IDs, titles and URLs. Do not switch, close or navigate any tabs.';
    const started = await send<TaskRecord>({ type: 'startTask', instruction, tabId: a.tabId });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.data.scope).toMatchObject({ mode: 'page_read', parts: ['tabs'], answer: 'format', tabFilter: { origins: [{ host: '127.0.0.1', port: '4173' }], show: { tabIds: true } } });

    let t: TaskRecord | undefined;
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id: started.data.id });
        t = r.ok ? r.data : undefined;
        return t?.status;
      }, { timeout: 15_000 })
      .toBe('completed');
    const summary = t!.summary ?? '';
    // The real Chrome tab IDs and window IDs of the two fixture tabs, as labelled IDs, not list positions.
    const [winA, winB] = await panel.evaluate(async (ids) => Promise.all(ids.map(async (id) => (await chrome.tabs.get(id)).windowId)), [a.tabId, b.tabId]);
    expect(summary).toContain(`[tab ID ${a.tabId}, window ID ${winA}] Fixture`);
    expect(summary).toContain(`${FIXTURE}/index.html`);
    expect(summary).toContain(`[tab ID ${b.tabId}, window ID ${winB}] Fixture: Add/Remove Elements — ${FIXTURE}/add-remove.html`);
    expect(summary).toMatch(/^Open tabs on 127\.0\.0\.1:4173 \(2; \d+ other open tabs? (?:was|were) not listed\):/);
    expect(summary).toMatch(/positions in this list; the tab and window IDs are Chrome's own/);
    // The other origin and the extension's own page are left out of every result.
    const results = JSON.stringify({ summary, variables: t!.variables, log: t!.log, report: t!.report, evidence: t!.evidence });
    expect(results).not.toContain('127.0.0.2');
    expect(results).not.toContain('canary-private-e2e');
    expect(results).not.toContain(`tab ID ${otherId}`);
    expect(results).not.toContain('chrome-extension://');
    expect(t!.tabInventory).toMatchObject({ status: 'listed', listed: 2 });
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
});
