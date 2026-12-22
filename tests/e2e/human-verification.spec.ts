/**
 * #157 full cycle in the real extension on a synthetic challenge page (no real
 * challenge script): a read-only task pauses with "Human verification
 * required", its tab comes to the front, nothing touches the widget, and once
 * the owner completes the check (the test plays the owner) the task continues
 * by itself and completes. Fixture results are not live certification.
 */
import type { TaskRecord } from '../../src/agent/types';
import { expect, test } from './fixtures';

test('a challenge pauses the task, focuses its tab, and the task resumes once the owner completes it', async ({ send, openFixture, panel }) => {
  await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' } });
  const { page, tabId } = await openFixture('/challenge.html');
  await expect(page.locator('.cf-turnstile')).toBeVisible();
  await panel.bringToFront();
  await panel.getByRole('tab', { name: 'Agent' }).click();
  const active = () => panel.evaluate(async (id) => (await chrome.tabs.get(id)).active, tabId);
  expect(await active()).toBe(false);

  const started = await send<TaskRecord>({ type: 'startTask', instruction: 'Extract the visible text from the current webpage. Do not interact with any elements.', tabId });
  expect(started.ok).toBe(true);
  await expect(panel.getByTestId('verification-pending')).toContainText('Human verification required', { timeout: 20_000 });
  await expect(panel.getByTestId('verification-pending')).toContainText('Cloudflare Turnstile');
  await expect(panel.getByTestId('task-status')).toHaveText('Needs you');
  await expect.poll(active).toBe(true);

  // Continue while the check still shows: checked, not taken on trust.
  await panel.getByTestId('verification-continue').click();
  await expect(panel.getByTestId('verification-pending')).toBeVisible();

  const id = started.ok ? started.data.id : '';
  const waiting = await send<TaskRecord>({ type: 'getTask', id });
  expect(waiting.ok && waiting.data.stats.actions).toBe(0);
  expect(await page.locator('body').getAttribute('data-widget-clicks')).toBeNull();

  // The owner completes the check; the page reloads at the same address and the task continues by itself.
  await page.locator('#owner-solve').click();
  await expect(page.locator('#basket')).toBeVisible();
  await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
  await expect(panel.getByTestId('task-summary')).toContainText('Synthetic basket');
  const done = await send<TaskRecord>({ type: 'getTask', id });
  expect(done.ok && done.data.verifications?.map((v) => v.outcome)).toEqual(['passed']);
  expect(await page.locator('body').getAttribute('data-widget-clicks')).toBeNull();
});
