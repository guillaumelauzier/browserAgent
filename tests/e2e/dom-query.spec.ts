import { readFile } from 'node:fs/promises';
import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import { parseDomQueryJson } from '../../src/agent/domQueryJson';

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

  test('reads the exact tab URL and visible heading outline with zero model calls', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/country-select.html');
    await page.evaluate(() => {
      history.replaceState(null, '', '?layout=test#form');
      const visible = document.createElement('h2');
      visible.textContent = 'Synthetic outline heading';
      const hidden = document.createElement('h2');
      hidden.hidden = true;
      hidden.textContent = 'Hidden outline heading';
      document.body.append(visible, hidden);
    });
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const cases = [
      { instruction: `Verify that the current URL equals "${page.url()}"`, kind: 'address', outcome: 'passed' },
      { instruction: `Verify that the current URL equals "${FIXTURE}/country-select.html"`, kind: 'address', outcome: 'failed' },
      { instruction: 'Extract page title, URL and headings as JSON', kind: 'outline', outcome: 'answered' },
    ];
    for (const { instruction, kind, outcome } of cases) {
      const started = await send<TaskRecord>({ type: 'startTask', instruction, tabId });
      expect(started.ok).toBe(true);
      if (!started.ok) throw new Error('Could not start the metadata task');
      await expect(panel.getByTestId('plan-approval')).toBeVisible();
      await panel.getByRole('button', { name: 'Approve plan & start' }).click();
      await expect(panel.getByTestId('task-status')).toHaveText('Completed');
      const result = await send<TaskRecord>({ type: 'getTask', id: started.data.id });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('Could not read the metadata task');
      expect(result.data.domQuery).toMatchObject({ kind, outcome, modelCalls: 0 });
      if (kind === 'outline') {
        const headings = parseDomQueryJson(result.data.summary ?? '')?.outline?.headings;
        expect(headings).toContainEqual({ level: 2, text: 'Synthetic outline heading' });
        expect(headings).not.toContainEqual({ level: 2, text: 'Hidden outline heading' });
      }
    }
    expect(await chatRequests()).toBe(0);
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

  test('lists the Country dropdown options without changing its selected value: read-only, zero model requests', async ({ send, openFixture, panel }) => {
    // The owner's exact live instruction on build 051d18d0963e, which went to model planning with an action scope.
    const instruction = 'List Country dropdown options without changing its selected value';
    const { page, tabId } = await openFixture('/country-select.html');
    const country = page.locator('#country');
    await expect(country).toHaveValue('fr');
    await panel.getByRole('tab', { name: 'Agent' }).click();

    const started = await send<TaskRecord>({ type: 'startTask', instruction, tabId });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    // Authorised as a read-only page read at start, not as a general action task.
    expect(started.data.scope).toMatchObject({ mode: 'page_read', query: 'dom', answer: 'format' });
    await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 10_000 });

    const t = await send<TaskRecord>({ type: 'getTask', id: started.data.id });
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    expect(t.data.status).toBe('completed');
    expect(t.data.scope).toMatchObject({ mode: 'page_read', query: 'dom' });
    expect(t.data.spec?.readOnly).toBe(true);
    expect(t.data.complexity).toMatchObject({ taskClass: 'deterministic_read', routeKind: 'dom_query', readOnly: true });
    // The returned options, in page order, with value, group, selected and disabled.
    expect(t.data.summary ?? '').toMatch(
      /^The "Country" dropdown has 6 options:\n1\. "Choose…" — value "", disabled\n2\. "Canada" — value "ca", group "Americas"\n3\. "United States" — value "us", group "Americas"\n4\. "France" — value "fr", group "Europe", selected\n5\. "Spain" — value "es", group "Europe"\n6\. "Closed region" — value "xx", group "Europe", disabled\nThe selection was not changed \(read-only: nothing was selected\); "France" is selected\./,
    );
    expect(t.data.domQuery).toMatchObject({ kind: 'options', outcome: 'answered', total: 6, modelCalls: 0, selectionKept: { selected: 'France' } });
    expect(t.data.domQuery?.options?.map((o) => o.text)).toEqual(['Choose…', 'Canada', 'United States', 'France', 'Spain', 'Closed region']);
    expect(t.data.domQuery?.options?.filter((o) => o.selected).map((o) => o.value)).toEqual(['fr']);
    expect(t.data.stats.modelCalls).toBe(0);
    expect(t.data.report?.objective.status).toBe('met');

    // The selection is unchanged on the page, and no input or change event fired.
    await expect(country).toHaveValue('fr');
    expect(await country.evaluate((el: HTMLSelectElement) => el.selectedOptions[0]?.textContent)).toBe('France');
    await expect(page.locator('#changes')).toHaveAttribute('data-count', '0');
    expect(page.url()).toBe(`${FIXTURE}/country-select.html`);
    // Zero requests reached the (mock) model provider.
    expect(await chatRequests()).toBe(0);
  });

  test('visible text assertions and a downloadable ARIA options artifact are read-only and model-free', async ({ send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/country-select.html');
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const original = await page.locator('body').innerHTML();
    const run = async (instruction: string) => {
      const started = await send<TaskRecord>({ type: 'startTask', instruction, tabId });
      if (!started.ok) throw new Error(started.error.message);
      expect(started.data.scope).toMatchObject({ mode: 'page_read', query: 'dom' });
      await panel.getByRole('button', { name: 'Approve plan & start' }).click();
      await expect(panel.getByTestId('task-status')).toHaveText('Completed');
      const task = await send<TaskRecord>({ type: 'getTask', id: started.data.id });
      if (!task.ok) throw new Error(task.error.message);
      expect(task.data.spec?.readOnly).toBe(true);
      expect(task.data.stats.modelCalls).toBe(0);
      return task.data;
    };

    const hidden = await run('Verify the page does not show "Shipping delayed"');
    expect(hidden.report?.objective.status).toBe('met');
    const visible = await run('Verify the page does not show "Shipping ready"');
    expect(visible.report?.objective.status).toBe('assertion_failed');
    expect(visible.summary).toMatch(/^Assertion failed/);

    const options = await run('Extract the options of the Delivery dropdown as JSON');
    expect(parseDomQueryJson(options.summary ?? '')).toMatchObject({
      kind: 'options', total: 2, options: [
        { text: 'Standard', selected: true, disabled: false },
        { text: 'Express', selected: false, disabled: true },
      ],
    });
    await panel.getByRole('button', { name: 'Download JSON' }).click();
    const [file] = await Promise.all([
      panel.waitForEvent('download'),
      panel.getByTestId('export-warning').getByRole('button', { name: 'Download', exact: true }).click(),
    ]);
    expect(file.suggestedFilename()).toBe('dom-query.json');
    const saved = await readFile(await file.path(), 'utf8');
    expect(saved).toBe(options.summary);
    expect(parseDomQueryJson(saved)).toBeDefined();
    expect(await page.locator('body').innerHTML()).toBe(original);
    expect(page.url()).toBe(`${FIXTURE}/country-select.html`);
    expect(await chatRequests()).toBe(0);
  });
});
