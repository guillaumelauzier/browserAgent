import type { Page } from '@playwright/test';
import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import type { Envelope } from '../../src/shared/types/messages';

type Send = <T>(msg: Record<string, unknown>) => Promise<Envelope<T>>;

/**
 * Milestone 02 deterministic interaction engine in the real extension (Live Tests 06, 07, 08): each exact prompt is
 * compiled without the model, carried out on a real page, read back from the DOM, and completed only on that
 * evidence. Synthetic page only; the mock model is configured but must not be called.
 */
test.describe('Deterministic interaction engine (Live Tests 06–08)', () => {
  test.beforeEach(async ({ send }) => {
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    expect(p.ok).toBe(true);
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true } } });
  });

  const runApproved = async (send: Send, panel: Page, instruction: string, tabId: number) => {
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction, tabId });
    expect(started.ok).toBe(true);
    const id = started.ok ? started.data.id : '';
    await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
    const approvedAt = Date.now();
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
    expect(Date.now() - approvedAt).toBeLessThan(5_000 + 1_000); // deterministic execution under 5 s (+ UI polling)
    const got = await send<TaskRecord>({ type: 'getTask', id });
    const task = got.ok ? got.data : ({} as TaskRecord);
    expect(task.stats.modelCalls).toBe(0);
    expect(task.stats.failed).toBe(0);
    return task;
  };

  test('Live Test 06: 12345 typed into the number input, read back from the DOM, nothing submitted', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/form-controls.html');
    const task = await runApproved(send, panel, 'Enter 12345 into the number input and verify its value. Do not submit anything.', tabId);
    await expect(page.locator('#num')).toHaveValue('12345');
    expect(await page.evaluate(() => (window as unknown as { submits: number }).submits)).toBe(0);
    await expect(panel.getByTestId('task-summary')).toContainText('Verified on the page: the "number" field value is "12345"');
    expect(task.log.filter((e) => e.kind === 'action')).toHaveLength(1);
  });

  test('Live Test 07: Option 2 selected in the dropdown and verified', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/form-controls.html');
    await runApproved(send, panel, 'Select Option 2 from the dropdown and verify the selection.', tabId);
    await expect(page.locator('#dropdown')).toHaveValue('2');
    await expect(panel.getByTestId('task-summary')).toContainText('Selected "Option 2"');
  });

  test('Live Test 08: the first checkbox checked once, the second left unchanged and verified; a rerun changes nothing', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/form-controls.html');
    const instruction = 'Ensure the first checkbox is checked. Leave the second checkbox unchanged.';
    const first = await runApproved(send, panel, instruction, tabId);
    const boxes = page.locator('#checkboxes input[type=checkbox]');
    await expect(boxes.nth(0)).toBeChecked();
    await expect(boxes.nth(1)).toBeChecked();
    expect(first.log.filter((e) => e.kind === 'action')).toHaveLength(1);
    await expect(panel.getByTestId('task-summary')).toContainText('Left unchanged as asked (verified): the second checkbox is unchanged (checked)');

    const again = await runApproved(send, panel, instruction, tabId);
    expect(again.log.filter((e) => e.kind === 'action')).toHaveLength(0);
    expect(again.summary).toContain('The first checkbox was already checked; nothing changed');
    await expect(boxes.nth(0)).toBeChecked();
    await expect(boxes.nth(1)).toBeChecked();
  });

  test('switch and native disclosure: set once, verified, idempotent', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/form-controls.html');
    await runApproved(send, panel, 'Turn off the Dark mode switch. Expand the FAQ section.', tabId);
    await expect(page.locator('#dark')).toHaveAttribute('aria-checked', 'false');
    expect(await page.locator('#faq').evaluate((d) => (d as HTMLDetailsElement).open)).toBe(true);
    const again = await runApproved(send, panel, 'Ensure the Dark mode switch is off. Ensure the FAQ section is expanded.', tabId);
    expect(again.log.filter((e) => e.kind === 'action')).toHaveLength(0);
  });

  test('date, time and number fields take the value, and keep it when a value is refused (#447)', async ({ exec, send, openFixture }) => {
    const { page, tabId } = await openFixture('/form-controls.html');
    await page.evaluate(() => {
      const w = window as unknown as { heard: string[] };
      w.heard = [];
      for (const [type, value] of [['date', '2025-01-02'], ['time', ''], ['month', ''], ['week', ''], ['datetime-local', ''], ['number', '7']] as const) {
        const i = Object.assign(document.createElement('input'), { id: `whole-${type}`, type, value });
        i.setAttribute('aria-label', `Whole ${type}`);
        i.addEventListener('change', () => w.heard.push(i.value));
        document.body.append(i);
      }
    });
    const values = [['date', '2026-04-01'], ['time', '09:30'], ['month', '2026-04'], ['week', '2026-W14'], ['datetime-local', '2026-04-01T09:30'], ['number', '-5'], ['number', '1.5']] as const;
    for (const [type, text] of values) {
      const r = await exec({ type: 'type', tabId, target: { selector: `#whole-${type}` }, text });
      expect(r.verification?.status, `${type} ${text}`).toBe('verified');
      await expect(page.locator(`#whole-${type}`)).toHaveValue(text);
    }
    expect(await page.evaluate(() => (window as unknown as { heard: string[] }).heard)).toEqual(values.map(([, text]) => text));

    const refused = await send<{ success: boolean; error?: { message: string } }>({ type: 'executeAction', action: { type: 'type', tabId, target: { selector: '#whole-date' }, text: '01/04/2026' }, initiator: 'user' });
    expect(refused.ok && refused.data.success).toBe(false);
    expect(refused.ok && refused.data.error?.message).toContain('not a complete value');
    await expect(page.locator('#whole-date')).toHaveValue('2026-04-01');
  });
});
