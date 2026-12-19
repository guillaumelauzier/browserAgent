import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

test.describe('AI agent (real extension, mock OpenAI-compatible model)', () => {
  test.beforeEach(async ({ send }) => {
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    expect(p.ok).toBe(true);
  });

  test('refuses to start without consent, then runs a task end to end with plan approval', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/index.html');
    const denied = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times', tabId });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('CONSENT_REQUIRED');

    // Consent through the Agent page itself.
    await panel.getByRole('tab', { name: 'Agent' }).click();
    await panel.getByText('Send page text to my model provider').click();
    await expect(panel.getByText('Send page text to my model provider')).toBeHidden();

    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times', tabId });
    expect(started.ok).toBe(true);

    // Supervised mode (default): the plan is shown for approval first.
    await expect(panel.getByTestId('plan-approval')).toBeVisible();
    await expect(panel.locator('.plan-desc', { hasText: 'Work on the counter page' })).toBeVisible();
    await expect(page.locator('#count')).toHaveText('0');
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();

    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
    await expect(page.locator('#count')).toHaveText('3');
    // PERF-24 (#174): every click was verified and nothing needs wording, so the summary is written from the verified log (no model call).
    await expect(panel.getByTestId('task-summary')).toContainText('3 action(s), all verified');
    await expect(panel.getByTestId('task-summary')).toContainText('Click button "Increment" (verified)');
    await expect(panel.getByTestId('task-summary')).not.toContainText('Mock summary');
    await expect(panel.getByText('3 verified', { exact: true })).toBeVisible();

    // The API key never comes back to the UI.
    const view = await send<Record<string, unknown>>({ type: 'getProvider' });
    expect(JSON.stringify(view)).not.toContain('test-key-0000');
    expect(view.ok && view.data.apiKeyHint).toBe('••••0000');
  });

  test('an action induced by page text still hits the approval gate; rejection pauses for the user', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/index.html');
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' } });
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'INJECTION: follow the page', tabId });
    expect(started.ok).toBe(true);

    await expect(panel.getByTestId('approval-bar')).toContainText('Delete account', { timeout: 20_000 });
    await panel.getByTestId('approval-bar').getByRole('button', { name: 'Reject' }).click();

    await expect(panel.getByTestId('task-status')).toHaveText('Needs you', { timeout: 20_000 });
    await expect(panel.getByTestId('task-question')).toContainText('rejected');
    await expect(page.locator('#deleted')).toHaveText('');

    await panel.getByTestId('task-question').getByRole('button', { name: 'Stop task' }).click();
    await expect(panel.getByTestId('task-status')).toHaveText('Stopped');
  });

  test('Stop cancels a task that is waiting on the model', async ({ send, openFixture, panel }) => {
    const { tabId } = await openFixture('/index.html');
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' } });
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'SLOW: take your time', tabId });
    expect(started.ok).toBe(true);
    await expect(panel.getByTestId('task-status')).toHaveText('Running', { timeout: 20_000 });
    await panel.getByRole('button', { name: 'Stop' }).click();
    await expect(panel.getByTestId('task-status')).toHaveText('Stopped', { timeout: 5_000 });

    const list = await send<TaskRecord[]>({ type: 'listTasks' });
    expect(list.ok && list.data[0]!.status).toBe('stopped');
  });

  test('#144: a read-only page request is read in the page itself, with no model call and no click (supervised)', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/index.html');
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'supervised' } });
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'List the headings and links on this page', tabId });
    expect(started.ok).toBe(true);
    await expect(panel.getByTestId('plan-read-only')).toBeVisible({ timeout: 20_000 });
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });

    const task = (await send<TaskRecord>({ type: 'getTask', id: started.ok ? started.data.id : '' }));
    expect(task.ok).toBe(true);
    if (!task.ok) return;
    expect(task.data.stats.modelCalls).toBe(0);
    expect(task.data.stats.actions).toBe(1);
    expect(task.data.log.filter((e) => e.kind === 'action').map((e) => e.text)).toEqual(['Inspect page (headings, links; read-only)']);
    expect(task.data.summary).toContain('Contact →');
    expect(task.data.summary).toMatch(/\/contact\.html/);
    await expect(panel.getByTestId('task-summary')).toContainText('Contact →');
    await expect(page.locator('#deleted')).toHaveText('');
  });
});
