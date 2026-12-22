import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import type { Envelope } from '../../src/shared/types/messages';

type Send = <T>(msg: Record<string, unknown>) => Promise<Envelope<T>>;

/**
 * #239: deterministic form interactions in the real extension on the synthetic page
 * tests/fixtures/forms/form-interactions.html. A supervised task types, selects and checks with plan approval, leaves
 * the other fields as they were, submits nothing and makes zero model requests (the mock model's per-key counter, as
 * in native-route.spec.ts). The time from the approval click to "Completed" is measured over several runs.
 *
 * Linux container, headless Chromium under xvfb, synthetic page and mock model: NOT the owner's M3 Pro, not live.
 */
let apiKey = '';
/** The shared synthetic page lives in tests/fixtures/forms/ (also loaded by the integration suite and bench); served here at the fixture origin. */
const FORM_PAGE = resolve(import.meta.dirname, '../fixtures/forms/form-interactions.html');
const chatRequests = async () => ((await (await fetch(`${FIXTURE}/mock-model/requests?key=${encodeURIComponent(apiKey)}`)).json()) as { count: number }).count;

const INSTRUCTION =
  'Type "person@example.test" into the Contact email field. Type "Synthetic Person" into the Full name field. Select Pro from the Plan dropdown. Check the News checkbox. Leave the Beta features checkbox unchanged. Do not submit the form.';

/** Every control's value or checked state, by id: compared before and after. */
const controls = (page: Page) =>
  page.evaluate(() => {
    const out: Record<string, string> = {};
    document.querySelectorAll('input, textarea, select, [role=switch]').forEach((el, i) => {
      const key = el.id || `#${i}`;
      if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) out[key] = String(el.checked);
      else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) out[key] = el.value;
      else out[key] = el.getAttribute('aria-checked') ?? '';
    });
    return out;
  });
const submits = (page: Page) => page.evaluate(() => (window as unknown as { submits: number }).submits);

async function runApproved(send: Send, panel: Page, instruction: string, tabId: number) {
  await panel.getByRole('tab', { name: 'Agent' }).click();
  const started = await send<TaskRecord>({ type: 'startTask', instruction, tabId });
  expect(started.ok).toBe(true);
  const id = started.ok ? started.data.id : '';
  await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
  // The clock starts when the click reaches the button (Playwright's click first waits for it to be enabled), and
  // stops when the panel shows "Completed" (polled every 20 ms: expect().toHaveText backs off to 1 s between checks).
  await panel.evaluate(() => {
    const w = window as unknown as { approveClickAt?: number };
    delete w.approveClickAt;
    document.addEventListener('click', (e) => {
      if ((e.target as Element | null)?.closest('button')?.textContent?.includes('Approve plan')) w.approveClickAt ??= Date.now();
    }, true);
  });
  await panel.getByRole('button', { name: 'Approve plan & start' }).click();
  await panel.waitForFunction(() => document.querySelector('[data-testid="task-status"]')?.textContent === 'Completed', null, { polling: 20, timeout: 20_000 });
  const ms = await panel.evaluate(() => Date.now() - (window as unknown as { approveClickAt: number }).approveClickAt);
  const got = await send<TaskRecord>({ type: 'getTask', id });
  const task = got.ok ? got.data : ({} as TaskRecord);
  // The extension's own part: from its "Plan approved." log entry to its summary (the background's clock).
  const approvedLog = task.log.find((l) => l.kind === 'info' && l.text === 'Plan approved.')?.at ?? 0;
  const summaryLog = task.log.findLast((l) => l.kind === 'summary')?.at ?? 0;
  return { task, ms, engineMs: summaryLog - approvedLog };
}

test.describe('deterministic form interactions (#239, synthetic page, mock model request counter)', () => {
  test.beforeEach(async ({ send, context }, testInfo) => {
    await context.route(`${FIXTURE}/form-interactions.html`, (route) => route.fulfill({ path: FORM_PAGE, contentType: 'text/html; charset=utf-8' }));
    apiKey = `test-key-forms-${testInfo.workerIndex}-${testInfo.testId}-${Date.now()}`;
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey } });
    expect(p.ok).toBe(true);
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'supervised' } });
  });

  test('supervised: type, select and check with plan approval; zero model requests; unrelated fields unchanged; nothing submitted; under 2 s after approval', async ({ send, openFixture, panel }, testInfo) => {
    const RUNS = 5;
    const times: number[] = [];
    const engine: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const { page, tabId } = await openFixture('/form-interactions.html');
      const before = await controls(page);
      const { task, ms, engineMs } = await runApproved(send, panel, INSTRUCTION, tabId);
      times.push(ms);
      engine.push(engineMs);
      expect(task.stats.modelCalls).toBe(0);
      expect(task.stats.failed).toBe(0);

      // The DOM end state.
      await expect(page.locator('#contact')).toHaveValue('person@example.test');
      await expect(page.locator('#fullname')).toHaveValue('Synthetic Person');
      await expect(page.locator('#plan')).toHaveValue('plan-pro-0000');
      expect(await page.locator('#plan').evaluate((s) => (s as HTMLSelectElement).selectedOptions[0]?.textContent)).toBe('Pro');
      await expect(page.locator('#news')).toBeChecked();
      await expect(page.locator('#beta')).toBeChecked();

      // Everything else is byte-for-byte as it was.
      const after = await controls(page);
      for (const id of ['contact', 'fullname', 'plan', 'news']) {
        delete before[id];
        delete after[id];
      }
      expect(after).toEqual(before);
      expect(await submits(page)).toBe(0);
      await expect(panel.getByTestId('task-summary')).toContainText('Left unchanged as asked (verified)');
      await page.close();
    }
    expect(await chatRequests()).toBe(0);
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    const line = `approval click to "Completed" shown: runs ${times.join(', ')} ms, median ${median(times)} ms, max ${Math.max(...times)} ms; extension log "Plan approved." to summary: runs ${engine.join(', ')} ms, median ${median(engine)} ms (Linux container, headless Chromium under xvfb, synthetic page, mock model; not the owner's M3 Pro, not live)`;
    testInfo.annotations.push({ type: 'forms-after-approval-ms', description: line });
    console.log(`BENCH e2e forms: ${line}`);
    for (const ms of times) expect(ms).toBeLessThan(2_000);
  });

  test('a repeat of the same task performs no second action', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/form-interactions.html');
    await runApproved(send, panel, INSTRUCTION, tabId);
    const after1 = await controls(page);
    await page.evaluate(() => {
      const w = window as unknown as { pageEvents: number };
      w.pageEvents = 0;
      for (const type of ['input', 'change', 'click']) document.addEventListener(type, () => (w.pageEvents += 1), true);
    });
    const { task } = await runApproved(send, panel, INSTRUCTION, tabId);
    // Type and check read the state first and do nothing. The select is still dispatched (the snapshot carries the
    // option value, not its label), and the content side finds "Pro" already selected and fires no event.
    const acted = task.log.filter((e) => e.kind === 'action').map((e) => e.text);
    expect(acted.filter((a) => !a.startsWith('Select "Pro"'))).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { pageEvents: number }).pageEvents)).toBe(0);
    expect(await controls(page)).toEqual(after1);
    expect(await submits(page)).toBe(0);
    expect(await chatRequests()).toBe(0);
  });

  test('position and section pick the right duplicate on a scrolled page; zero model requests', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/form-interactions.html');
    // The first Email field is above the viewport, the second one in it.
    await page.evaluate(() => {
      document.getElementById('shipping')!.style.marginTop = '3000px';
      document.body.style.paddingBottom = '3000px';
      document.getElementById('shipping-email')!.scrollIntoView();
    });
    expect(await page.locator('#billing-email').evaluate((e) => e.getBoundingClientRect().bottom < 0)).toBe(true);
    const { task } = await runApproved(send, panel, 'Type "second@example.test" into the second Email field. Type "billing@example.test" into the Email field in the Billing section. Do not submit the form.', tabId);
    expect(task.stats.modelCalls).toBe(0);
    await expect(page.locator('#shipping-email')).toHaveValue('second@example.test');
    await expect(page.locator('#billing-email')).toHaveValue('billing@example.test');
    expect(await submits(page)).toBe(0);
    expect(await chatRequests()).toBe(0);
  });

  test('an in-form toggle that is a submit button asks for approval; rejecting it submits nothing', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/form-interactions.html');
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'Turn on the Weekly digest switch. Check the News checkbox.', tabId });
    expect(started.ok).toBe(true);
    await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();
    const card = panel.getByTestId('approval-bar');
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(card).toContainText('Control submits a form.');
    await card.getByRole('button', { name: 'Reject' }).click();
    await expect(page.locator('#digest')).toHaveAttribute('aria-checked', 'false');
    expect(await submits(page)).toBe(0);
  });
});
