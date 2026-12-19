/**
 * Project tab groups (#66 follow-up, owner decisions 2026-12-19): appearance,
 * identity across restarts, moving mapped tabs, closing a group, opening many
 * projects in staggered batches, through the session tab service, the
 * loopTabs* routes and the loop engine, against a fake Chrome that models
 * tabs AND tab groups (ids change on restart, empty groups disappear).
 * Synthetic names and URLs only; nothing reaches a network.
 */
import { describe, expect, it } from 'vitest';
import { routeLoop } from '../../src/background/loopRoutes';
import type { LiveTabGroup, TabGroupColor } from '../../src/research/loop/projectTabGroups';
import { loopSessionTabProjects, SessionTabService, type SessionTabServiceDeps, type TabGroupsPort } from '../../src/research/loop/sessionTabs';
import { MAX_SESSION_TABS_PER_OPEN, type ConfiguredSessionTab, type SessionTabProject } from '../../src/research/loop/SessionTabPlan';
import type { UiRequest, UiResponseMap } from '../../src/shared/types/messages';
import type { TabInfo } from '../../src/shared/types/results';
import { COORD, FOLDER, GEM, PPLX } from './loopFakes';
import { setup, until } from './loopHarness';
import { MemoryArea } from './sessionTabFakes';

/** Chrome's tabs and tab groups, in memory. */
class FakeChrome {
  private nextTab = 1;
  private nextGroup = 100;
  readonly tabs = new Map<number, { url: string; title: string; groupId: number }>();
  readonly groups = new Map<number, { title: string; color: TabGroupColor; collapsed: boolean }>();
  readonly ops: string[] = [];
  private removed: ((id: number) => void)[] = [];
  private updated: ((id: number) => void)[] = [];

  /** A tab the owner opened themselves (optionally inside one of their own groups). */
  userOpen(url: string, groupId = -1): number {
    const id = this.nextTab++;
    this.tabs.set(id, { url, title: `Owner tab ${id}`, groupId });
    return id;
  }
  /** The owner makes a group of their own. */
  userGroup(tabIds: number[], title: string): number {
    const gid = this.nextGroup++;
    this.groups.set(gid, { title, color: 'grey', collapsed: false });
    for (const t of tabIds) this.tabs.get(t)!.groupId = gid;
    return gid;
  }
  groupOfTab(tabId: number): number {
    return this.tabs.get(tabId)?.groupId ?? -1;
  }
  tabsIn(gid: number): number[] {
    return [...this.tabs].filter(([, t]) => t.groupId === gid).map(([id]) => id);
  }
  /**
   * A browser restart with session restore: every tab and group comes back
   * with a NEW id; titles, colours, collapsed state and membership are kept.
   * The service worker was asleep: no events.
   */
  restart(opts: { restoreGroups?: boolean } = {}): void {
    const tabs = [...this.tabs.values()];
    const groups = new Map(this.groups);
    this.tabs.clear();
    this.groups.clear();
    this.nextTab += 100;
    this.nextGroup += 100;
    const remap = new Map<number, number>();
    if (opts.restoreGroups !== false) {
      for (const [old, g] of groups) {
        const id = this.nextGroup++;
        remap.set(old, id);
        this.groups.set(id, { ...g });
      }
    }
    for (const t of tabs) this.tabs.set(this.nextTab++, { ...t, groupId: remap.get(t.groupId) ?? -1 });
  }
  private dropEmpty(): void {
    for (const gid of [...this.groups.keys()]) {
      if (this.tabsIn(gid).length) continue;
      this.groups.delete(gid);
      for (const l of this.removed) l(gid);
    }
  }
  private info(id: number): TabInfo {
    const t = this.tabs.get(id);
    if (!t) throw new Error('TAB_NOT_FOUND');
    return { id, windowId: 1, url: t.url, title: t.title, active: false, status: 'complete', agentControlled: false };
  }
  tabsPort(): SessionTabServiceDeps['tabs'] {
    return {
      get: async (id) => this.info(id),
      list: async () => [...this.tabs.keys()].map((id) => this.info(id)),
      open: async (url) => {
        const id = this.nextTab++;
        this.ops.push('open');
        this.tabs.set(id, { url, title: `Session tab ${id}`, groupId: -1 });
        return this.info(id);
      },
      close: async (id) => {
        this.ops.push(`close:${id}`);
        this.tabs.delete(id);
        this.dropEmpty();
      },
      activate: async (id) => this.info(id),
    };
  }
  private live(gid: number): LiveTabGroup | undefined {
    const g = this.groups.get(gid);
    return g && { id: gid, title: g.title, color: g.color, collapsed: g.collapsed, tabIds: this.tabsIn(gid) };
  }
  groupsPort(): Required<TabGroupsPort> {
    return {
      group: async (tabIds, groupId) => {
        let gid = groupId;
        if (gid === undefined) {
          gid = this.nextGroup++;
          // Chrome picks a colour of its own for a new group.
          this.groups.set(gid, { title: '', color: 'grey', collapsed: false });
          this.ops.push(`create-group:${gid}`);
        } else if (!this.groups.has(gid)) throw new Error(`No group with id: ${gid}.`);
        for (const t of tabIds) this.tabs.get(t)!.groupId = gid;
        this.ops.push(`group:${tabIds.join(',')}->${gid}`);
        this.dropEmpty();
        return gid;
      },
      title: async (gid, title) => void (this.groups.get(gid)!.title = title),
      exists: async (gid) => this.groups.has(gid),
      get: async (gid) => this.live(gid),
      query: async ({ title }) => [...this.groups.keys()].map((gid) => this.live(gid)!).filter((g) => g.title === title),
      update: async (gid, props) => {
        const g = this.groups.get(gid);
        if (!g) throw new Error('No group');
        Object.assign(g, props);
        for (const l of this.updated) l(gid);
      },
      ungroup: async (tabIds) => {
        for (const t of tabIds) this.tabs.get(t)!.groupId = -1;
        this.ops.push(`ungroup:${tabIds.join(',')}`);
        this.dropEmpty();
      },
      groupOf: async (tabId) => {
        const g = this.groupOfTab(tabId);
        return g >= 0 ? g : undefined;
      },
      onRemoved: (l) => void this.removed.push(l),
      onUpdated: (l) => void this.updated.push(l),
    };
  }
  /** The owner recolours a group in Chrome's own menu. */
  ownerRecolour(gid: number, color: TabGroupColor): void {
    this.groups.get(gid)!.color = color;
    for (const l of this.updated) l(gid);
  }
}

const sess = (projectId: string, sessionId: string, platform: ConfiguredSessionTab['platform'], url: string): ConfiguredSessionTab => ({ projectId, sessionId, platform, url, enabled: true, role: sessionId === 'coordinator' ? 'coordinator' : 'researcher', label: sessionId });
/** "Project A", "Project B"…: 1 coordinator + `per` Perplexity + `per` Gemini. */
const project = (letter: string, per = 4): SessionTabProject => {
  const id = `p${letter.toLowerCase()}`;
  return {
    id,
    name: `Project ${letter}`,
    enabled: true,
    sessions: [
      sess(id, 'coordinator', 'chatgpt', `https://chatgpt.com/c/synthetic-${id}-coord`),
      ...Array.from({ length: per }, (_, i) => sess(id, `perplexity-${i}`, 'perplexity', `https://www.perplexity.ai/search/synthetic-${id}-p-${i}`)),
      ...Array.from({ length: per }, (_, i) => sess(id, `gemini-${i}`, 'gemini', `https://gemini.google.com/app/synthetic-${id}-g-${i}`)),
    ],
  };
};

function harness(projects: SessionTabProject[], over: Partial<SessionTabServiceDeps> = {}) {
  const chrome = new FakeChrome();
  const store = new MemoryArea();
  const sleeps: number[] = [];
  const deps: SessionTabServiceDeps = {
    tabs: chrome.tabsPort(),
    waitForLoad: async (id) => ({ url: chrome.tabs.get(id)?.url ?? '' }),
    isAllowed: async () => true,
    groups: chrome.groupsPort(),
    store,
    listProjects: async () => projects,
    now: () => 1_000,
    sleep: async (ms) => void sleeps.push(ms),
    ...over,
  };
  const svc = new SessionTabService(deps);
  svc.watchGroups();
  const stored = () => (store.data['loop.sessionTabs'] ?? {}) as { groups?: Record<string, number>; groupStyles?: Record<string, { color: string; colorSource: string; collapsed: boolean }>; prefsVersion?: number };
  return { chrome, store, svc, sleeps, stored, projects, deps };
}

const urlsOf = (p: SessionTabProject) => p.sessions.map((s) => s.url);
const tabsOfProject = (c: FakeChrome, p: SessionTabProject) => [...c.tabs].filter(([, t]) => urlsOf(p).includes(t.url)).map(([id, t]) => ({ id, ...t }));

describe('project tab groups: defaults and appearance', () => {
  it('a fresh install groups by project: one group per project, titled with the project name, a distinct colour each, expanded', async () => {
    const h = harness([project('A', 1), project('B', 1)]);
    expect((await h.svc.preferences()).groupByProject).toBe(true);
    const r = await h.svc.open({ kind: 'all' });
    expect(r.opened).toBe(6);
    const a = tabsOfProject(h.chrome, h.projects[0]!);
    const b = tabsOfProject(h.chrome, h.projects[1]!);
    expect(new Set(a.map((t) => t.groupId)).size).toBe(1);
    expect(new Set(b.map((t) => t.groupId)).size).toBe(1);
    const ga = h.chrome.groups.get(a[0]!.groupId)!;
    const gb = h.chrome.groups.get(b[0]!.groupId)!;
    expect(ga.title).toBe('Project A');
    expect(gb.title).toBe('Project B');
    expect(ga.color).not.toBe(gb.color);
    expect(ga.collapsed).toBe(false);
    expect(gb.collapsed).toBe(false);
  });

  it('migrates legacy stored preferences to the new groupByProject default once; an owner choice saved since stays', async () => {
    const h = harness([project('A', 1)]);
    // Saved before this change: every key written, no version.
    h.store.data['loop.sessionTabs'] = { prefs: { autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: false, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: false } };
    expect(await h.svc.preferences()).toEqual({ autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: false });
    // The owner turns grouping off: stored with the version, it stays off.
    await h.svc.setPreferences({ groupByProject: false });
    expect(h.stored().prefsVersion).toBe(2);
    const again = new SessionTabService(h.deps);
    expect((await again.preferences()).groupByProject).toBe(false);
    // Changing another preference keeps it off.
    await again.setPreferences({ autoOpenOnSave: false });
    expect((await again.preferences()).groupByProject).toBe(false);
    await again.open({ kind: 'all' });
    expect([...h.chrome.tabs.values()].every((t) => t.groupId === -1)).toBe(true);
  });

  it('colours follow the stable project order, survive other projects coming and going, and the owner can change one', async () => {
    const projects = [project('C', 1), project('B', 1), project('A', 1)]; // newest first, like the loop repository
    const h = harness(projects);
    const view = await h.svc.groupsView();
    expect(Object.fromEntries(view.map((g) => [g.title, g.color]))).toEqual({ 'Project A': 'grey', 'Project B': 'blue', 'Project C': 'red' });
    // Project B is deleted and Project D added: A and C keep their colours; D takes the free one.
    projects.splice(1, 1);
    projects.unshift(project('D', 1));
    const after = await h.svc.groupsView();
    expect(Object.fromEntries(after.map((g) => [g.title, g.color]))).toEqual({ 'Project A': 'grey', 'Project C': 'red', 'Project D': 'blue' });
    // The owner picks a colour: stored as theirs and applied to the live group.
    await h.svc.open({ kind: 'project', projectId: 'pa' });
    const gid = h.stored().groups!.pa!;
    expect(h.chrome.groups.get(gid)!.color).toBe('grey');
    await h.svc.setGroupStyle('pa', { color: 'purple' });
    expect(h.chrome.groups.get(gid)!.color).toBe('purple');
    expect(h.stored().groupStyles!.pa).toEqual({ color: 'purple', colorSource: 'owner', collapsed: false });
    await expect(h.svc.setGroupStyle('nope', { color: 'red' })).rejects.toThrow(/Unknown research project/);
  });

  it('collapses and expands a project group on request; a recolour or collapse made in Chrome is kept as the owner’s', async () => {
    const h = harness([project('A', 1)]);
    await h.svc.open({ kind: 'all' });
    const gid = h.stored().groups!.pa!;
    await h.svc.setGroupStyle('pa', { collapsed: true });
    expect(h.chrome.groups.get(gid)!.collapsed).toBe(true);
    await h.svc.setGroupStyle('pa', { collapsed: false });
    expect(h.chrome.groups.get(gid)!.collapsed).toBe(false);
    h.chrome.ownerRecolour(gid, 'cyan');
    await h.svc.status(); // let the queued event run
    await h.svc.reconcile();
    expect(h.stored().groupStyles!.pa).toMatchObject({ color: 'cyan', colorSource: 'owner' });
    // Opening more tabs later keeps the owner's colour.
    h.projects[0]!.sessions.push(sess('pa', 'gemini-9', 'gemini', 'https://gemini.google.com/app/synthetic-pa-g-9'));
    await h.svc.open({ kind: 'project', projectId: 'pa' });
    expect(h.chrome.groups.get(gid)!.color).toBe('cyan');
  });
});

describe('project tab groups: identity across restarts (items 10, 11, 85)', () => {
  it('after a restart (tab and group ids changed) the restored group is adopted, never duplicated, and its colour and collapsed state are reapplied', async () => {
    const h = harness([project('A', 2), project('B', 2)]);
    await h.svc.open({ kind: 'all' });
    await h.svc.setGroupStyle('pa', { color: 'orange', collapsed: true });
    const before = { ...h.stored().groups! };
    // Chrome restores the groups with new ids; it may lose a style (here: the colour and collapsed state reset).
    h.chrome.restart();
    for (const g of h.chrome.groups.values()) if (g.title === 'Project A') Object.assign(g, { color: 'grey', collapsed: false });
    const r = await h.svc.restore();
    expect(r.opened).toBe(0);
    const after = h.stored().groups!;
    expect(after.pa).not.toBe(before.pa);
    expect(h.chrome.groups.has(after.pa!)).toBe(true);
    expect(h.chrome.groups.get(after.pa!)).toEqual({ title: 'Project A', color: 'orange', collapsed: true });
    expect(h.chrome.tabsIn(after.pa!)).toHaveLength(5);
    expect(h.chrome.tabsIn(after.pb!)).toHaveLength(5);
    // Opening again reuses everything and creates no group.
    const creates = h.chrome.ops.filter((o) => o.startsWith('create-group')).length;
    await h.svc.open({ kind: 'all' });
    expect(h.chrome.ops.filter((o) => o.startsWith('create-group')).length).toBe(creates);
    expect(h.chrome.groups.size).toBe(2);
  });

  it('the group list reconciles too; a removed group is forgotten and the next open creates exactly one new group', async () => {
    const h = harness([project('A', 1)]);
    await h.svc.open({ kind: 'all' });
    h.chrome.restart({ restoreGroups: false });
    const view = await h.svc.groupsView();
    expect(view[0]).toMatchObject({ title: 'Project A', tabs: 0 });
    expect(view[0]!.groupId).toBeUndefined();
    expect(h.stored().groups).toEqual({});
    await h.svc.moveIntoGroup('pa');
    const gid = h.stored().groups!.pa!;
    expect(h.chrome.tabsIn(gid)).toHaveLength(3);
    // chrome.tabGroups.onRemoved: the owner closed the group by hand.
    await h.chrome.groupsPort().ungroup(h.chrome.tabsIn(gid));
    await h.svc.status();
    await h.svc.reconcile();
    expect(h.stored().groups).toEqual({});
  });

  it('never adopts a group with the project title that holds only unrelated tabs; creates a new one on the next open', async () => {
    const h = harness([project('A', 1)]);
    await h.svc.open({ kind: 'all' });
    h.chrome.restart({ restoreGroups: false });
    // The owner has a group with the same title holding unrelated pages only.
    const other = h.chrome.userOpen('https://example.test/unrelated-page');
    const decoy = h.chrome.userGroup([other], 'Project A');
    // The group look-up alone does not adopt it.
    await h.svc.reconcileGroups();
    expect(h.stored().groups?.pa).toBeUndefined();
    // The restore (an open: it re-binds the session tabs Chrome restored) creates a new group for them, not the owner's.
    await h.svc.restore();
    const gid = h.stored().groups!.pa!;
    expect(gid).not.toBe(decoy);
    expect(h.chrome.tabsIn(gid)).toHaveLength(3);
    expect(h.chrome.tabsIn(decoy)).toEqual([other]);
    expect(h.chrome.groups.get(decoy)!.title).toBe('Project A');
  });

  it('adopts by title AND mapped tabs: a same-titled group of another project or a tie is not adopted', async () => {
    const h = harness([project('A', 1)]);
    await h.svc.open({ kind: 'all' });
    h.chrome.restart();
    // Split the project's restored tabs across two same-titled groups (1 tab each): ambiguous.
    const ids = tabsOfProject(h.chrome, h.projects[0]!).map((t) => t.id);
    const g1 = h.chrome.groupOfTab(ids[0]!);
    h.chrome.tabs.get(ids[2]!)!.groupId = -1;
    const g2 = h.chrome.userGroup([ids[2]!], 'Project A');
    h.chrome.tabs.get(ids[1]!)!.groupId = -1;
    expect(h.chrome.tabsIn(g1)).toEqual([ids[0]]);
    await h.svc.reconcileGroups();
    expect(h.stored().groups?.pa).toBeUndefined();
    expect(h.chrome.groups.has(g2)).toBe(true);
  });

  it('a tab moved to another window: its project group is found again', async () => {
    const h = harness([project('A', 1)]);
    await h.svc.open({ kind: 'all' });
    const old = h.stored().groups!.pa!;
    // Chrome re-creates the group in the other window with a new id (and drops the old one).
    const ids = h.chrome.tabsIn(old);
    const moved = h.chrome.userGroup(ids, 'Project A');
    h.chrome.groups.delete(old);
    await h.svc.onTabAttached(ids[0]!);
    expect(h.stored().groups!.pa).toBe(moved);
  });
});

describe('project tab groups: moving mapped tabs (item 12)', () => {
  it('moves reused and adopted session tabs into the project group; never an unmapped tab; a mapped tab in the owner’s own group stays', async () => {
    const p = project('A', 1);
    const h = harness([p]);
    const own = h.chrome.userOpen(p.sessions[1]!.url); // the owner's tab on a session's conversation
    const inOwnGroup = h.chrome.userOpen(p.sessions[2]!.url);
    const ownersGroup = h.chrome.userGroup([inOwnGroup], 'Reading list');
    const unrelated = h.chrome.userOpen('https://example.test/unrelated-page');
    await h.svc.open({ kind: 'all' });
    const gid = h.stored().groups!.pa!;
    // The coordinator tab was opened; the owner's mapped tab joined the group (it is still not owned).
    expect(h.chrome.groupOfTab(own)).toBe(gid);
    expect((await h.svc.status('pa')).find((s) => s.tabId === own)?.owned).toBe(false);
    expect(h.chrome.groupOfTab(inOwnGroup)).toBe(ownersGroup);
    expect(h.chrome.groupOfTab(unrelated)).toBe(-1);
    // Explicit move: still leaves the owner's own group alone, never touches the unrelated tab.
    const r = await h.svc.moveIntoGroup('pa');
    expect(r).toEqual({ moved: 0, kept: 3, groupId: gid });
    expect(h.chrome.groupOfTab(unrelated)).toBe(-1);
    // Once the owner takes the tab out of their group, a move brings it in.
    await h.chrome.groupsPort().ungroup([inOwnGroup]);
    expect(await h.svc.moveIntoGroup('pa')).toMatchObject({ moved: 1, groupId: gid });
    expect(h.chrome.groupOfTab(inOwnGroup)).toBe(gid);
  });
});

describe('project tab groups: opening many projects (owner decision)', () => {
  it('6 projects × 9 sessions = 54 tabs: one confirmation, staggered batches of 9, one group per project; above the safety bound refused', async () => {
    const projects = ['A', 'B', 'C', 'D', 'E', 'F'].map((l) => project(l));
    const h = harness(projects);
    const first = await h.svc.open({ kind: 'all' });
    expect(first.executed).toBe(false);
    expect(first.plan.ok).toBe(true);
    expect(first.plan.newTabs).toBe(54);
    expect(first.plan.requiresConfirmation).toBe(true);
    expect(h.chrome.tabs.size).toBe(0);
    const r = await h.svc.open({ kind: 'all' }, { confirmed: true });
    expect(r.opened).toBe(54);
    // Six batches of nine: five pauses between them.
    expect(h.sleeps).toEqual([1_000, 1_000, 1_000, 1_000, 1_000]);
    expect(h.chrome.groups.size).toBe(6);
    for (const p of projects) expect(new Set(tabsOfProject(h.chrome, p).map((t) => t.groupId)).size).toBe(1);
    expect([...h.chrome.groups.values()].map((g) => g.title).sort()).toEqual(projects.map((p) => p.name).sort());
    // Six projects, six distinct colours.
    expect(new Set([...h.chrome.groups.values()].map((g) => g.color)).size).toBe(6);

    const huge = harness(Array.from({ length: 14 }, (_, i) => project(String.fromCharCode(65 + i))));
    const refused = await huge.svc.open({ kind: 'all' }, { confirmed: true });
    expect(refused.plan.newTabs).toBe(126);
    expect(126).toBeGreaterThan(MAX_SESSION_TABS_PER_OPEN);
    expect(refused.executed).toBe(false);
    expect(refused.warning).toMatch(/safety limit of 120/);
    expect(huge.chrome.tabs.size).toBe(0);
  });

  it('restores only the selected projects (item 23)', async () => {
    const projects = [project('A', 1), project('B', 1), project('C', 1)];
    const h = harness(projects);
    await h.svc.open({ kind: 'all' });
    h.chrome.restart({ restoreGroups: false });
    for (const id of [...h.chrome.tabs.keys()]) h.chrome.tabs.delete(id);
    const r = await h.svc.open({ kind: 'projects', projectIds: ['pa', 'pc'] });
    expect(r.opened).toBe(6);
    expect(tabsOfProject(h.chrome, projects[1]!)).toHaveLength(0);
    expect(tabsOfProject(h.chrome, projects[0]!)).toHaveLength(3);
    expect(tabsOfProject(h.chrome, projects[2]!)).toHaveLength(3);
  });
});

/* ------------------------------------------------------------------ */
/* Through the routes and the loop engine                              */
/* ------------------------------------------------------------------ */

type Res<T extends UiRequest['type']> = UiResponseMap[T];

function centre() {
  const s = setup({ userUrls: true });
  const chrome = new FakeChrome();
  const store = new MemoryArea();
  const svc = new SessionTabService({
    tabs: chrome.tabsPort(),
    waitForLoad: async (id) => ({ url: chrome.tabs.get(id)?.url ?? '' }),
    isAllowed: async () => true,
    groups: chrome.groupsPort(),
    store,
    listProjects: async () => loopSessionTabProjects(await s.repo.listProjects()),
    now: s.clock.now,
    sleep: async () => undefined,
  });
  const deps = { engine: s.engine, google: {} as never, sessionTabs: svc };
  const call = <T extends UiRequest['type']>(req: Extract<UiRequest, { type: T }>) => routeLoop(req as never, deps) as Promise<Res<T>>;
  const create = () => s.engine.create({ projectName: 'Project A', coordinatorUrl: COORD, perplexity: { url: PPLX }, gemini: { url: GEM }, driveFolder: FOLDER });
  return { s, chrome, svc, call, create };
}

describe('closing a project group (item 13) through the routes', () => {
  it('pauses the research first, closes the tabs BrowserAgent opened, ungroups the owner’s tabs and leaves unrelated tabs alone', async () => {
    const c = centre();
    // The owner already had the Perplexity conversation open: it is reused (mapped, not owned).
    const ownerTab = c.chrome.userOpen(PPLX);
    const unrelated = c.chrome.userOpen('https://example.test/unrelated-page');
    const a = await c.create();
    await c.call({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: a.id } });
    const gid = (await c.call({ type: 'loopTabsGroups' })).find((g) => g.projectId === a.id)!.groupId!;
    expect(c.chrome.tabsIn(gid)).toHaveLength(3);
    expect(c.chrome.groupOfTab(ownerTab)).toBe(gid);
    // An unmapped tab the owner dragged into the group.
    const dragged = c.chrome.userOpen('https://example.test/notes');
    c.chrome.tabs.get(dragged)!.groupId = gid;

    await c.s.engine.initialize(a.id);
    await until(c.s, a.id, (x) => x.phase === 'requesting_next');
    expect((await c.s.engine.view(a.id)).project.status).toBe('running');

    const preview = await c.call({ type: 'loopTabsGroupClosePreview', projectId: a.id });
    expect(preview.loopStatus).toBe('running');
    expect(preview.tabs.map((t) => [t.action, t.reason]).sort()).toEqual([
      ['close', 'opened_by_extension'],
      ['close', 'opened_by_extension'],
      ['ungroup', 'owner_tab'],
      ['ungroup', 'unmapped_in_group'],
    ]);
    // Previewing changed nothing.
    expect(c.chrome.tabs.size).toBe(5);

    // Not confirmed, or a stale status: refused, nothing changes.
    await expect(c.call({ type: 'loopTabsGroupClose', projectId: a.id, expectedStatus: 'running', confirmed: false })).rejects.toThrow(/Confirm/);
    await expect(c.call({ type: 'loopTabsGroupClose', projectId: a.id, expectedStatus: 'paused', confirmed: true })).rejects.toThrow(/Refresh before acting/);
    expect(c.chrome.tabs.size).toBe(5);
    expect((await c.s.engine.view(a.id)).project.status).toBe('running');

    let statusAtClose: string | undefined;
    const closeGroup = c.svc.closeGroup.bind(c.svc);
    c.svc.closeGroup = async (id) => {
      statusAtClose = (await c.s.engine.view(id)).project.status;
      return closeGroup(id);
    };
    const r = await c.call({ type: 'loopTabsGroupClose', projectId: a.id, expectedStatus: 'running', confirmed: true });
    expect(r).toMatchObject({ paused: true, status: 'paused', closed: 2, ungrouped: 2, failed: 0 });
    expect((await c.s.engine.view(a.id)).project.status).toBe('paused');
    // The research was paused before any tab changed.
    expect(statusAtClose).toBe('paused');
    // The owner's tabs leave the group before BrowserAgent's tabs close.
    const order = c.chrome.ops.filter((o) => o.startsWith('close:') || o.startsWith('ungroup:'));
    expect(order[0]).toMatch(/^ungroup:/);
    expect(c.chrome.tabs.has(ownerTab)).toBe(true);
    expect(c.chrome.tabs.has(dragged)).toBe(true);
    expect(c.chrome.tabs.has(unrelated)).toBe(true);
    expect(c.chrome.groupOfTab(ownerTab)).toBe(-1);
    expect(c.chrome.groupOfTab(dragged)).toBe(-1);
    expect(c.chrome.groups.has(gid)).toBe(false);
    expect([...c.chrome.tabs.keys()].sort()).toEqual([ownerTab, unrelated, dragged].sort());
    // The closed sessions are missing; the owner's tab is still the session's tab.
    const status = await c.svc.status(a.id);
    expect(status.find((x) => x.sessionId === 'perplexity')).toMatchObject({ tabId: ownerTab, state: 'open', owned: false });
    expect(status.filter((x) => x.state === 'missing')).toHaveLength(2);
  });

  it('a project that is not running is not paused; a pause that fails closes nothing', async () => {
    const c = centre();
    const a = await c.create();
    await c.call({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: a.id } });
    const r = await c.call({ type: 'loopTabsGroupClose', projectId: a.id, expectedStatus: 'draft', confirmed: true });
    expect(r).toMatchObject({ paused: false, status: 'draft', closed: 3, ungrouped: 0 });
    expect(c.chrome.tabs.size).toBe(0);

    const b = await c.s.engine.create({ projectName: 'Project B', coordinatorUrl: 'https://chatgpt.com/c/synthetic-pb-coord' });
    await c.call({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: b.id } });
    // The owner saw "running", but the loop is a draft: stale view, refused before anything closes.
    await expect(c.call({ type: 'loopTabsGroupClose', projectId: b.id, expectedStatus: 'running', confirmed: true })).rejects.toThrow(/Refresh before acting/);
    expect(c.chrome.tabs.size).toBe(1);
  });

  it('style, move and open-selected routes validate their input', async () => {
    const c = centre();
    const a = await c.create();
    await expect(c.call({ type: 'loopTabsGroupStyle', projectId: a.id, color: 'magenta' as TabGroupColor })).rejects.toThrow(/colour/);
    await expect(c.call({ type: 'loopTabsGroupStyle', projectId: a.id })).rejects.toThrow(/Nothing to change/);
    await expect(c.call({ type: 'loopTabsOpen', scope: { kind: 'projects', projectIds: [] } })).rejects.toThrow(/Select between 1 and 100/);
    await expect(c.call({ type: 'loopTabsOpen', scope: { kind: 'projects', projectIds: ['bad id!'] } })).rejects.toThrow(/scope/);
    expect(await c.call({ type: 'loopTabsGroupStyle', projectId: a.id, collapsed: true })).toMatchObject({ collapsed: true });
    expect(await c.call({ type: 'loopTabsGroupMove', projectId: a.id })).toEqual({ moved: 0, kept: 0 });
    const opened = await c.call({ type: 'loopTabsOpen', scope: { kind: 'projects', projectIds: [a.id] } });
    expect(opened.opened).toBe(3);
    // A collapsed choice made before the group existed applies when it is created.
    const g = (await c.call({ type: 'loopTabsGroups' }))[0]!;
    expect(g).toMatchObject({ title: 'Project A', collapsed: true, tabs: 3, mappedTabs: 3 });
  });
});
