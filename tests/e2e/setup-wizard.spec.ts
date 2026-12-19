import type { Page } from '@playwright/test';
import type { Envelope } from '../../src/shared/types/messages';
import { expect, FIXTURE, test } from './fixtures';

// Project setup wizard (#29, #66) through the real extension and the local
// mock chat pages only (tests/e2e/mockChat.mjs). Synthetic links, IDs and
// names. Nothing may be typed into a page until the owner's own clicks
// (Initialize, then Start) at the end of the first test.

const ALL_ON = { autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: true };
const chat = (platform: 'chatgpt' | 'perplexity' | 'gemini', id: string) => `${FIXTURE}/mock-chat/${platform}/c/${id}`;
const reset = (scenario: Record<string, unknown> = {}) => fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(scenario) });
const mockLog = async () => ((await (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json()) as { log: { platform: string; id: string; text: string }[] }).log;
/** Messages typed into the given conversations only (the mock server may be shared). */
const sentTo = async (ids: readonly string[]) => (await mockLog()).filter((m) => ids.includes(m.id));
const ok = <T,>(r: Envelope<T>): T => {
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
};

interface ChromeTab {
  id: number;
  url: string;
  groupId: number;
  active: boolean;
}
const chromeTabs = (panel: Page): Promise<ChromeTab[]> => panel.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id!, url: t.url ?? '', groupId: t.groupId, active: t.active })));

function roster(tag: string, px: number, gm: number) {
  const ids = { coordinator: `coord-${tag}-0001`, perplexity: Array.from({ length: px }, (_, i) => `pplx-${tag}-${String(i + 1).padStart(4, '0')}`), gemini: Array.from({ length: gm }, (_, i) => `gem-${tag}-${String(i + 1).padStart(4, '0')}`) };
  const urls = [chat('chatgpt', ids.coordinator), ...ids.perplexity.map((id) => chat('perplexity', id)), ...ids.gemini.map((id) => chat('gemini', id))];
  return { ids: [ids.coordinator, ...ids.perplexity, ...ids.gemini], urls };
}

/** Steps 1 to 5 of the wizard with "paste many", up to the checked review. */
async function walkToReview(panel: Page, name: string, urls: string[]) {
  await panel.getByRole('tab', { name: 'Loop' }).click();
  await panel.getByRole('button', { name: 'Set up a project' }).click();
  await expect(panel.getByTestId('wizard-step-title')).toHaveText('Step 1 of 6: Project');
  await panel.getByLabel('Project name').fill(name);
  await panel.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(panel.getByTestId('wizard-step-title')).toHaveText('Step 2 of 6: Links');
  await panel.getByText('Paste many links at once').click();
  await panel.getByLabel('Links, one per line').fill(urls.join('\n'));
  await panel.getByRole('button', { name: 'Assign links' }).click();
  await expect(panel.getByTestId('wizard-paste-notes')).toContainText('Coordinator set.');
  await panel.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(panel.getByTestId('wizard-step-title')).toHaveText('Step 3 of 6: Master prompt');
  await expect(panel.getByTestId('wizard-prompt-effective')).toBeVisible();
  await panel.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(panel.getByTestId('wizard-step-title')).toHaveText('Step 4 of 6: Drive and register');
  // The mock Drive's synthetic folder (tests/e2e/mockChat.mjs, LOOP_FOLDER): the pool's session check reads it.
  await panel.getByLabel('Google Drive folder (link or ID)').fill('1E2eLoopFolder0001');
  await panel.getByLabel('Master register spreadsheet (link or ID)').fill('fixtureSheet00001');
  await panel.getByLabel('Register sheet name').fill('Register');
  await panel.getByLabel('Register cells').fill('A1:H');
  await panel.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(panel.getByTestId('wizard-step-title')).toHaveText('Step 5 of 6: Review');
  await panel.getByRole('button', { name: 'Check everything' }).click();
  await expect(panel.getByTestId('wizard-tabs-preview')).toBeVisible();
}

test('the setup wizard saves 1 + 4 + 4 locally, links a loop, opens nine grouped background tabs after confirmation, and starts only on the owner’s click', async ({ panel, send }) => {
  test.setTimeout(180_000);
  await reset({ rounds: 1 });
  ok(await send({ type: 'loopTabsSetPrefs', prefs: ALL_ON }));
  const { ids, urls } = roster('wiz', 4, 4);
  panel.on('dialog', (d) => void d.accept());
  const panelTab = (await chromeTabs(panel)).find((t) => t.active)!;

  await walkToReview(panel, 'E2E Wizard Nine', urls);
  await expect(panel.getByTestId('wizard-summary-sessions')).toContainText('1 coordinator + 4 Perplexity + 4 Gemini = 9');
  await expect(panel.getByTestId('roster-preview')).toContainText('8 researchers · 8 added');
  await expect(panel.getByTestId('wizard-tabs-count')).toHaveText('9');
  await expect(panel.getByTestId('wizard-tabs-new')).toHaveText('9');
  await expect(panel.getByTestId('wizard-tabs-group')).toContainText('One tab group');
  await expect(panel.getByTestId('wizard-tabs-background')).toContainText('background');
  await expect(panel.getByTestId('wizard-tabs-threshold')).toContainText('Needed: more than 6 new tabs');
  // The review is planning only.
  expect((await chromeTabs(panel)).filter((t) => urls.includes(t.url))).toHaveLength(0);
  expect(ok(await send<unknown[]>({ type: 'orchList' })).length).toBe(0);

  await panel.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(panel.getByTestId('wizard-step-title')).toHaveText('Step 6 of 6: Save and start');
  await expect(panel.getByTestId('wizard-finish-saved')).toContainText('Saved "E2E Wizard Nine" in this browser (8 researchers');
  await expect(panel.getByTestId('wizard-finish-loop')).toContainText('created and linked');
  await expect(panel.getByTestId('wizard-finish-tabs')).toContainText('8 new tabs wait for your confirmation', { timeout: 30_000 });
  // Only the coordinator opened with the loop's own save; the large batch waits.
  expect((await chromeTabs(panel)).filter((t) => urls.includes(t.url)).map((t) => t.url)).toEqual([urls[0]]);
  await panel.getByTestId('wizard-tabs-confirm').getByRole('button', { name: 'Open 8 tabs' }).click();
  await expect(panel.getByTestId('wizard-finish-tabs')).toContainText('Opened 8, reused 1', { timeout: 60_000 });
  await expect(panel.getByTestId('wizard-tabs-state')).toContainText('9 of 9 session tabs open');

  const tabs = (await chromeTabs(panel)).filter((t) => urls.includes(t.url));
  expect(tabs.map((t) => t.url).sort()).toEqual([...urls].sort());
  // Grouped by project: one group for the nine tabs. In the background: the panel kept focus.
  expect(new Set(tabs.map((t) => t.groupId)).size).toBe(1);
  expect(tabs[0]!.groupId).toBeGreaterThan(-1);
  expect(tabs.some((t) => t.active)).toBe(false);
  expect((await chromeTabs(panel)).find((t) => t.active)?.id).toBe(panelTab.id);
  // Nothing typed; the loop did not start; no Start button while a gate fails.
  expect(await sentTo(ids)).toEqual([]);
  await expect(panel.getByTestId('wizard-start-reasons')).toContainText('not been initialised');
  await expect(panel.getByTestId('wizard-start-authorized')).toHaveCount(0);

  // The owner initialises the loop (one setup message) and accepts the coordinator's configuration.
  const loopId = ok(await send<{ id: string; config: { projectName: string } }[]>({ type: 'loopList' })).find((l) => l.config.projectName === 'E2E Wizard Nine')!.id;
  ok(await send({ type: 'loopDriveConnect' }));
  ok(await send({ type: 'loopInitialize', id: loopId }));
  await expect.poll(async () => !!ok(await send<{ project: { proposed?: unknown } }>({ type: 'loopGet', id: loopId })).project.proposed, { timeout: 30_000 }).toBe(true);
  ok(await send({ type: 'loopConfirmConfig', id: loopId, accept: true }));
  const typed = async () => ok(await send<{ turns: { session: string; kind: string; text: string }[] }>({ type: 'loopGet', id: loopId })).turns;

  // Every gate passes now: Start appears, and still nothing but the setup message was typed.
  await expect
    .poll(
      async () => {
        await panel.getByRole('button', { name: 'Check again' }).click();
        return panel.getByTestId('wizard-start-authorized').count();
      },
      { timeout: 30_000 },
    )
    .toBe(1);
  await panel.waitForTimeout(3_000);
  expect((await typed()).map((t) => `${t.session}:${t.kind}`)).toEqual(['coordinator:init']);

  // The owner's click (confirmed in the dialog) sends "Next" to the coordinator.
  await panel.getByTestId('wizard-start-authorized').click();
  await expect(panel.getByTestId('wizard-finish-start')).toContainText('Research started', { timeout: 30_000 });
  await expect.poll(async () => (await typed()).filter((t) => t.kind === 'next').length, { timeout: 30_000 }).toBe(1);
  expect((await typed()).find((t) => t.kind === 'next')!.session).toBe('coordinator');
  // The page text never shows a conversation link.
  const text = (await panel.locator('body').innerText()) ?? '';
  for (const u of urls) expect(text).not.toContain(u);
});

test('an expanded 1 + 8 + 8 pool: the review and the save both wait for the owner to confirm the large batch', async ({ panel, send }) => {
  test.setTimeout(150_000);
  await reset();
  ok(await send({ type: 'loopTabsSetPrefs', prefs: ALL_ON }));
  const { ids, urls } = roster('wzx', 8, 8);
  await walkToReview(panel, 'E2E Wizard Seventeen', urls);
  await expect(panel.getByTestId('wizard-summary-sessions')).toContainText('1 coordinator + 8 Perplexity + 8 Gemini = 17');
  await expect(panel.getByTestId('wizard-tabs-count')).toHaveText('17');
  await expect(panel.getByTestId('wizard-tabs-new')).toHaveText('17');
  await expect(panel.getByTestId('wizard-tabs-threshold')).toContainText('Needed: more than 6 new tabs');

  await panel.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(panel.getByTestId('wizard-finish-tabs')).toContainText('16 new tabs wait for your confirmation', { timeout: 30_000 });
  const confirm = panel.getByTestId('wizard-tabs-confirm');
  await expect(confirm).toContainText('16 new tabs will be opened');
  await panel.waitForTimeout(1_500);
  expect((await chromeTabs(panel)).filter((t) => urls.includes(t.url))).toHaveLength(1);

  await confirm.getByRole('button', { name: 'Open 16 tabs' }).click();
  await expect(panel.getByTestId('wizard-tabs-state')).toContainText('17 of 17 session tabs open', { timeout: 90_000 });
  const tabs = (await chromeTabs(panel)).filter((t) => urls.includes(t.url));
  expect(tabs).toHaveLength(17);
  expect(new Set(tabs.map((t) => t.groupId)).size).toBe(1);
  expect(tabs.some((t) => t.active)).toBe(false);

  // Opening again reuses every tab.
  await panel.getByRole('button', { name: 'Open sessions' }).click();
  await expect(panel.getByTestId('wizard-finish-tabs')).toContainText('Opened 0, reused 17', { timeout: 30_000 });
  expect((await chromeTabs(panel)).filter((t) => urls.includes(t.url))).toHaveLength(17);
  expect(await sentTo(ids)).toEqual([]);
});
