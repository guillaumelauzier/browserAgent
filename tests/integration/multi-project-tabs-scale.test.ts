/**
 * Multi-project session tabs at the owner's target configuration (#66, #196, #42):
 * each project is 1 ChatGPT coordinator + 4 Perplexity + 4 Gemini (9 tabs), and
 * 1, 3 and 5 projects (9, 27 and 45 tabs) run through the real
 * SessionTabService with the production limits (a save opens 9 directly, a
 * batch above 12 waits for the owner, large opens are staggered).
 *
 * Chrome is the stricter group model from the QA suite (qa/chromeGroupsModel.ts):
 * a tab is in at most one group, an emptied group disappears, an unknown group
 * id is refused, and Chrome refuses tab edits for a moment under load.
 *
 * Oracles read the fake browser, not the service's bookkeeping:
 * - every configured conversation is open in exactly one tab;
 * - exactly one Chrome group per project, titled with the project's name, holding
 *   only that project's tabs;
 * - every tab was opened in the background and no tab was activated;
 * - a repeated save, a concurrent save or a restore opens nothing twice.
 *
 * Wall times are printed for the certification report ([scale-tabs] lines);
 * they are fixture timings, not a performance certification. Synthetic URLs only.
 */
import { describe, expect, it } from 'vitest';
import { SessionTabService, type SessionTabServiceDeps } from '../../src/research/loop/sessionTabs';
import { DEFAULT_SESSION_TAB_PREFERENCES, sessionGroupTitle, type ConfiguredSessionTab, type SessionTabProject } from '../../src/research/loop/SessionTabPlan';
import { FakeTabs, MemoryArea } from './sessionTabFakes';
import { ChromeGroupsModel } from './qa/chromeGroupsModel';

const OWNER_PREFS = { ...DEFAULT_SESSION_TAB_PREFERENCES, autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: true, openInBackground: true };

const sess = (projectId: string, sessionId: string, platform: ConfiguredSessionTab['platform'], url: string): ConfiguredSessionTab => ({
  projectId,
  sessionId,
  platform,
  url,
  enabled: true,
  role: sessionId === 'coordinator' ? 'coordinator' : 'researcher',
});
const coordinator = (id: string) => sess(id, 'coordinator', 'chatgpt', `https://chatgpt.com/c/fixture-scale-${id}-coord`);
const perplexity = (id: string, i: number) => sess(id, `perplexity-${i}`, 'perplexity', `https://www.perplexity.ai/search/fixture-scale-${id}-p-${i}`);
const gemini = (id: string, i: number) => sess(id, `gemini-${i}`, 'gemini', `https://gemini.google.com/app/fixturescale${id}g${i}`);

/** The owner's target project: 1 coordinator + 4 Perplexity + 4 Gemini. */
function target(id: string): SessionTabProject {
  return { id, name: `Scale project ${id}`, enabled: true, sessions: [coordinator(id), ...[0, 1, 2, 3].map((i) => perplexity(id, i)), ...[0, 1, 2, 3].map((i) => gemini(id, i))] };
}

function rig(projects: SessionTabProject[]) {
  const tabs = new FakeTabs();
  const store = new MemoryArea();
  const chrome = new ChromeGroupsModel();
  // Real awaits between Chrome calls, so concurrent callers interleave.
  chrome.latency = () => new Promise((res) => setTimeout(res, 0));
  let staggerPauses = 0;
  const deps = {
    tabs: tabs.port(),
    waitForLoad: async (id: number) => ({ url: tabs.tabs.get(id) ?? '' }),
    isAllowed: async () => true,
    groups: chrome.port(),
    store,
    listProjects: async () => projects,
    now: () => 1_000,
    sleep: async () => {
      staggerPauses++;
    },
  } as unknown as SessionTabServiceDeps;
  const make = () => new SessionTabService(deps);
  return { tabs, store, chrome, make, svc: make(), pauses: () => staggerPauses };
}
type Rig = ReturnType<typeof rig>;

const urlsOf = (p: SessionTabProject) => p.sessions.map((s) => s.url);

/**
 * The browser-level oracle for every project. With `allowUngrouped`, a project's
 * tabs may still be outside any group (Chrome refused every join attempt: the
 * service leaves them ungrouped rather than create a second group, and the
 * next open regroups them), but never in a second group.
 */
function assertLayout(r: Rig, projects: SessionTabProject[], opts: { allowUngrouped?: boolean } = {}) {
  const open = [...r.tabs.tabs.values()];
  // Every configured conversation is open in exactly one tab.
  for (const p of projects) for (const u of urlsOf(p)) expect(open.filter((x) => x === u), `${p.id} ${u}`).toHaveLength(1);
  const groupOf = new Map<string, Set<number | undefined>>();
  for (const p of projects) {
    const ids = [...r.tabs.tabs].filter(([, u]) => urlsOf(p).includes(u)).map(([id]) => id);
    groupOf.set(p.id, new Set(ids.map((t) => r.chrome.tabGroup.get(t))));
  }
  // One group per project, never shared, titled with the project's name, holding only the project's tabs.
  const seen = new Set<number>();
  for (const p of projects) {
    const gs = groupOf.get(p.id)!;
    if (opts.allowUngrouped) gs.delete(undefined);
    expect(gs.size, `${p.id} groups`).toBe(1);
    const gid = [...gs][0];
    expect(gid, `${p.id} grouped`).toBeDefined();
    expect(seen.has(gid!), `${p.id} shares a group`).toBe(false);
    seen.add(gid!);
    const g = r.chrome.groups.get(gid!)!;
    expect(g.title).toBe(sessionGroupTitle(p.name));
    const own = new Set([...r.tabs.tabs].filter(([, u]) => urlsOf(p).includes(u)).map(([id]) => id));
    expect([...g.tabs].every((t) => own.has(t)), `${p.id} group holds a foreign tab`).toBe(true);
  }
  // No other project group exists (the owner's own groups are not counted).
  expect([...r.chrome.groups.values()].filter((g) => g.title.startsWith('Scale project'))).toHaveLength(projects.length);
  // Background operation: nothing took focus.
  expect(r.tabs.ops.filter((o) => o === 'open:active' || o.startsWith('activate:'))).toEqual([]);
}

const ms = (t0: number) => Math.round(performance.now() - t0);

describe('multi-project session tabs at the target configuration (1 + 4 + 4 per project)', () => {
  for (const n of [1, 3, 5]) {
    it(`${n} project(s), ${n * 9} tabs: concurrent first saves, repeated saves, expansion and a restart keep one tab per conversation and one named group per project`, async () => {
      const projects = Array.from({ length: n }, (_, i) => target(`s${n}x${i}`));
      const r = rig(projects);
      await r.svc.setPreferences(OWNER_PREFS);
      // The owner already has an unrelated tab in a group of their own: it must never be touched.
      const ownerTab = r.tabs.userOpen('https://example.com/owner-reading');
      await r.chrome.port().group([ownerTab]);
      const ownerGroup = r.chrome.tabGroup.get(ownerTab)!;
      await r.chrome.port().update!(ownerGroup, { title: 'Owner reading list' });

      // 1. Concurrent initialization. Creating each loop opens its coordinator first (and its group); then every
      //    project's pool save fires twice at once, a restore races them, and Chrome refuses some group joins (#196).
      await Promise.all(projects.map((p) => r.svc.open({ kind: 'session', projectId: p.id, sessionId: 'coordinator' })));
      r.chrome.refuseNext = n * 2;
      let t0 = performance.now();
      const results = await Promise.all([
        ...projects.flatMap((p) => [r.svc.afterSave(p.id, undefined), r.svc.afterSave(p.id, undefined)]),
        r.svc.restore().then((x) => x.warning),
      ]);
      const initMs = ms(t0);
      // Each save opens one 9-tab project (within the threshold); the restore has nothing lost to reopen.
      expect(results.filter((w) => w !== undefined)).toEqual([]);
      // During the refusal burst: one tab per conversation and never a second group; some tabs may wait ungrouped.
      assertLayout(r, projects, { allowUngrouped: true });
      expect(r.tabs.opened).toHaveLength(n * 9);
      expect(r.chrome.calls.filter((c) => c.outcome === 'refused').length).toBeGreaterThan(0);
      const strandedAfterBurst = projects.flatMap((p) => [...r.tabs.tabs].filter(([id, u]) => urlsOf(p).includes(u) && r.chrome.tabGroup.get(id) === undefined)).length;

      // 2. The next save regroups anything Chrome refused, and opens nothing new.
      await Promise.all(projects.map((p) => r.svc.afterSave(p.id, undefined)));
      expect(r.tabs.opened).toHaveLength(n * 9);
      assertLayout(r, projects);

      // 3. Repeated saves (three more rounds, each concurrent across projects) open nothing new.
      t0 = performance.now();
      for (let k = 0; k < 3; k++) await Promise.all(projects.map((p) => r.svc.afterSave(p.id, undefined)));
      const resaveMs = ms(t0);
      expect(r.tabs.opened).toHaveLength(n * 9);
      assertLayout(r, projects);

      // 4. Expandable pool: project 0 gains 2 Perplexity and 1 Gemini researcher; only those 3 open, in its group.
      projects[0]!.sessions.push(perplexity(projects[0]!.id, 4), perplexity(projects[0]!.id, 5), gemini(projects[0]!.id, 4));
      await r.svc.afterSave(projects[0]!.id, undefined);
      expect(r.tabs.opened).toHaveLength(n * 9 + 3);
      assertLayout(r, projects);

      // 5. Browser restart: Chrome restores the tabs and groups with new ids but loses 3 tabs per project
      //    (15 for 5 projects: above the threshold, so the restore waits for the owner).
      const lost = projects.flatMap((p) => p.sessions.slice(-3).map((s) => s.url));
      const before = new Map([...r.tabs.tabs].map(([id, u]) => [u, id]));
      for (const [id, u] of [...r.tabs.tabs]) {
        if (!lost.includes(u)) continue;
        r.tabs.tabs.delete(id);
        r.chrome.closeTab(id);
      }
      r.tabs.restart();
      const map = new Map<number, number>();
      for (const [id, u] of r.tabs.tabs) map.set(before.get(u)!, id);
      r.chrome.restart(map);
      const svc2 = r.make();
      t0 = performance.now();
      const restored = await svc2.restore();
      if (lost.length > 12) {
        // Above the threshold a restore never confirms itself: nothing opens until the owner confirms.
        expect(restored.executed).toBe(false);
        expect(restored.warning).toMatch(/new tabs would be opened/);
        await svc2.open({ kind: 'all' }, { confirmed: true });
      }
      const restoreMs = ms(t0);
      assertLayout(r, projects);
      // Only the lost tabs were reopened; the restored ones were adopted, not duplicated.
      expect(r.tabs.opened).toHaveLength(n * 9 + 3 + lost.length);

      // 6. A save after the restart is still idempotent.
      await Promise.all(projects.map((p) => svc2.afterSave(p.id, undefined)));
      expect(r.tabs.opened).toHaveLength(n * 9 + 3 + lost.length);
      assertLayout(r, projects);

      // The owner's own group and tab were never touched.
      const ownerNow = [...r.tabs.tabs].find(([, u]) => u === 'https://example.com/owner-reading')![0];
      const g = r.chrome.groups.get(r.chrome.tabGroup.get(ownerNow)!)!;
      expect(g.title).toBe('Owner reading list');
      expect([...g.tabs]).toEqual([ownerNow]);
      expect(r.tabs.ops.filter((o) => o.startsWith('close:'))).toEqual([]);

      console.info(
        `[scale-tabs] projects=${n} tabs=${n * 9} init_ms=${initMs} resave_x3_ms=${resaveMs} restore_ms=${restoreMs} ` +
          `stranded_after_burst=${strandedAfterBurst} group_refusals=${r.chrome.calls.filter((c) => c.outcome === 'refused').length} groups_created=${r.chrome.calls.filter((c) => c.outcome === 'created').length} stagger_pauses=${r.pauses()}`,
      );
    }, 60_000);
  }

  it('a 99-tab open (11 target projects) needs one confirmation, is staggered, and still yields one group per project', async () => {
    const projects = Array.from({ length: 11 }, (_, i) => target(`big${i}`));
    const r = rig(projects);
    await r.svc.setPreferences(OWNER_PREFS);
    const held = await r.svc.open({ kind: 'all' });
    expect(held.executed).toBe(false);
    expect(r.tabs.opened).toEqual([]);
    const t0 = performance.now();
    const done = await r.svc.open({ kind: 'all' }, { confirmed: true });
    const openMs = ms(t0);
    expect(done.opened).toBe(99);
    assertLayout(r, projects);
    // Staggered in batches of 9 (one project per batch): 10 pauses between 11 batches.
    expect(r.pauses()).toBeGreaterThanOrEqual(10);
    console.info(`[scale-tabs] projects=11 tabs=99 confirmed_open_ms=${openMs} stagger_pauses=${r.pauses()}`);
  }, 60_000);
});
