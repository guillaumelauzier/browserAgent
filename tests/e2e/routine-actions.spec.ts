import type { Page } from '@playwright/test';
import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import type { Envelope } from '../../src/shared/types/messages';

type Send = <T>(msg: Record<string, unknown>) => Promise<Envelope<T>>;

/**
 * The owner's routine-action baseline in the real extension (#174, #238, #239): text replacement, clearing, removal
 * by position and a combined routine are compiled without the model, carried out on a real page, read back from the
 * DOM, and completed only on that evidence. Synthetic page only; the mock model is configured but must not be called.
 */
test.describe('Routine actions without the model (owner baseline)', () => {
  test.beforeEach(async ({ send }) => {
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    expect(p.ok).toBe(true);
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true } } });
  });

  /** `actionApprovals`: clicks the security policy holds for the owner (a "Delete" button is destructive). */
  const runApproved = async (send: Send, panel: Page, instruction: string, tabId: number, actionApprovals = 0) => {
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction, tabId });
    expect(started.ok).toBe(true);
    const id = started.ok ? started.data.id : '';
    await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
    const approvedAt = Date.now();
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();
    let waitedForOwner = 0;
    for (let i = 0; i < actionApprovals; i++) {
      // The deterministic path keeps the approval gate: the destructive click waits for the owner, as a model-chosen one would.
      const bar = panel.getByTestId('approval-bar');
      await expect(bar).toContainText('Delete', { timeout: 20_000 });
      const shownAt = Date.now();
      await bar.getByRole('button', { name: 'Approve' }).click();
      waitedForOwner += Date.now() - shownAt;
    }
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
    // Time after approval: the owner's own approval clicks are not the agent's time.
    const elapsed = Date.now() - approvedAt - waitedForOwner;
    const got = await send<TaskRecord>({ type: 'getTask', id });
    const task = got.ok ? got.data : ({} as TaskRecord);
    expect(task.stats.modelCalls).toBe(0);
    expect(task.stats.failed).toBe(0);
    expect(task.complexity?.taskClass).toBe('deterministic_interaction');
    return { task, elapsed };
  };

  test('text replacement and clearing: read back from the real fields', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/routine.html');
    const { elapsed } = await runApproved(send, panel, 'Replace the text in the Name field with "Bob". Clear the Notes field and verify that the Notes field is empty.', tabId);
    expect(elapsed).toBeLessThan(5_000 + 1_000); // multi-step budget (+ UI polling)
    await expect(page.locator('#name')).toHaveValue('Bob');
    await expect(page.locator('#notes')).toHaveValue('');
    expect(await page.evaluate(() => (window as unknown as { submits: number }).submits)).toBe(0);
  });

  test('selective removal by position with an exact count', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/routine.html');
    const { task, elapsed } = await runApproved(send, panel, 'Click the 2nd Delete button and verify there are exactly 2 Delete buttons', tabId, 1);
    expect(elapsed).toBeLessThan(3_000 + 1_000); // click-and-verify budget (+ UI polling)
    await expect(page.locator('#rows li')).toHaveCount(2);
    expect(await page.locator('#rows li').evaluateAll((li) => li.map((x) => x.getAttribute('data-row')))).toEqual(['1', '3']);
    expect(task.log.filter((e) => e.kind === 'action')).toHaveLength(1);
  });

  test('a combined routine in one sentence: one plan, three verified steps', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/routine.html');
    const { task, elapsed } = await runApproved(send, panel, 'Type Carol into the Name field, check the Terms checkbox and set the Country dropdown to Japan', tabId);
    expect(elapsed).toBeLessThan(5_000 + 1_000);
    await expect(page.locator('#name')).toHaveValue('Carol');
    await expect(page.locator('#terms')).toBeChecked();
    await expect(page.locator('#country')).toHaveValue('jp');
    expect(task.summary).toContain('3 verified, 0 failed');
    expect(await page.evaluate(() => (window as unknown as { submits: number }).submits)).toBe(0);
  });
});
