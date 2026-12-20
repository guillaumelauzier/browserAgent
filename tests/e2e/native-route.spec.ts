import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

/**
 * PERF-13 (#174): native routes in the real extension, against the mock
 * OpenAI-compatible server. Its request counter shows that a single-action
 * task with an unambiguous named target makes no model request, while the
 * plan is still shown for approval in supervised mode. Synthetic page and
 * mock model: not a live certification.
 *
 * Each test gives the provider its own synthetic API key and reads only the
 * requests sent with that key, so specs that use the mock model on other
 * Playwright workers cannot change these counts. A configured key is either
 * sent or the request fails (OpenAICompatibleProvider), so the extension's
 * requests cannot escape the keyed count.
 */
let apiKey = '';
const chatRequests = async () => ((await (await fetch(`${FIXTURE}/mock-model/requests?key=${encodeURIComponent(apiKey)}`)).json()) as { count: number }).count;

test.describe('native routes (PERF-13, mock model request counter)', () => {
  test.beforeEach(async ({ send }, testInfo) => {
    apiKey = `test-key-native-${testInfo.workerIndex}-${testInfo.testId}-${Date.now()}`;
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey } });
    expect(p.ok).toBe(true);
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'supervised' } });
  });

  test('the request counter counts chat-completion requests (control)', async () => {
    await fetch(`${FIXTURE}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'Synthetic control request' }] }) });
    // A request with another key is not counted under this test's key.
    await fetch(`${FIXTURE}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-key-other-worker' }, body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'Synthetic control request' }] }) });
    expect(await chatRequests()).toBe(1);
  });

  test("the extension's own model requests are counted under this test's key (positive control)", async ({ send, openFixture, panel }) => {
    const { tabId } = await openFixture('/add-remove.html');
    await panel.getByRole('tab', { name: 'Agent' }).click();
    // A task the mock model interprets and plans (goal and plan calls), as in click-verify.spec.ts.
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'Click the Add Element button exactly once. Verify that one Delete button appears. Complete the task. (ADDREMOVE)', tabId });
    expect(started.ok).toBe(true);
    await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
    const task = await send<TaskRecord>({ type: 'getTask', id: started.ok ? started.data.id : '' });
    const modelCalls = task.ok ? task.data.stats.modelCalls : -1;
    expect(modelCalls).toBeGreaterThan(0);
    expect(await chatRequests()).toBe(modelCalls);
  });

  test('click_named: plan approval in supervised mode, then one verified click with zero model requests', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/index.html');
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'Click the Increment button', tabId });
    expect(started.ok).toBe(true);

    await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
    await expect(panel.locator('.plan-desc', { hasText: 'Click the "Increment" button' })).toBeVisible();
    await expect(page.locator('#count')).toHaveText('0');
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();

    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
    await expect(page.locator('#count')).toHaveText('1');
    await expect(panel.getByTestId('task-summary')).toContainText('Click button "Increment" (verified)');
    expect(await chatRequests()).toBe(0);
    const task = await send<TaskRecord>({ type: 'getTask', id: started.ok ? started.data.id : '' });
    expect(task.ok && task.data.stats.modelCalls).toBe(0);
    expect(task.ok && task.data.complexity?.native?.outcome).toBe('executed');
  });

  test('type_named: plan approval in supervised mode, then the named field is typed into with zero model requests', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/index.html');
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'Type "Synthetic Person" into the Full name field', tabId });
    expect(started.ok).toBe(true);

    await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#echo')).toHaveText('');
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();

    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
    await expect(page.locator('#echo')).toHaveText('Hello, Synthetic Person');
    // The password field next to it was not touched.
    await expect(page.locator('#pw')).toHaveValue('');
    expect(await chatRequests()).toBe(0);
    const task = await send<TaskRecord>({ type: 'getTask', id: started.ok ? started.data.id : '' });
    expect(task.ok && task.data.stats.modelCalls).toBe(0);
  });
});
