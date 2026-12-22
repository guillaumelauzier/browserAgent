/**
 * Independent QA for #196 (duplicate Chrome tab group per project), fix merged
 * through PR #209 (commit 45d1b85). Exercises SessionTabService against a
 * Chrome-like group model (chromeGroupsModel.ts) instead of the recording
 * fakes used by the feature suites.
 *
 * Reproduction: scenario "transient refusal" fails on 45d1b85^ (two groups
 * for one project) and passes on main. See docs/QA-RELEASE-BLOCKERS.md.
 *
 * Synthetic URLs only; no browser, no network.
 */
import { describe, expect, it } from 'vitest';
import { SessionTabService, type SessionTabServiceDeps } from '../../../src/research/loop/sessionTabs';
import type { ConfiguredSessionTab, SessionTabProject } from '../../../src/research/loop/SessionTabPlan';
import { FakeTabs, MemoryArea } from '../sessionTabFakes';
import { ChromeGroupsModel } from './chromeGroupsModel';

const sess = (projectId: string, sessionId: string, platform: ConfiguredSessionTab['platform'], url: string): ConfiguredSessionTab => ({ projectId, sessionId, platform, url, enabled: true, role: sessionId === 'coordinator' ? 'coordinator' : 'researcher' });
const roster = (id: string, per = 2): SessionTabProject => ({
  id,
  name: `QA ${id}`,
  enabled: true,
  sessions: [
    sess(id, 'coordinator', 'chatgpt', `https://chatgpt.com/c/qa-${id}-coord`),
    ...Array.from({ length: per }, (_, i) => sess(id, `perplexity-${i}`, 'perplexity', `https://www.perplexity.ai/search/qa-${id}-p-${i}`)),
    ...Array.from({ length: per }, (_, i) => sess(id, `gemini-${i}`, 'gemini', `https://gemini.google.com/app/qa-${id}-g-${i}`)),
  ],
});

function rig(projects: SessionTabProject[], over: Partial<SessionTabServiceDeps> = {}) {
  const tabs = new FakeTabs();
  const store = new MemoryArea();
  const chrome = new ChromeGroupsModel();
  const deps: SessionTabServiceDeps = {
    tabs: tabs.port(),
    waitForLoad: async (id) => ({ url: tabs.tabs.get(id) ?? '' }),
    isAllowed: async () => true,
    groups: chrome.port(),
    store,
    listProjects: async () => projects,
    now: () => 1_000,
    sleep: async () => undefined,
    limits: { confirmAbove: 1_000, maxPerBatch: 1_000 },
    ...over,
  } as SessionTabServiceDeps;
  const make = () => new SessionTabService(deps);
  return { tabs, store, chrome, deps, make, svc: make() };
}

/** Groups holding at least one of the project's open session tabs. */
const groupsOfProject = (r: ReturnType<typeof rig>, projectUrls: string[]) => {
  const ids = [...r.tabs.tabs].filter(([, u]) => projectUrls.includes(u)).map(([id]) => id);
  return new Set(ids.map((t) => r.chrome.tabGroup.get(t)).filter((g) => g !== undefined));
};
const urlsOf = (p: SessionTabProject) => p.sessions.map((s) => s.url);

describe('QA #196: one Chrome tab group per project', () => {
  it('reproduction: a transient "Tabs cannot be edited right now" on join never creates a second group', async () => {
    const p = roster('beta');
    const r = rig([p]);
    await r.svc.setPreferences({ groupByProject: true });
    await r.svc.open({ kind: 'session', projectId: 'beta', sessionId: 'coordinator' });
    expect(r.chrome.groups.size).toBe(1);
    // Exactly the CI symptom: the next join is refused once, under load.
    r.chrome.refuseNext = 1;
    await r.svc.open({ kind: 'session', projectId: 'beta', sessionId: 'perplexity-0' });
    expect(r.chrome.calls.filter((c) => c.outcome === 'created')).toHaveLength(1);
    expect(groupsOfProject(r, urlsOf(p)).size).toBe(1);
  });

  it('concurrent single-session opens for one project (16 at once, refusals injected) yield one group holding every tab', async () => {
    const p = roster('gamma', 8);
    const r = rig([p]);
    await r.svc.setPreferences({ groupByProject: true });
    r.chrome.latency = () => new Promise((res) => setTimeout(res, 0));
    r.chrome.refuseNext = 3;
    await Promise.all(p.sessions.map((s) => r.svc.open({ kind: 'session', projectId: 'gamma', sessionId: s.sessionId })));
    expect(r.tabs.tabs.size).toBe(17);
    expect(r.chrome.calls.filter((c) => c.outcome === 'created')).toHaveLength(1);
    expect(groupsOfProject(r, urlsOf(p)).size).toBe(1);
  });

  for (const n of [1, 4, 8, 16]) {
    it(`${n} project(s) opened concurrently with refusals: exactly ${n} groups, one per project, no cross-project tabs`, async () => {
      const projects = Array.from({ length: n }, (_, i) => roster(`p${i}`));
      const r = rig(projects);
      await r.svc.setPreferences({ groupByProject: true });
      r.chrome.latency = () => new Promise((res) => setTimeout(res, 0));
      // Open each project's coordinator first, then all researcher tabs at once while Chrome refuses some joins.
      await Promise.all(projects.map((p) => r.svc.open({ kind: 'session', projectId: p.id, sessionId: 'coordinator' })));
      r.chrome.refuseNext = n * 2;
      await Promise.all(projects.flatMap((p) => p.sessions.slice(1).map((s) => r.svc.open({ kind: 'session', projectId: p.id, sessionId: s.sessionId }))));
      expect(r.tabs.tabs.size).toBe(n * 5);
      expect(r.chrome.groups.size).toBe(n);
      for (const p of projects) {
        const gs = groupsOfProject(r, urlsOf(p));
        expect(gs.size).toBe(1);
        const g = r.chrome.groups.get([...gs][0]!)!;
        // Every tab in the group is this project's.
        const projectTabs = new Set([...r.tabs.tabs].filter(([, u]) => urlsOf(p).includes(u)).map(([id]) => id));
        expect([...g.tabs].every((t) => projectTabs.has(t))).toBe(true);
      }
    });
  }

  it('the owner closes the whole group: the next open creates exactly one replacement group', async () => {
    const p = roster('delta');
    const r = rig([p]);
    await r.svc.setPreferences({ groupByProject: true });
    await r.svc.open({ kind: 'session', projectId: 'delta', sessionId: 'coordinator' });
    for (const [id] of r.tabs.tabs) {
      r.chrome.closeTab(id);
      r.tabs.tabs.delete(id);
    }
    expect(r.chrome.groups.size).toBe(0);
    await r.svc.open({ kind: 'project', projectId: 'delta' });
    expect(r.chrome.groups.size).toBe(1);
    expect(groupsOfProject(r, urlsOf(p)).size).toBe(1);
  });

  // QA-BUG-196-A (fixed): the orphan group is untitled; reconciliation adopts an untitled group that holds only the project's mapped tabs.
  it('the worker dies after chrome.tabs.group but before the group id is stored: after restart, no second group', async () => {
    const p = roster('eps');
    const r = rig([p]);
    await r.svc.setPreferences({ groupByProject: true });
    // Fail the write that would record the new group id (the first write carrying a group id).
    const realSet = r.store.set.bind(r.store);
    let armed = true;
    r.store.set = async (items: Record<string, unknown>) => {
      const v = items['loop.sessionTabs'] as { groups?: Record<string, number> } | undefined;
      if (armed && v?.groups && Object.keys(v.groups).length) {
        armed = false;
        throw new Error('synthetic worker termination');
      }
      return realSet(items);
    };
    await r.svc.open({ kind: 'session', projectId: 'eps', sessionId: 'coordinator' }).catch(() => undefined);
    expect(r.chrome.groups.size).toBe(1);
    // A new worker: new service instance over the same storage and the same live Chrome groups.
    const svc2 = r.make();
    await svc2.open({ kind: 'project', projectId: 'eps' });
    expect(r.chrome.groups.size).toBe(1);
    expect(groupsOfProject(r, urlsOf(p)).size).toBe(1);
  });

  // QA-BUG-196-B (fixed): same root cause as 196-A, reached through a refused chrome.tabGroups.update.
  it('a refused title update on a new group, then a browser restart: the untitled group is not mistaken for the owner\'s own', async () => {
    const p = roster('zeta');
    const r = rig([p]);
    await r.svc.setPreferences({ groupByProject: true, restoreMissingTabs: true, reuseExistingTabs: true });
    // Chrome refuses the title/colour update once, right after creating the group.
    r.chrome.refuseUpdates = 1;
    await r.svc.open({ kind: 'session', projectId: 'zeta', sessionId: 'coordinator' });
    expect(r.chrome.groups.size).toBe(1);
    const before = new Map([...r.tabs.tabs].map(([id, u]) => [u, id]));
    r.tabs.restart();
    const map = new Map<number, number>();
    for (const [id, u] of r.tabs.tabs) map.set(before.get(u)!, id);
    r.chrome.restart(map);
    const svc2 = r.make();
    await svc2.restore();
    await svc2.open({ kind: 'project', projectId: 'zeta' });
    expect(groupsOfProject(r, urlsOf(p)).size).toBe(1);
    expect(r.chrome.groups.size).toBe(1);
  });

  it('a browser restart (new tab and group ids) followed by restore keeps one group per project', async () => {
    const projects = [roster('r0'), roster('r1'), roster('r2'), roster('r3')];
    const r = rig(projects);
    await r.svc.setPreferences({ groupByProject: true, restoreMissingTabs: true, reuseExistingTabs: true });
    await r.svc.open({ kind: 'all' }, { confirmed: true });
    expect(r.chrome.groups.size).toBe(4);
    const before = new Map([...r.tabs.tabs].map(([id, u]) => [u, id]));
    r.tabs.restart();
    const map = new Map<number, number>();
    for (const [id, u] of r.tabs.tabs) map.set(before.get(u)!, id);
    r.chrome.restart(map);
    const svc2 = r.make();
    await svc2.restore();
    await svc2.open({ kind: 'all' }, { confirmed: true });
    expect(r.chrome.groups.size).toBe(4);
    for (const p of projects) expect(groupsOfProject(r, urlsOf(p)).size).toBe(1);
  });
});

describe('QA-BUG-196-D: tabs Chrome keeps refusing are grouped later without another save', () => {
  const setup = async () => {
    const p = roster('delta');
    const projects = [p];
    const r = rig(projects);
    await r.svc.setPreferences({ groupByProject: true });
    await r.svc.open({ kind: 'session', projectId: 'delta', sessionId: 'coordinator' });
    r.chrome.refuseNext = 1_000;
    await r.svc.open({ kind: 'project', projectId: 'delta' });
    const stranded = () => [...r.tabs.tabs].filter(([id, u]) => urlsOf(p).includes(u) && !r.chrome.tabGroup.has(id)).map(([id]) => id);
    expect(stranded()).toHaveLength(4);
    return { p, projects, r, stranded };
  };

  it('keeps waiting while refused, then joins the one group, also after a worker restart; no tab is opened or activated', async () => {
    const { p, r, stranded } = await setup();
    await r.svc.retryGrouping();
    expect(stranded()).toHaveLength(4);
    r.chrome.refuseNext = 0;
    const ops = r.tabs.ops.length;
    // A new instance: the waiting tabs come from storage.
    const svc2 = r.make();
    await svc2.retryGrouping();
    expect(stranded()).toEqual([]);
    expect(groupsOfProject(r, urlsOf(p)).size).toBe(1);
    expect(r.chrome.groups.size).toBe(1);
    expect(r.tabs.ops).toHaveLength(ops);
    // Nothing is waiting any more, so later alarms make no Chrome call.
    const calls = r.chrome.calls.length;
    await svc2.retryGrouping();
    expect(r.chrome.calls).toHaveLength(calls);
  });

  it('a refused group creation is retried too, and yields one titled group', async () => {
    const p = roster('eps');
    const r = rig([p]);
    await r.svc.setPreferences({ groupByProject: true });
    r.chrome.refuseJoinsOnly = false;
    r.chrome.refuseNext = 1;
    await r.svc.open({ kind: 'project', projectId: 'eps' });
    expect(r.chrome.groups.size).toBe(0);
    await r.svc.retryGrouping();
    expect([...r.chrome.groups.values()].map((g) => [g.title, g.tabs.size])).toEqual([['QA eps', 5]]);
  });

  it('never moves a tab the owner grouped meanwhile, nor pulls back a tab the owner took out', async () => {
    const { r, stranded } = await setup();
    r.chrome.refuseNext = 0;
    const mine = stranded()[0]!;
    const own = await r.chrome.port().group([mine]);
    await r.svc.retryGrouping();
    expect(r.chrome.tabGroup.get(mine)).toBe(own);
    expect(stranded()).toEqual([]);
    const taken = [...r.chrome.tabGroup].find(([, g]) => g !== own)![0];
    await r.chrome.port().ungroup!([taken]);
    await r.svc.retryGrouping();
    expect(stranded()).toEqual([taken]);
  });

  it('does not bring a group back after the owner closed or removed it, turned grouping off, or deleted the project', async () => {
    const undo: ((x: Awaited<ReturnType<typeof setup>>) => Promise<unknown>)[] = [
      ({ r }) => r.svc.closeGroup('delta'),
      async ({ r }) => {
        const [gid, g] = [...r.chrome.groups][0]!;
        await r.chrome.port().ungroup!([...g.tabs]);
        await r.svc.onGroupRemoved(gid);
      },
      ({ r }) => r.svc.setPreferences({ groupByProject: false }),
      async ({ projects }) => projects.splice(0),
    ];
    for (const act of undo) {
      const x = await setup();
      await act(x);
      x.r.chrome.refuseNext = 0;
      const calls = x.r.chrome.calls.length;
      await x.r.svc.retryGrouping();
      expect(x.r.chrome.calls).toHaveLength(calls);
    }
  });
});
