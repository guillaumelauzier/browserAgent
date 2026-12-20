import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

/**
 * #238: deterministic DOM queries in the real extension, against the mock
 * OpenAI-compatible server. Counting the visible Delete buttons is a
 * read-only page question: it is answered from one snapshot by code, with
 * zero model requests, and nothing on the page is clicked. Synthetic page and
 * mock model: not a live certification.
 */
let apiKey = '';
const chatRequests = async () => ((await (await fetch(`${FIXTURE}/mock-model/requests?key=${encodeURIComponent(apiKey)}`)).json()) as { count: number }).count;

test.describe('#238 DOM queries (mock model request counter)', () => {
  test.beforeEach(async ({ send }, testInfo) => {
    apiKey = `test-key-domq-${testInfo.workerIndex}-${testInfo.testId}-${Date.now()}`;
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey } });
    expect(p.ok).toBe(true);
    await send({ type: 'updateSettings', patch: { executionMode: 'supervised' } });
  });

  test('count and assert the visible Delete buttons with zero model requests and no page change', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/add-remove.html');
    await page.locator('#add').click();
    await page.locator('#add').click();
    await expect(page.locator('#elements button')).toHaveCount(2);
    await panel.getByRole('tab', { name: 'Agent' }).click();

    const cases: [string, RegExp, string][] = [
      ['Count the visible Delete buttons', /^2 visible "Delete" buttons/, 'met'],
      ['Verify there are exactly 3 Delete buttons', /Assertion failed/, 'assertion_failed'],
    ];
    for (const [instruction, expected, objective] of cases) {
      const started = await send<TaskRecord>({ type: 'startTask', instruction, tabId });
      expect(started.ok, instruction).toBe(true);
      if (!started.ok) continue;
      expect(started.data.scope).toMatchObject({ mode: 'page_read', query: 'dom' });
      // Supervised mode still shows the one-step read plan for approval.
      await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
      await panel.getByRole('button', { name: 'Approve plan & start' }).click();
      await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 10_000 });
      const t = await send<TaskRecord>({ type: 'getTask', id: started.data.id });
      expect(t.ok).toBe(true);
      if (!t.ok) continue;
      expect(t.data.summary ?? '', instruction).toMatch(expected);
      expect(t.data.stats.modelCalls).toBe(0);
      expect(t.data.domQuery?.modelCalls).toBe(0);
      expect(t.data.report?.objective.status).toBe(objective);
    }
    // Nothing was clicked: both Delete buttons are still there.
    await expect(page.locator('#elements button')).toHaveCount(2);
    expect(page.url()).toBe(`${FIXTURE}/add-remove.html`);
    expect(await chatRequests()).toBe(0);
  });
});
