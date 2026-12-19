import { expect, FIXTURE, test } from './fixtures';

// Research tab control centre through the real extension and real Chrome tabs:
// every tab is listed with its provider, the active tab, duplicates and the
// configured session it shows; a link that is already open is focused, never
// opened twice; an imported list opens only new conversations; a missing
// session tab is restored; per-session pause is recorded; nothing is typed or
// sent. Only the local mock chat pages (tests/e2e/mockChat.mjs) are used.

const URLS = {
  coordinator: `${FIXTURE}/mock-chat/chatgpt/c/coord-centre-0001`,
  perplexity: `${FIXTURE}/mock-chat/perplexity/c/pplx-centre-0001`,
  gemini: `${FIXTURE}/mock-chat/gemini/c/gem-centre-0001`,
};

const reset = () => fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const mockLog = async () => ((await (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json()) as { log: unknown[] }).log;

test('the tab control centre lists, de-duplicates, imports, restores and pauses without sending anything', async ({ panel, context }) => {
  test.setTimeout(180_000);
  await reset();
  await panel.getByRole('tab', { name: 'Loop' }).click();
  await panel.getByRole('button', { name: 'New loop' }).click();
  await panel.getByLabel('Project name').fill('Project A');
  await panel.getByLabel('Coordinator URL').fill(URLS.coordinator);
  await panel.getByLabel('Perplexity URL').fill(URLS.perplexity);
  await panel.getByLabel('Gemini URL').fill(URLS.gemini);
  await panel.getByRole('button', { name: 'Create' }).click();
  const tabsCard = panel.getByTestId('loop-session-tabs');
  await tabsCard.getByRole('button', { name: 'Open sessions', exact: true }).click();
  await expect(panel.getByTestId('loop-tabs-result')).toContainText('Opened 3, reused 0', { timeout: 30_000 });

  // The owner opens a second tab on the Perplexity conversation and an unrelated page.
  const dup = await context.newPage();
  await dup.goto(URLS.perplexity);
  const unrelated = await context.newPage();
  await unrelated.goto(`${FIXTURE}/index.html`);
  const mockTabs = () => context.pages().filter((p) => p.url().includes('/mock-chat/')).length;
  expect(mockTabs()).toBe(4);

  await panel.getByTestId('tab-centre-open').click();
  const centre = panel.getByTestId('tab-centre');
  await expect(centre).toBeVisible();
  // Grouped by project, with local provider badges and the duplicate flagged.
  const groups = centre.locator('[data-testid^="tab-centre-group-"]');
  await expect(groups.first()).toContainText('Project A');
  await expect(groups.first()).toContainText('GPT');
  await expect(groups.first()).toContainText('PPLX');
  await expect(groups.first()).toContainText('GEM');
  await expect(groups.first()).toContainText('Duplicate');
  await expect(centre.getByTestId('tab-centre-group-other')).toContainText('Not assigned');

  // Opening an already-open conversation focuses it: no new tab.
  await centre.getByTestId('tab-centre-url').fill(URLS.gemini);
  await centre.getByTestId('tab-centre-open-url').click();
  await expect(centre.getByTestId('tab-centre-notice')).toContainText('already open');
  expect(mockTabs()).toBe(4);

  // Importing a list: the open conversation and the repeat are skipped, one new tab opens in the background.
  await centre.getByText('Import several conversation links').click();
  await centre.getByTestId('tab-centre-import-text').fill([URLS.coordinator, `${FIXTURE}/mock-chat/gemini/c/gem-centre-0002`, `${FIXTURE}/mock-chat/gemini/c/gem-centre-0002`].join('\n'));
  await centre.getByTestId('tab-centre-import-preview').click();
  await expect(centre.getByTestId('tab-centre-import-plan')).toContainText('1 new tab(s) would open');
  await centre.getByTestId('tab-centre-import-confirm').click();
  await expect(centre.getByTestId('tab-centre-notice')).toContainText('Opened 1 tab(s)');
  await expect.poll(mockTabs).toBe(5);

  // Select the duplicates and close them after confirming: only the duplicate goes.
  panel.on('dialog', (d) => void d.accept());
  await centre.getByRole('button', { name: 'Select duplicates' }).click();
  await centre.getByTestId('tab-centre-close-duplicates').click();
  await expect(centre.getByTestId('tab-centre-notice')).toContainText('Closed 1 duplicate');
  await expect.poll(mockTabs).toBe(4);
  expect(unrelated.isClosed()).toBe(false);

  // A closed session tab shows as missing and is restored from the centre.
  const gem = context.pages().find((p) => p.url() === URLS.gemini)!;
  await gem.close();
  await panel.getByTestId('tab-centre-refresh').click();
  const missing = centre.locator('[data-testid$="-gemini"][data-testid^="tab-centre-missing-"]');
  await expect(missing).toContainText('Missing');
  await missing.getByRole('button', { name: 'Restore' }).click();
  await expect(centre.getByTestId('tab-centre-notice')).toContainText('Opened 1', { timeout: 30_000 });
  await expect(missing).toHaveCount(0);

  // Per-session pause is recorded for the session behind the tab.
  const pplxRow = centre.locator('tr', { hasText: 'Perplexity · Researcher' });
  await pplxRow.getByRole('button', { name: 'Pause session' }).click();
  await expect(pplxRow).toContainText('Paused');
  await pplxRow.getByRole('button', { name: 'Resume session' }).click();
  await expect(pplxRow.getByRole('button', { name: 'Pause session' })).toBeVisible();

  // Nothing was typed or sent to any conversation.
  expect(await mockLog()).toEqual([]);
});
