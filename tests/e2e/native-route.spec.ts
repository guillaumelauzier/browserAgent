import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

/**
 * PERF-13 (#174): native routes in the real extension, against the mock
 * OpenAI-compatible server. Its request counter shows that a single-action
 * task with an unambiguous named target makes no model request, while the
 * plan is still shown for approval in supervised mode. Synthetic page and
 * mock model: not a live certification.
 */
const chatRequests = async () => ((await (await fetch(`${FIXTURE}/mock-model/requests`)).json()) as { count: number }).count;
const resetChatRequests = () => fetch(`${FIXTURE}/mock-model/requests/reset`);

test.describe('native routes (PERF-13, mock model request counter)', () => {
  test.beforeEach(async ({ send }) => {
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    expect(p.ok).toBe(true);
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'supervised' } });
    await resetChatRequests();
  });

  test('the request counter counts chat-completion requests (control)', async () => {
    await fetch(`${FIXTURE}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content: 'Synthetic control request' }] }) });
    expect(await chatRequests()).toBe(1);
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
