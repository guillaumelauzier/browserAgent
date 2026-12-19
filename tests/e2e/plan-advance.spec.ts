import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

/**
 * Live Test 04 regression, in the real extension with the mock model: Navigate → verify the URL → read the title →
 * complete. The mock model behaves like a small local model (it asks "what next?" after navigating); the approved
 * plan must still run to the end without a question, an unrelated click or a failed action. Synthetic pages only.
 */
test.describe('Plan progression (Live Test 04)', () => {
  test.beforeEach(async ({ send }) => {
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    expect(p.ok).toBe(true);
  });

  test('navigate → destination verified → title read → completed, with no question to the owner', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/index.html');
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true } } });
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const dest = `${FIXTURE}/contact.html`;
    const started = await send<TaskRecord>({ type: 'startTask', instruction: `NAVTITLE ${dest} then report the page title`, tabId });
    expect(started.ok).toBe(true);
    const id = started.ok ? started.data.id : '';

    // Supervised mode (default): the owner approves the two-step plan once.
    await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
    await expect(panel.locator('.plan-desc', { hasText: 'Retrieve the webpage title' })).toBeVisible();
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();

    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
    await expect(page).toHaveURL(dest);
    await expect(panel.getByTestId('task-summary')).toContainText('Page title: "Fixture: Contact"');
    await expect(panel.getByTestId('task-summary')).toContainText(`Opened ${dest} (destination verified)`);

    const got = await send<TaskRecord>({ type: 'getTask', id });
    expect(got.ok).toBe(true);
    const task = got.ok ? got.data : ({} as TaskRecord);
    const actions = task.log.filter((e) => e.kind === 'action').map((e) => e.text);
    // One authorized navigation, then the title from the browser's tab record; no click of any kind.
    expect(actions.filter((a) => /^Navigate/i.test(a))).toHaveLength(1);
    expect(actions.filter((a) => /click/i.test(a))).toHaveLength(0);
    expect(task.log.filter((e) => /^Asking the user/.test(e.text))).toHaveLength(0);
    expect(task.log.filter((e) => e.kind === 'result' && e.outcome?.success === false)).toHaveLength(0);
    expect(task.stats.failed).toBe(0);
    expect(task.completed).toEqual(['s1', 's2']);
    expect(task.variables.page_title).toBe('Fixture: Contact');
  });
});
