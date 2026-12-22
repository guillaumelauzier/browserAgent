import { createServer, type Server } from 'node:http';
import { allSitesBuild, expect, FIXTURE, FIXTURE_PORT, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import type { SelfTestResult } from '../../src/shared/types/diagnostics';

/**
 * #144 owner workflow in the real unpacked extension: a synthetic chat-like
 * page with a long, re-rendering sidebar of other conversations and a hidden
 * profile menu. The owner's live tests 01–03 and the other simple reads are
 * started from the side panel in supervised mode and approved. The model
 * server here counts requests and never answers: every read must complete
 * with zero requests to it, without leaving the page. Not a live Ollama.
 */
const MODEL_PORT = 4191;

test.describe('#144 deterministic page reads (owner workflow, synthetic page)', () => {
  test.use({ extPath: allSitesBuild() });
  let server: Server | undefined;
  let modelRequests = 0;

  test.beforeAll(async () => {
    server = await new Promise<Server | undefined>((resolve) => {
      const s = createServer((req) => {
        if (req.method === 'POST') modelRequests++; // never answered: a model that is far too slow
      });
      s.once('error', () => resolve(undefined));
      s.listen(MODEL_PORT, '127.0.0.1', () => resolve(s));
    });
  });
  test.afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  });
  test.beforeEach(async ({ send }) => {
    test.skip(!server, `port ${MODEL_PORT} is in use`);
    modelRequests = 0;
    expect((await send({ type: 'updateProvider', patch: { baseUrl: `http://127.0.0.1:${MODEL_PORT}/v1`, model: 'qwen3:8b' } })).ok).toBe(true);
  });

  const CASES: [string, RegExp][] = [
    ['Read the current webpage title only. Do not click or navigate.', /^Title: Synthetic Chat — Weekly plan$/],
    ['Extract the visible text from the current webpage. Do not interact with any elements.', /Monday: review the synthetic report\./],
    ['Extract all links from the current webpage. Do not interact with any elements.', /results\.html/],
    ['What is the URL of the current tab?', new RegExp(`^Address: http://127\\.0\\.0\\.1:${FIXTURE_PORT}/chat\\.html$`)],
    ['List the headings on this page. Do not click anything.', /Weekly plan/],
    ['Read the page metadata. Do not navigate.', /synthetic chat application page/],
    ['List my open tabs. Do not switch tabs.', /Open tabs \(\d+\):[\s\S]*Synthetic Chat — Weekly plan/],
  ];

  test('the seven simple reads complete from the side panel with zero model requests and no page change', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/chat.html');
    // No consent to send page content is needed: nothing is sent to a model.
    await panel.getByRole('tab', { name: 'Agent' }).click();
    await expect(panel.getByTestId('build-id')).toBeVisible();
    for (const [instruction, expected] of CASES) {
      const started = await send<TaskRecord>({ type: 'startTask', instruction, tabId });
      expect(started.ok, instruction).toBe(true);
      if (!started.ok) continue;
      expect(started.data.scope?.mode).toBe('page_read');
      await expect(panel.getByTestId('plan-approval')).toBeVisible();
      const t0 = Date.now();
      await panel.getByRole('button', { name: 'Approve plan & start' }).click();
      await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 5_000 });
      const elapsedMs = Date.now() - t0;
      const t = await send<TaskRecord>({ type: 'getTask', id: started.data.id });
      expect(t.ok).toBe(true);
      if (!t.ok) continue;
      expect(t.data.summary ?? '', instruction).toMatch(expected);
      expect(t.data.stats).toMatchObject({ modelCalls: 0, failed: 0 });
      expect(t.data.report).toMatchObject({ objective: { status: 'met' }, authorization: { status: 'within_scope' }, identity: 'same_document' });
      expect(t.data.safety ?? []).toEqual([]);
      await expect(panel.getByTestId('task-report')).toBeVisible();
      expect(page.url()).toBe(`${FIXTURE}/chat.html`);
      await expect(page.locator('#profile-menu')).toBeHidden();
      expect(elapsedMs, `${instruction} took ${elapsedMs} ms after approval`).toBeLessThan(5_000);
    }
    expect(modelRequests).toBe(0);
  });

  test('the browser self-test reads the page and the tabs without the model', async ({ send, openFixture }) => {
    const { tabId } = await openFixture('/chat.html');
    const r = await send<SelfTestResult>({ type: 'browserSelfTest', tabId });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const byId = Object.fromEntries(r.data.checks.map((c) => [c.id, c]));
    for (const id of ['active_tab', 'content_script', 'tab_info', 'inspect', 'visible_text', 'tab_list', 'snapshot']) expect(byId[id], id).toMatchObject({ ok: true });
    expect(byId.visible_text!.detail).toMatch(/characters of visible text/);
    expect(modelRequests).toBe(0);
  });

  test('a scoped listing returns the real Chrome IDs and ignores an identical tab in another window', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/chat.html');
    const address = page.url();
    const ids = await panel.evaluate(async ({ tabId, address }) => {
      const original = await chrome.tabs.get(tabId);
      const other = await chrome.windows.create({ url: address, focused: false });
      if (other?.id === undefined) throw new Error('The second test window was not created');
      const [duplicate] = await chrome.tabs.query({ windowId: other.id });
      if (duplicate?.id === undefined) throw new Error('The second test tab was not created');
      return { windowId: original.windowId, duplicateId: duplicate.id };
    }, { tabId, address });
    expect(ids.duplicateId).not.toBe(tabId);
    const duplicateUrl = () => panel.evaluate(async (id) => (await chrome.tabs.get(id)).url, ids.duplicateId);
    await expect.poll(duplicateUrl).toBe(address);
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({
      type: 'startTask',
      instruction: `List only tabs ${tabId} and ${ids.duplicateId} in this window. Do not switch tabs.`,
      tabId,
    });
    if (!started.ok) throw new Error(started.error.message);
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();
    await expect(panel.getByTestId('task-status')).toHaveText('Completed');
    const task = await send<TaskRecord>({ type: 'getTask', id: started.data.id });
    if (!task.ok) throw new Error(task.error.message);
    expect(task.data.summary).toContain('Open tabs (1):');
    expect(task.data.summary).toContain(`Tab ${tabId} (window ${ids.windowId}):`);
    expect(task.data.summary).not.toContain(`Tab ${ids.duplicateId} (`);
    expect(task.data.ownedTabs).toEqual([tabId]);
    expect(page.url()).toBe(address);
    expect(await duplicateUrl()).toBe(address);
    expect(modelRequests).toBe(0);
  });
});
