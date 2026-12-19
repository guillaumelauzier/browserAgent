import { expect, FIXTURE, test } from './fixtures';

// Session tabs (#66) through the real extension: "Open sessions" opens the
// three local mock chat conversations in tabs and sends nothing to them.
// Only the local mock pages from tests/e2e/mockChat.mjs are used.

const URLS = {
  coordinator: `${FIXTURE}/mock-chat/chatgpt/c/coord-tabs-0001`,
  perplexity: `${FIXTURE}/mock-chat/perplexity/c/pplx-tabs-0001`,
  gemini: `${FIXTURE}/mock-chat/gemini/c/gem-tabs-0001`,
};

const reset = () => fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const mockLog = async () => ((await (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json()) as { log: unknown[] }).log;

test('Open sessions opens each configured conversation in its own tab without sending anything', async ({ panel, context }) => {
  test.setTimeout(90_000);
  await reset();
  await panel.getByRole('tab', { name: 'Loop' }).click();
  await panel.getByRole('button', { name: 'New loop' }).click();
  await panel.getByLabel('Project name').fill('E2E Session Tabs');
  await panel.getByLabel('Coordinator URL').fill(URLS.coordinator);
  await panel.getByLabel('Perplexity URL').fill(URLS.perplexity);
  await panel.getByLabel('Gemini URL').fill(URLS.gemini);
  await panel.getByRole('button', { name: 'Create' }).click();

  const tabsCard = panel.getByTestId('loop-session-tabs');
  await expect(tabsCard).toBeVisible();
  await expect(panel.getByTestId('loop-tab-coordinator')).toContainText('Coordinator');
  await expect(panel.getByTestId('loop-tab-perplexity')).toContainText('Researcher');
  await expect(panel.getByTestId('loop-tab-gemini')).toContainText('Gemini');
  await expect(panel.getByTestId('loop-tab-coordinator')).toContainText('No tab');

  await tabsCard.getByRole('button', { name: 'Open sessions', exact: true }).click();
  await expect(panel.getByTestId('loop-tabs-result')).toContainText('Opened 3, reused 0', { timeout: 30_000 });
  for (const key of ['coordinator', 'perplexity', 'gemini']) await expect(panel.getByTestId(`loop-tab-${key}`)).toContainText('Tab open');

  const open = () => context.pages().map((p) => p.url()).filter((u) => u.includes('/mock-chat/'));
  expect(open().sort()).toEqual(Object.values(URLS).sort());

  // Opening again reuses the same tabs.
  await tabsCard.getByRole('button', { name: 'Open sessions', exact: true }).click();
  await expect(panel.getByTestId('loop-tabs-result')).toContainText('Opened 0, reused 3', { timeout: 30_000 });
  expect(open()).toHaveLength(3);

  // Nothing was typed or sent, and the loop did not start.
  expect(await mockLog()).toEqual([]);
  await expect(panel.getByTestId('loop-dashboard')).toContainText('Initialize project');

  // Closing removes only the tabs the extension opened.
  const unrelated = await context.newPage();
  await unrelated.goto(`${FIXTURE}/index.html`);
  await tabsCard.getByRole('button', { name: 'Close tabs opened by the extension' }).click();
  await expect.poll(() => open().length, { timeout: 15_000 }).toBe(0);
  expect(unrelated.isClosed()).toBe(false);
});
