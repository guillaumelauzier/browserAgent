import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Envelope } from '../../src/shared/types/messages';
import { expect, FIXTURE, test } from './fixtures';

// Project tab groups (#66 follow-up, owner decisions 2026-12-19) through the
// real extension and real Chrome tab groups (chrome.tabGroups, read from the
// extension page): grouping is on by default, each project's group is named
// after it and coloured, the owner recolours and collapses it, the session
// tabs the owner already had join the group, unrelated tabs never move, and
// closing a project's group closes only the tabs BrowserAgent opened. Only
// the local mock chat pages (tests/e2e/mockChat.mjs) are used; nothing is sent.

const chat = (platform: 'chatgpt' | 'perplexity' | 'gemini', id: string) => `${FIXTURE}/mock-chat/${platform}/c/${id}`;
const reset = () => fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const mockLog = async () => ((await (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json()) as { log: { id: string }[] }).log;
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
}
const chromeTabs = (panel: Page): Promise<ChromeTab[]> => panel.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id!, url: t.url ?? '', groupId: t.groupId })));
interface ChromeGroup {
  id: number;
  title: string;
  color: string;
  collapsed: boolean;
}
const chromeGroup = (panel: Page, id: number): Promise<ChromeGroup> =>
  panel.evaluate(async (gid) => {
    const g = await chrome.tabGroups.get(gid);
    return { id: g.id, title: g.title ?? '', color: g.color, collapsed: g.collapsed };
  }, id);
const groupsTitled = (panel: Page, title: string): Promise<ChromeGroup[]> =>
  panel.evaluate(async (t) => (await chrome.tabGroups.query({})).filter((g) => g.title === t).map((g) => ({ id: g.id, title: g.title ?? '', color: g.color, collapsed: g.collapsed })), title);
interface GroupView {
  projectId: string;
  title: string;
  color: string;
  colorSource: string;
  collapsed: boolean;
  groupId?: number;
  tabs: number;
}

test('project tab groups: on by default, named and coloured per project, recoloured and collapsed by the owner, mapped tabs joined, closed without touching the owner’s tabs', async ({ panel, context, send }) => {
  test.setTimeout(150_000);
  await reset();
  // A fresh install groups by project (owner decision 2026-12-19); nothing else is turned on here.
  expect(ok(await send<{ groupByProject: boolean; autoOpenOnSave: boolean }>({ type: 'loopTabsPrefs' }))).toMatchObject({ groupByProject: true, autoOpenOnSave: false });

  const ids = { coordinator: 'coord-grp-0001', perplexity: 'pplx-grp-0001', gemini: 'gem-grp-0001', b: 'coord-grpb-0001' };
  // The owner already has the Perplexity conversation open, and an unrelated page.
  const own = await context.newPage();
  await own.goto(chat('perplexity', ids.perplexity));
  const other = await context.newPage();
  await other.goto(`${FIXTURE}/index.html`);
  await panel.bringToFront();

  const a = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: 'Project A', coordinatorUrl: chat('chatgpt', ids.coordinator), perplexity: { url: chat('perplexity', ids.perplexity) }, gemini: { url: chat('gemini', ids.gemini) }, autoContinue: false } }));
  expect(ok(await send<{ opened: number; reused: number }>({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: a.id } }))).toMatchObject({ opened: 2, reused: 1 });
  const b = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: 'Project B', coordinatorUrl: chat('chatgpt', ids.b), autoContinue: false } }));
  ok(await send({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: b.id } }));

  const urlsA = [chat('chatgpt', ids.coordinator), chat('perplexity', ids.perplexity), chat('gemini', ids.gemini)];
  let tabs = await chromeTabs(panel);
  const tabsA = tabs.filter((t) => urlsA.includes(t.url));
  expect(tabsA).toHaveLength(3);
  // The owner's own tab on a session's conversation joined the project's group (item 12)…
  expect(new Set(tabsA.map((t) => t.groupId)).size).toBe(1);
  const gA = tabsA[0]!.groupId;
  expect(gA).toBeGreaterThan(-1);
  // …the unrelated page did not.
  expect(tabs.find((t) => t.url.endsWith('/index.html'))!.groupId).toBe(-1);
  const gB = tabs.find((t) => t.url === chat('chatgpt', ids.b))!.groupId;
  expect(gB).toBeGreaterThan(-1);
  expect(gB).not.toBe(gA);
  // Named after the project, a distinct automatic colour each, expanded.
  await expect.poll(async () => (await chromeGroup(panel, gA)).title).toBe('Project A');
  const [groupA, groupB] = [await chromeGroup(panel, gA), await chromeGroup(panel, gB)];
  expect(groupA.collapsed).toBe(false);
  expect(groupB.title).toBe('Project B');
  expect(groupA.color).not.toBe(groupB.color);
  const view = ok(await send<GroupView[]>({ type: 'loopTabsGroups' }));
  expect(view.find((g) => g.projectId === a.id)).toMatchObject({ title: 'Project A', color: groupA.color, colorSource: 'auto', groupId: gA, tabs: 3 });

  // The owner recolours and collapses Project A from the extension: Chrome shows it.
  ok(await send({ type: 'loopTabsGroupStyle', projectId: a.id, color: 'purple' }));
  await expect.poll(async () => (await chromeGroup(panel, gA)).color).toBe('purple');
  ok(await send({ type: 'loopTabsGroupStyle', projectId: a.id, collapsed: true }));
  await expect.poll(async () => (await chromeGroup(panel, gA)).collapsed).toBe(true);
  ok(await send({ type: 'loopTabsGroupStyle', projectId: a.id, collapsed: false }));
  await expect.poll(async () => (await chromeGroup(panel, gA)).collapsed).toBe(false);
  // A recolour made in Chrome itself is kept as the owner's choice.
  await panel.evaluate(async (gid) => void (await chrome.tabGroups.update(gid, { color: 'cyan' })), gB);
  await expect.poll(async () => ok(await send<GroupView[]>({ type: 'loopTabsGroups' })).find((g) => g.projectId === b.id)).toMatchObject({ color: 'cyan', colorSource: 'owner' });

  // Close Project A's group from the tab control centre: the dialog lists the tabs first.
  await panel.getByRole('tab', { name: 'Loop' }).click();
  await panel.getByRole('button', { name: 'Tab control centre' }).click();
  await expect(panel.getByTestId('tab-groups')).toBeVisible({ timeout: 15_000 });
  await panel.getByTestId(`tab-group-close-${a.id}`).click();
  const dialog = panel.getByTestId('tab-group-close-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('li')).toHaveCount(3);
  await expect(dialog).toContainText('your tab: ungrouped, stays open');
  await expect(dialog.getByText('opened by BrowserAgent: closed')).toHaveCount(2);
  // Nothing changed before the owner confirms.
  expect((await chromeTabs(panel)).filter((t) => urlsA.includes(t.url))).toHaveLength(3);
  await panel.getByTestId('tab-group-close-confirm').click();
  await expect(panel.getByTestId('tab-centre-notice')).toContainText('closed 2 tab(s), ungrouped 1', { timeout: 30_000 });

  tabs = await chromeTabs(panel);
  // Only the owner's tab is left of Project A, open and ungrouped; the unrelated page and Project B are untouched.
  expect(tabs.filter((t) => urlsA.includes(t.url)).map((t) => [t.url, t.groupId])).toEqual([[chat('perplexity', ids.perplexity), -1]]);
  expect(tabs.find((t) => t.url.endsWith('/index.html'))!.groupId).toBe(-1);
  expect(tabs.find((t) => t.url === chat('chatgpt', ids.b))!.groupId).toBe(gB);
  expect(await groupsTitled(panel, 'Project A')).toEqual([]);
  // A draft loop is not paused; nothing was typed anywhere.
  expect(ok(await send<{ project: { status: string } }>({ type: 'loopGet', id: a.id })).project.status).toBe('draft');
  expect(await sentTo(Object.values(ids))).toEqual([]);
});

// Item 85: after a browser restart Chrome restores the tab group with a new id;
// the extension adopts it (title + the project's own tabs) instead of creating
// a second group, and the owner's colour is kept. Same pattern as the restart
// test in session-tabs-prefs.spec.ts (one profile, closed and launched again).
test('after a browser restart the project group is found again: one group, its tabs, the owner’s colour', async () => {
  test.setTimeout(150_000);
  await reset();
  const ext = resolve(import.meta.dirname, '../../dist-e2e');
  const dir = mkdtempSync(join(tmpdir(), 'bia-e2e-groups-restart-'));
  const restoreOnStartup = () => {
    const file = join(dir, 'Default', 'Preferences');
    const prefs = JSON.parse(readFileSync(file, 'utf8')) as { session?: Record<string, unknown> };
    prefs.session = { ...prefs.session, restore_on_startup: 1 };
    writeFileSync(file, JSON.stringify(prefs));
  };
  let activeContext: BrowserContext | undefined;
  const launch = async (restore = false): Promise<{ ctx: BrowserContext; panel: Page; send: Send }> => {
    // On relaunch ask Chromium itself to restore the previous session. Do
    // not let Playwright's implicit about:blank startup URL compete with
    // native session restore (the macOS QA run timed out twice at this gate).
    // Relaunch does not seed the expected project tabs; Chromium must restore them.
    const ctx = await chromium.launchPersistentContext(dir, {
      channel: 'chromium',
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, ...(restore ? ['--restore-last-session'] : [])],
      ...(restore ? { ignoreDefaultArgs: ['about:blank'] } : {}),
    });
    activeContext = ctx;
    let [sw] = ctx.serviceWorkers();
    sw ??= await ctx.waitForEvent('serviceworker');
    const panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/index.html`);
    return { ctx, panel, send: (m) => panel.evaluate((x) => chrome.runtime.sendMessage(x), m) };
  };
  const urls = [chat('chatgpt', 'coord-grst-0001'), chat('perplexity', 'pplx-grst-0001'), chat('gemini', 'gem-grst-0001')];

  try {
    let { ctx, panel, send } = await launch();
    const loop = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: 'Project R', coordinatorUrl: urls[0], perplexity: { url: urls[1] }, gemini: { url: urls[2] }, autoContinue: false } }));
    expect(ok(await send<{ opened: number }>({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: loop.id } })).opened).toBe(3);
    ok(await send({ type: 'loopTabsGroupStyle', projectId: loop.id, color: 'orange' }));
    // Ensure all real mock pages were committed and loaded before quitting:
    // a tab whose URL is only pending may not be in Chrome's saved session.
    await expect.poll(() => ctx.pages().filter((page) => urls.includes(page.url())).length, { timeout: 30_000 }).toBe(3);
    await Promise.all(ctx.pages().filter((page) => urls.includes(page.url())).map((page) => page.waitForLoadState('load')));
    const before = (await chromeTabs(panel)).filter((t) => urls.includes(t.url));
    expect(before).toHaveLength(3);
    expect(new Set(before.map((t) => t.groupId)).size).toBe(1);
    const oldGroup = before[0]!.groupId;
    expect(oldGroup).toBeGreaterThan(-1);
    await expect.poll(async () => (await chromeGroup(panel, oldGroup)).color).toBe('orange');
    await expect.poll(async () => (await chromeGroup(panel, oldGroup)).title).toBe('Project R');
    await ctx.close();
    activeContext = undefined;

    restoreOnStartup();
    ({ ctx, panel, send } = await launch(true));
    await expect.poll(async () => (await chromeTabs(panel)).filter((t) => urls.includes(t.url)).length, { timeout: 30_000 }).toBe(3);
    // Chrome's session restore brought the group back with a new id (observed in automated Chromium).
    const restored = await groupsTitled(panel, 'Project R');
    expect(restored).toHaveLength(1);
    expect(restored[0]!.id).not.toBe(oldGroup);
    // The restore runs a few seconds after start-up; then the group list reconciles too.
    await expect
      .poll(
        async () => {
          const g = ok(await send<GroupView[]>({ type: 'loopTabsGroups' })).find((x) => x.projectId === loop.id);
          const tabs = (await chromeTabs(panel)).filter((t) => urls.includes(t.url));
          return g?.groupId !== undefined && tabs.every((t) => t.groupId === g.groupId) ? g.tabs : -1;
        },
        { timeout: 30_000 },
      )
      .toBe(3);
    const groups = await groupsTitled(panel, 'Project R');
    // Exactly one group for the project, holding its three tabs, in the owner's colour.
    expect(groups).toHaveLength(1);
    expect(groups[0]!.color).toBe('orange');
    const view = ok(await send<GroupView[]>({ type: 'loopTabsGroups' })).find((x) => x.projectId === loop.id)!;
    expect(view.groupId).toBe(groups[0]!.id);
    // Adopted, not re-created: it is the group Chrome restored.
    expect(view.groupId).toBe(restored[0]!.id);
    // No tab was reopened or duplicated, and nothing was sent.
    expect((await chromeTabs(panel)).filter((t) => urls.includes(t.url))).toHaveLength(3);
    expect(await sentTo(urls.map((u) => u.split('/c/')[1]!))).toEqual([]);
  } finally {
    // A failed assertion must still close its isolated Chromium and profile.
    await activeContext?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
