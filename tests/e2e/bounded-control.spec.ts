import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

test('a bounded count loop adds exactly five elements with zero model requests', async ({ send, openFixture, panel }, info) => {
  const apiKey = `test-key-bounded-${info.workerIndex}-${Date.now()}`;
  expect((await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey } })).ok).toBe(true);
  expect((await send({ type: 'updateSettings', patch: { executionMode: 'supervised', privacy: { allowExternalModelText: false } } })).ok).toBe(true);
  const { page, tabId } = await openFixture('/add-remove.html');
  await page.evaluate(() => {
    document.body.dataset.addClicks = '0';
    document.body.dataset.deleteClicks = '0';
    document.addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return;
      const key = event.target.closest('#add') ? 'addClicks' : event.target.closest('.added-manually') ? 'deleteClicks' : undefined;
      if (key) document.body.dataset[key] = String(Number(document.body.dataset[key]) + 1);
    }, true);
  });
  await expect(page.locator('button.added-manually')).toHaveCount(0);
  await panel.getByRole('tab', { name: 'Agent' }).click();
  const started = await send<TaskRecord>({
    type: 'startTask',
    instruction: 'Click the Add Element button until exactly five Delete buttons are visible.',
    tabId,
  });
  if (!started.ok) throw new Error(started.error.message);
  await expect(panel.getByTestId('plan-approval')).toBeVisible();
  await expect(page.locator('button.added-manually')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Approve plan & start' }).click();
  await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 6_000 });
  const task = await send<TaskRecord>({ type: 'getTask', id: started.data.id });
  if (!task.ok) throw new Error(task.error.message);
  expect(task.data.activeMs).toBeLessThan(5_000);
  expect(task.data.stats).toMatchObject({ actions: 5, failed: 0, modelCalls: 0 });
  expect(task.data.report?.objective.status).toBe('met');
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(5);
  await expect(page.locator('body')).toHaveAttribute('data-add-clicks', '5');
  await expect(page.locator('body')).toHaveAttribute('data-delete-clicks', '0');
  const requests = await fetch(`${FIXTURE}/mock-model/requests?key=${encodeURIComponent(apiKey)}`);
  expect(await requests.json()).toMatchObject({ count: 0 });
});
