import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

/**
 * Live Test 05 regression in the real extension with the mock model: click a named button exactly once, verify on
 * the DOM that one Delete button appeared, complete. Synthetic page only.
 */
test.describe('Click and verify (Live Test 05)', () => {
  test.beforeEach(async ({ send }) => {
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    expect(p.ok).toBe(true);
  });

  test('exactly one click, exactly one Delete button, no model decision, completed with a verified report', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/add-remove.html');
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true } } });
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'Click the Add Element button exactly once. Verify that one Delete button appears. Complete the task. (ADDREMOVE)', tabId });
    expect(started.ok).toBe(true);
    const id = started.ok ? started.data.id : '';

    await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
    const approvedAt = Date.now();
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
    expect(Date.now() - approvedAt).toBeLessThan(5_000 + 1_000); // deterministic execution under 5 s (+ UI polling)

    await expect(page.locator('button.added-manually')).toHaveCount(1);
    await expect(panel.getByTestId('task-summary')).toContainText('Clicked the "Add Element" button once');
    await expect(panel.getByTestId('task-summary')).toContainText('before 0, after 1');

    const got = await send<TaskRecord>({ type: 'getTask', id });
    const task = got.ok ? got.data : ({} as TaskRecord);
    expect(task.log.filter((e) => e.kind === 'action' && /click/i.test(e.text))).toHaveLength(1);
    expect(task.log.filter((e) => /^Asking the user/.test(e.text))).toHaveLength(0);
    expect(task.stats.failed).toBe(0);
    // Goal and plan only, in one call (PERF-10; two before): no decision, no summary call.
    expect(task.stats.modelCalls).toBe(1);
    expect(task.completed).toEqual(['s1', 's2', 's3']);
  });
});
