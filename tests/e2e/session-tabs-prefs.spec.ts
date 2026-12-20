import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Envelope } from '../../src/shared/types/messages';
import { expect, FIXTURE, test } from './fixtures';

// Session tabs (#66) with every owner preference on, through the real
// extension and the local mock chat pages only (tests/e2e/mockChat.mjs).
// The shipped defaults stay conservative: each test turns the preferences on.
//
//   autoOpenOnSave · reuseExistingTabs · groupByProject · restoreMissingTabs ·
//   openInBackground · startAuthorizedResearch
//
// Nothing here may type into a page, send a prompt or start a loop, except
// the owner's own clicks (Initialize, Start) in the start-gate test.

const ALL_ON = { autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: true };
const chat = (platform: 'chatgpt' | 'perplexity' | 'gemini', id: string) => `${FIXTURE}/mock-chat/${platform}/c/${id}`;

const reset = (scenario: Record<string, unknown> = {}) => fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(scenario) });
interface MockLog {
  platform: string;
  id: string;
  text: string;
}
const mockLog = async () => ((await (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json()) as { log: MockLog[] }).log;
/** Messages typed into the given conversations only (the mock server may be shared). */
const sentTo = async (ids: readonly string[]) => (await mockLog()).filter((m) => ids.includes(m.id));

type Send = <T>(msg: Record<string, unknown>) => Promise<Envelope<T>>;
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
/** Every tab, as chrome.tabs sees it (read from the extension page). */
const chromeTabs = (panel: Page): Promise<ChromeTab[]> =>
  panel.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id!, url: t.url ?? '', groupId: t.groupId, active: t.active })));
const tabsOn = (tabs: ChromeTab[], id: string) => tabs.filter((t) => t.url.includes(`/c/${id}`));
/** A tab group's title, read through chrome.tabGroups (the "tabGroups" permission). */
const groupTitle = (panel: Page, groupId: number): Promise<string> => panel.evaluate(async (id) => (await chrome.tabGroups.get(id)).title ?? '', groupId);

interface Pool {
  id: string;
  revision: number;
  researchers: { id: string }[];
}
/** A researcher pool saved through the extension's own message; with `existing`, the same pool saved again. */
async function savePool(send: Send, name: string, coordinator: string, researchers: (readonly ['perplexity' | 'gemini', string])[], existing?: Pool): Promise<Pool> {
  return ok(
    await send<Pool>({
      type: 'orchSave',
      draft: {
        ...(existing && { projectId: existing.id }),
        baseRevision: existing?.revision ?? null,
        name,
        description: '',
        coordinatorUrl: coordinator,
        driveFolder: 'fixtureFolder0001',
        registerSpreadsheetId: 'fixtureSheet00001',
        registerRange: 'Register!A1:H',
        rows: researchers.map(([provider, conversationUrl], i) => ({ ...(existing && { id: existing.researchers[i]!.id }), provider, label: `Synthetic ${provider} ${i}`, conversationUrl, role: '', priority: 50, enabled: true, required: true })),
      },
    }),
  );
}

test.describe('session tabs with every owner preference on', () => {
  test('saving a loop opens its sessions in the background, in one group, reusing a tab the owner already had, and sends nothing', async ({ panel, context, send }) => {
    test.setTimeout(90_000);
    await reset();
    ok(await send({ type: 'loopTabsSetPrefs', prefs: ALL_ON }));
    const ids = { coordinator: 'coord-pref-0001', perplexity: 'pplx-pref-0001', gemini: 'gem-pref-0001' };

    // The owner already has the Perplexity conversation open, with a query and a fragment.
    const own = await context.newPage();
    await own.goto(`${chat('perplexity', ids.perplexity)}?from=owner#latest`);
    await panel.bringToFront();
    const before = await chromeTabs(panel);
    const panelTab = before.find((t) => t.active)!;
    expect(panelTab.url).toContain('/sidepanel/index.html');

    await panel.getByRole('tab', { name: 'Loop' }).click();
    await panel.getByRole('button', { name: 'New loop' }).click();
    await panel.getByLabel('Project name').fill('E2E Prefs Alpha');
    await panel.getByLabel('Coordinator URL').fill(chat('chatgpt', ids.coordinator));
    await panel.getByLabel('Perplexity URL').fill(chat('perplexity', ids.perplexity));
    await panel.getByLabel('Gemini URL').fill(chat('gemini', ids.gemini));
    // The project's own toggle shows the owner's preference.
    await expect(panel.getByRole('checkbox', { name: /Open configured conversations on save/ })).toBeChecked();
    await panel.getByRole('button', { name: 'Create' }).click();

    // 1. Auto-open on save: every configured session has a tab; nothing else was clicked.
    for (const key of ['coordinator', 'perplexity', 'gemini']) await expect(panel.getByTestId(`loop-tab-${key}`)).toContainText('Tab open', { timeout: 30_000 });
    const after = await chromeTabs(panel);
    // 2. Reuse: the owner's tab (other query and fragment) counts as the same conversation; no duplicate.
    expect(tabsOn(after, ids.perplexity)).toHaveLength(1);
    expect(tabsOn(after, ids.perplexity)[0]!.id).toBe(before.find((t) => t.url.includes(ids.perplexity))!.id);
    expect(tabsOn(after, ids.coordinator)).toHaveLength(1);
    expect(tabsOn(after, ids.gemini)).toHaveLength(1);
    // 3. Grouping: the tabs the extension opened share one group, and the owner's own tab on a session's
    // conversation (mapped to the project) joins it too (owner decision 2026-12-19, item 12). It stays the owner's.
    const opened = [...tabsOn(after, ids.coordinator), ...tabsOn(after, ids.gemini)];
    expect(opened[0]!.groupId).toBeGreaterThan(-1);
    expect(opened[1]!.groupId).toBe(opened[0]!.groupId);
    expect(tabsOn(after, ids.perplexity)[0]!.groupId).toBe(opened[0]!.groupId);
    // The group is named after the project (the "tabGroups" permission, owner decision 2026-12-19).
    await expect.poll(() => groupTitle(panel, opened[0]!.groupId)).toBe('E2E Prefs Alpha');
    // 4. Background: the extension page the owner was using is still the active tab.
    expect(after.find((t) => t.active)?.id).toBe(panelTab.id);
    expect(opened.every((t) => !t.active)).toBe(true);

    // Saving again (unchanged) opens nothing new.
    const loops = ok(await send<{ id: string; config: { projectName: string } }[]>({ type: 'loopList' }));
    const loop = loops.find((l) => l.config.projectName === 'E2E Prefs Alpha')!;
    ok(await send({ type: 'loopUpdate', id: loop.id, input: { projectName: 'E2E Prefs Alpha', coordinatorUrl: chat('chatgpt', ids.coordinator), perplexity: { url: chat('perplexity', ids.perplexity) }, gemini: { url: chat('gemini', ids.gemini) } } }));
    const again = await chromeTabs(panel);
    expect(again.length).toBe(after.length);
    expect(new Set(again.map((t) => t.groupId))).toEqual(new Set(after.map((t) => t.groupId)));
    expect(again.find((t) => t.active)?.id).toBe(panelTab.id);

    // Nothing was typed or sent, and the loop did not start.
    expect(await sentTo(Object.values(ids))).toEqual([]);
    await expect(panel.getByTestId('loop-dashboard')).toContainText('Initialize project');
    // The panel only offers Start once every gate passes; it does not here.
    await expect(panel.getByTestId('loop-start-authorized')).toHaveCount(0);
    await expect(panel.getByTestId('loop-start-gate')).toContainText('not been initialised');
  });

  test('saving a linked researcher pool opens every researcher; two projects get two named groups; 1 + 4 + 4 opens directly; above 12 waits for the owner', async ({ panel, send }) => {
    test.setTimeout(180_000);
    await reset();
    ok(await send({ type: 'loopTabsSetPrefs', prefs: ALL_ON }));

    // Project A: a 2 + 2 pool.
    const a = {
      coordinator: chat('chatgpt', 'coord-prefa-0001'),
      researchers: [
        ['perplexity', chat('perplexity', 'pplx-prefa-0001')],
        ['perplexity', chat('perplexity', 'pplx-prefa-0002')],
        ['gemini', chat('gemini', 'gem-prefa-0001')],
        ['gemini', chat('gemini', 'gem-prefa-0002')],
      ] as const,
    };
    const poolA = await savePool(send, 'E2E synthetic pool A', a.coordinator, [...a.researchers]);
    // Creating the loop is a save too: its coordinator opens.
    const loopA = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: 'E2E Pool A', coordinatorUrl: a.coordinator, autoContinue: false } }));
    ok(await send({ type: 'loopLinkRegistry', id: loopA.id, registryProjectId: poolA.id }));
    // Saving the linked pool opens the coordinator (reused) and every researcher by stable ID.
    await savePool(send, 'E2E synthetic pool A', a.coordinator, [...a.researchers], poolA);
    const urlsA = [a.coordinator, ...a.researchers.map(([, u]) => u)];
    await expect.poll(async () => (await chromeTabs(panel)).filter((t) => urlsA.includes(t.url)).length, { timeout: 30_000 }).toBe(5);

    // Project B: 1 coordinator + 4 Perplexity + 4 Gemini.
    const b = {
      coordinator: chat('chatgpt', 'coord-prefb-0001'),
      researchers: [
        ...[1, 2, 3, 4].map((i) => ['perplexity', chat('perplexity', `pplx-prefb-000${i}`)] as const),
        ...[1, 2, 3, 4].map((i) => ['gemini', chat('gemini', `gem-prefb-000${i}`)] as const),
      ],
    };
    const poolB = await savePool(send, 'E2E synthetic pool B', b.coordinator, b.researchers);
    const loopB = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: 'E2E Pool B', coordinatorUrl: b.coordinator, autoContinue: false } }));
    ok(await send({ type: 'loopLinkRegistry', id: loopB.id, registryProjectId: poolB.id }));
    await savePool(send, 'E2E synthetic pool B', b.coordinator, b.researchers, poolB);
    const urlsB = [b.coordinator, ...b.researchers.map(([, u]) => u)];

    // 8 more tabs is within the confirmation threshold (12, owner decision 2026-12-19): the save opens them directly.
    await expect.poll(async () => (await chromeTabs(panel)).filter((t) => urlsB.includes(t.url)).length, { timeout: 60_000 }).toBe(9);
    await panel.getByRole('tab', { name: 'Loop' }).click();
    await panel.getByRole('button', { name: /E2E Pool B/ }).click();
    await expect(panel.getByTestId('loop-session-tabs')).toBeVisible();
    await expect(panel.getByTestId('loop-tabs-notice')).toHaveCount(0);

    const tabs = await chromeTabs(panel);
    const groupsA = new Set(tabs.filter((t) => urlsA.includes(t.url)).map((t) => t.groupId));
    const groupsB = new Set(tabs.filter((t) => urlsB.includes(t.url)).map((t) => t.groupId));
    expect(tabs.filter((t) => urlsB.includes(t.url))).toHaveLength(9);
    expect(groupsA.size).toBe(1);
    expect(groupsB.size).toBe(1);
    expect([...groupsA][0]).toBeGreaterThan(-1);
    expect([...groupsB][0]).toBeGreaterThan(-1);
    expect([...groupsA][0]).not.toBe([...groupsB][0]);
    // Each group carries its loop's display name, never a conversation link.
    await expect.poll(() => groupTitle(panel, [...groupsA][0]!)).toBe('E2E Pool A');
    await expect.poll(() => groupTitle(panel, [...groupsB][0]!)).toBe('E2E Pool B');
    // Background: none of the session tabs took focus.
    expect(tabs.filter((t) => [...urlsA, ...urlsB].includes(t.url)).some((t) => t.active)).toBe(false);

    // Saving pool B again opens nothing new.
    const current = ok(await send<Pool[]>({ type: 'orchList' })).find((p) => p.id === poolB.id)!;
    await savePool(send, 'E2E synthetic pool B', b.coordinator, b.researchers, current);
    await panel.waitForTimeout(2_000);
    expect((await chromeTabs(panel)).length).toBe(tabs.length);

    // Project C: 1 coordinator + 7 Perplexity + 6 Gemini. 13 new tabs is above the threshold:
    // an automatic open never confirms itself.
    const c = {
      coordinator: chat('chatgpt', 'coord-prefc-0001'),
      researchers: [
        ...[1, 2, 3, 4, 5, 6, 7].map((i) => ['perplexity', chat('perplexity', `pplx-prefc-000${i}`)] as const),
        ...[1, 2, 3, 4, 5, 6].map((i) => ['gemini', chat('gemini', `gem-prefc-000${i}`)] as const),
      ],
    };
    const poolC = await savePool(send, 'E2E synthetic pool C', c.coordinator, c.researchers);
    const loopC = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: 'E2E Pool C', coordinatorUrl: c.coordinator, autoContinue: false } }));
    ok(await send({ type: 'loopLinkRegistry', id: loopC.id, registryProjectId: poolC.id }));
    await savePool(send, 'E2E synthetic pool C', c.coordinator, c.researchers, poolC);
    const urlsC = [c.coordinator, ...c.researchers.map(([, u]) => u)];
    await panel.getByRole('button', { name: /E2E Pool C/ }).click();
    await expect(panel.getByTestId('loop-tabs-notice')).toContainText('13 new tabs would be opened', { timeout: 30_000 });
    expect((await chromeTabs(panel)).filter((t) => urlsC.includes(t.url))).toHaveLength(1);

    // The owner reviews the preview and confirms.
    const card = panel.getByTestId('loop-session-tabs');
    await card.getByRole('button', { name: 'Open sessions', exact: true }).click();
    await expect(panel.getByTestId('loop-tabs-preview')).toContainText('13 new tab(s) will be opened');
    await panel.getByRole('button', { name: 'Open 13 tabs' }).click();
    await expect(panel.getByTestId('loop-tabs-result')).toContainText('Opened 13, reused 1', { timeout: 90_000 });
    await expect(panel.getByTestId('loop-tabs-notice')).toHaveCount(0);
    const tabsC = (await chromeTabs(panel)).filter((t) => urlsC.includes(t.url));
    expect(tabsC).toHaveLength(14);
    const opensC = tabsC.filter((t) => t.url !== c.coordinator);
    expect(new Set(opensC.map((t) => t.groupId)).size).toBe(1);
    await expect.poll(() => groupTitle(panel, opensC[0]!.groupId)).toBe('E2E Pool C');

    const ids = [...urlsA, ...urlsB, ...urlsC].map((u) => u.split('/c/')[1]!);
    expect(await sentTo(ids)).toEqual([]);
    for (const id of [loopA.id, loopB.id, loopC.id]) expect(ok(await send<{ project: { status: string } }>({ type: 'loopGet', id })).project.status).toBe('draft');
  });

  test('Start authorized research appears only once every gate passes and starts only on the owner’s click', async ({ panel, send }) => {
    test.setTimeout(150_000);
    await reset({ rounds: 1 });
    ok(await send({ type: 'loopTabsSetPrefs', prefs: ALL_ON }));
    const coordinator = chat('chatgpt', 'coord-e2e-0001');
    const ids = ['coord-e2e-0001', 'pplx-e2e-0001', 'gem-e2e-0001'];
    panel.on('dialog', (d) => void d.accept());

    await panel.getByRole('tab', { name: 'Loop' }).click();
    await panel.getByRole('button', { name: 'New loop' }).click();
    await panel.getByLabel('Project name').fill('E2E Prefs Start');
    await panel.getByLabel('Coordinator URL').fill(coordinator);
    // This test covers the structured protocol's setup message (exact mode is the default for new projects).
    await panel.getByLabel('Coordinator protocol').selectOption('structured');
    await panel.getByText('Continue automatically', { exact: true }).click();
    await expect(panel.getByRole('checkbox', { name: /Continue automatically/ })).not.toBeChecked();
    await panel.getByRole('button', { name: 'Create' }).click();
    const dash = panel.getByTestId('loop-dashboard');
    await expect(panel.getByTestId('loop-tab-coordinator')).toContainText('Tab open', { timeout: 30_000 });
    await expect(panel.getByTestId('loop-start-gate')).toContainText('not been initialised');
    await expect(panel.getByTestId('loop-start-authorized')).toHaveCount(0);

    await dash.getByRole('button', { name: 'Connect Google Drive' }).click();
    await expect(panel.getByTestId('loop-drive')).toContainText('Connected');
    // The owner initialises (one setup message) and accepts the coordinator's configuration.
    await dash.getByRole('button', { name: 'Initialize project' }).click();
    const proposed = panel.getByTestId('loop-proposed');
    await expect(proposed).toBeVisible({ timeout: 20_000 });
    await expect(panel.getByTestId('loop-start-authorized')).toHaveCount(0);
    await proposed.getByRole('button', { name: 'Use this configuration' }).click();
    await expect(dash.getByRole('button', { name: 'Start research loop' })).toBeVisible({ timeout: 30_000 });

    // Ready, but the new sessions have no session tab yet: the gate says so.
    await expect(panel.getByTestId('loop-start-gate')).toContainText('open the session tab first', { timeout: 15_000 });
    await expect(panel.getByTestId('loop-start-authorized')).toHaveCount(0);
    await panel.getByTestId('loop-session-tabs').getByRole('button', { name: 'Open sessions', exact: true }).click();
    await expect(panel.getByTestId('loop-tabs-result')).toContainText('Opened', { timeout: 30_000 });
    const start = panel.getByTestId('loop-start-authorized');
    await expect(start).toBeVisible({ timeout: 15_000 });

    // Every gate passes, yet nothing starts by itself: the loop's own record of every message it
    // typed holds only the setup message. (The record, not the mock server's log, which other test
    // runs sharing the server can write to: these mock conversations are the research-loop spec's.)
    const loopId = ok(await send<{ id: string; config: { projectName: string } }[]>({ type: 'loopList' })).find((l) => l.config.projectName === 'E2E Prefs Start')!.id;
    const typed = async () => ok(await send<{ turns: { session: string; kind: string; text: string }[] }>({ type: 'loopGet', id: loopId })).turns;
    await panel.waitForTimeout(4_000);
    expect((await typed()).map((t) => `${t.session}:${t.kind}`)).toEqual(['coordinator:init']);
    expect(ok(await send<{ project: { status: string; phase: string } }>({ type: 'loopGet', id: loopId })).project).toMatchObject({ status: 'awaiting_user', phase: 'ready' });

    // The owner clicks Start (and confirms): only now does "Next" reach the coordinator.
    await start.click();
    await expect.poll(async () => (await typed()).filter((t) => t.kind === 'next').length, { timeout: 30_000 }).toBe(1);
    const next = (await typed()).find((t) => t.kind === 'next')!;
    expect(next.session).toBe('coordinator');
    expect(next.text).toMatch(/(^|\n)Next\n/);
    // The mock page received exactly that message (identified by its nonce line).
    const nonce = next.text.trim().split('\n').pop()!;
    expect(nonce).toMatch(/^\[bia nonce n-[a-z0-9]+\]$/);
    await expect.poll(async () => (await sentTo(ids)).some((m) => m.platform === 'chatgpt' && m.text.includes(nonce)), { timeout: 30_000 }).toBe(true);
    await expect(start).toHaveCount(0);
  });
});

// 5. Restore after a browser restart: the same profile is closed and launched
// again. The first launch lets Chrome restore its previous tabs (session
// restore), the second one does not.
test('after a browser restart, missing session tabs are restored without duplicates; a batch above 12 waits for the owner', async () => {
  test.setTimeout(180_000);
  await reset();
  const ext = resolve(import.meta.dirname, '../../dist-e2e');
  const dir = mkdtempSync(join(tmpdir(), 'bia-e2e-restart-'));
  /** Chrome's own "On startup" setting: 1 = continue where you left off, 5 = new tab page. */
  const restoreOnStartup = (value: 1 | 5) => {
    const file = join(dir, 'Default', 'Preferences');
    const prefs = JSON.parse(readFileSync(file, 'utf8')) as { session?: Record<string, unknown> };
    prefs.session = { ...prefs.session, restore_on_startup: value };
    writeFileSync(file, JSON.stringify(prefs));
  };
  const launch = async (): Promise<{ ctx: BrowserContext; panel: Page; send: Send }> => {
    const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
    let [sw] = ctx.serviceWorkers();
    sw ??= await ctx.waitForEvent('serviceworker');
    const panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/index.html`);
    return { ctx, panel, send: (m) => panel.evaluate((x) => chrome.runtime.sendMessage(x), m) };
  };
  const ids = { coordinator: 'coord-rst-0001', perplexity: 'pplx-rst-0001', gemini: 'gem-rst-0001' };
  const urls = [chat('chatgpt', ids.coordinator), chat('perplexity', ids.perplexity), chat('gemini', ids.gemini)];

  // Before: three session tabs opened on save; the owner closes the Perplexity one.
  let { ctx, panel, send } = await launch();
  ok(await send({ type: 'loopTabsSetPrefs', prefs: ALL_ON }));
  const loop = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: 'E2E Restart', coordinatorUrl: urls[0], perplexity: { url: urls[1] }, gemini: { url: urls[2] }, autoContinue: false } }));
  expect((await chromeTabs(panel)).filter((t) => urls.includes(t.url))).toHaveLength(3);
  await ctx.pages().find((p) => p.url() === urls[1])!.close();
  await expect.poll(async () => ok(await send<{ rows: { sessionId: string; state: string }[] }>({ type: 'loopTabsStatus', projectId: loop.id })).rows.find((r) => r.sessionId === 'perplexity')?.state).toBe('missing');
  // Closing a tab does not reopen it before a restart.
  await panel.waitForTimeout(1_000);
  expect((await chromeTabs(panel)).filter((t) => urls.includes(t.url))).toHaveLength(2);
  await ctx.close();

  // Restart 1: Chrome restores the coordinator and Gemini tabs; the extension adopts them and reopens Perplexity.
  restoreOnStartup(1);
  ({ ctx, panel, send } = await launch());
  await expect.poll(async () => (await chromeTabs(panel)).filter((t) => urls.includes(t.url)).length, { timeout: 30_000 }).toBe(3);
  await panel.waitForTimeout(2_000);
  let tabs = await chromeTabs(panel);
  for (const u of urls) expect(tabs.filter((t) => t.url === u)).toHaveLength(1);
  expect(tabs.filter((t) => urls.includes(t.url)).some((t) => t.active)).toBe(false);
  const status = ok(await send<{ rows: { state: string }[]; gate: { allowed: boolean } }>({ type: 'loopTabsStatus', projectId: loop.id }));
  expect(status.rows.map((r) => r.state)).toEqual(['open', 'open', 'open']);
  // Restoring never starts research.
  expect(status.gate.allowed).toBe(false);
  expect(ok(await send<{ project: { status: string } }>({ type: 'loopGet', id: loop.id })).project.status).toBe('draft');

  // A 1 + 4 + 4 pool, opened by the owner (confirmed), so 12 session tabs in all.
  const coordinator = chat('chatgpt', 'coord-rstb-0001');
  const researchers = [...[1, 2, 3, 4].map((i) => ['perplexity', chat('perplexity', `pplx-rstb-000${i}`)] as const), ...[1, 2, 3, 4].map((i) => ['gemini', chat('gemini', `gem-rstb-000${i}`)] as const)];
  const pool = await savePool(send, 'E2E synthetic restart pool', coordinator, researchers);
  const big = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: 'E2E Restart Pool', coordinatorUrl: coordinator, autoContinue: false } }));
  ok(await send({ type: 'loopLinkRegistry', id: big.id, registryProjectId: pool.id }));
  const opened = ok(await send<{ opened: number; reused: number }>({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: big.id }, confirmed: true }));
  expect(opened).toMatchObject({ opened: 8, reused: 1 });
  // One more loop, opened on save: 13 session tabs in all.
  const extra = chat('chatgpt', 'coord-rstc-0001');
  ok(await send({ type: 'loopCreate', input: { projectName: 'E2E Restart Extra', coordinatorUrl: extra, autoContinue: false } }));
  const all = [...urls, coordinator, ...researchers.map(([, u]) => u), extra];
  await expect.poll(async () => (await chromeTabs(panel)).filter((t) => all.includes(t.url)).length, { timeout: 30_000 }).toBe(13);
  await ctx.close();

  // Restart 2: Chrome restores nothing. 13 missing tabs are above the threshold (12): nothing opens until the owner confirms.
  restoreOnStartup(5);
  ({ ctx, panel, send } = await launch());
  // The restore runs a few seconds after start-up (so Chrome's own restored tabs are adopted first).
  await expect
    .poll(async () => ok(await send<{ notice?: { text: string } }>({ type: 'loopTabsStatus', projectId: big.id })).notice?.text ?? '', { timeout: 30_000 })
    .toContain('13 new tabs would be opened');
  await panel.reload();
  await panel.getByRole('tab', { name: 'Loop' }).click();
  await panel.getByRole('button', { name: /E2E Restart Pool/ }).click();
  await expect(panel.getByTestId('loop-tabs-notice')).toContainText('After the browser restarted: 13 new tabs would be opened', { timeout: 30_000 });
  tabs = await chromeTabs(panel);
  expect(tabs.filter((t) => all.includes(t.url))).toHaveLength(0);
  await expect(panel.getByTestId('loop-tab-coordinator')).toContainText('No tab');

  await panel.getByTestId('loop-session-tabs').getByRole('button', { name: "Open all projects' sessions" }).click();
  await panel.getByRole('button', { name: 'Open 13 tabs' }).click();
  await expect(panel.getByTestId('loop-tabs-result')).toContainText('Opened 13, reused 0', { timeout: 90_000 });
  await expect(panel.getByTestId('loop-tabs-notice')).toHaveCount(0);
  expect((await chromeTabs(panel)).filter((t) => all.includes(t.url))).toHaveLength(13);

  // Nothing was typed into any of them.
  expect(await sentTo(all.map((u) => u.split('/c/')[1]!))).toEqual([]);
  await ctx.close();
});
