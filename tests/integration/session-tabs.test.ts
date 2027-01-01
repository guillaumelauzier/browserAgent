/**
 * Session tabs (#66): executor and engine integration. Synthetic URLs and a
 * fake tab layer only; no browser, no network.
 */
import { describe, expect, it } from 'vitest';
import { sameConversation } from '../../src/research/loop/identity';
import { conversationRef } from '../../src/research/loop/isolation';
import { authorizedStartGate, loopSessionTabProjects, SessionTabService, type SessionTabServiceDeps } from '../../src/research/loop/sessionTabs';
import { DEFAULT_SESSION_TAB_PREFERENCES, type ConfiguredSessionTab, type SessionTabProject } from '../../src/research/loop/SessionTabPlan';
import type { LoopProject } from '../../src/research/loop/types';
import type { TabInfo } from '../../src/shared/types/results';
import { setup } from './loopHarness';
import { COORD, GEM, PPLX } from './loopFakes';

class FakeTabs {
  private next = 1;
  readonly tabs = new Map<number, string>();
  readonly ops: string[] = [];
  /** url → where the page lands instead (sign-in, another chat). */
  readonly redirects = new Map<string, string>();
  /** Ids of tabs the user opened themselves. */
  readonly userTabs = new Set<number>();

  userOpen(url: string): number {
    const id = this.next++;
    this.tabs.set(id, url);
    this.userTabs.add(id);
    return id;
  }
  /** A browser restart: every tab comes back with a new id. */
  restart(): void {
    const urls = [...this.tabs.values()];
    this.tabs.clear();
    this.next += 100;
    for (const u of urls) this.tabs.set(this.next++, u);
  }
  private info(id: number): TabInfo {
    const url = this.tabs.get(id);
    if (url === undefined) throw new Error('TAB_NOT_FOUND');
    return { id, windowId: 1, url, title: '', active: false, status: 'complete', agentControlled: false };
  }
  port(): SessionTabServiceDeps['tabs'] {
    return {
      get: async (id) => this.info(id),
      list: async () => [...this.tabs.keys()].map((id) => this.info(id)),
      open: async (url, active) => {
        const id = this.next++;
        this.ops.push(`open:${active ? 'active' : 'background'}`);
        this.tabs.set(id, this.redirects.get(url) ?? url);
        return this.info(id);
      },
      close: async (id) => {
        this.ops.push(`close:${id}`);
        this.tabs.delete(id);
      },
      activate: async (id) => {
        this.ops.push(`activate:${id}`);
        return this.info(id);
      },
    };
  }
}

class MemoryArea {
  data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
}

const sess = (projectId: string, sessionId: string, platform: ConfiguredSessionTab['platform'], url: string, enabled = true): ConfiguredSessionTab => ({ projectId, sessionId, platform, url, enabled, role: sessionId === 'coordinator' ? 'coordinator' : 'researcher' });
const roster = (id: string, per = 4): SessionTabProject => ({
  id,
  name: `Synthetic ${id}`,
  enabled: true,
  sessions: [
    sess(id, 'coordinator', 'chatgpt', `https://chatgpt.com/c/fixture-${id}-coord`),
    ...Array.from({ length: per }, (_, i) => sess(id, `perplexity-${i}`, 'perplexity', `https://www.perplexity.ai/search/fixture-${id}-p-${i}`)),
    ...Array.from({ length: per }, (_, i) => sess(id, `gemini-${i}`, 'gemini', `https://gemini.google.com/app/fixture-${id}-g-${i}`)),
  ],
});

function harness(projects: SessionTabProject[], over: Partial<SessionTabServiceDeps> = {}) {
  const tabs = new FakeTabs();
  const store = new MemoryArea();
  const grouped: { tabIds: number[]; groupId?: number }[] = [];
  const blockers = new Map<string, 'login' | 'captcha'>();
  const deps: SessionTabServiceDeps = {
    tabs: tabs.port(),
    waitForLoad: async (id) => ({ url: tabs.tabs.get(id) ?? '' }),
    isAllowed: async (url) => !url.includes('blocked'),
    inspect: async (id) => {
      const url = tabs.tabs.get(id) ?? '';
      const kind = [...blockers].find(([u]) => sameConversation(u, url))?.[1];
      return kind ? { blocker: { kind, message: 'synthetic' } } : {};
    },
    groups: {
      group: async (tabIds, groupId) => {
        grouped.push({ tabIds, ...(groupId !== undefined && { groupId }) });
        return groupId ?? 900 + grouped.length;
      },
    },
    store,
    listProjects: async () => projects,
    now: () => 1_000,
    limits: { confirmAbove: 9, maxPerBatch: 30 },
    ...over,
  };
  const make = () => new SessionTabService(deps);
  return { tabs, store, grouped, blockers, svc: make(), make, projects };
}

describe('SessionTabService', () => {
  it('opens 1 coordinator + 4 Perplexity + 4 Gemini in background tabs and records owned associations', async () => {
    const h = harness([roster('alpha')]);
    const r = await h.svc.open({ kind: 'project', projectId: 'alpha' });
    expect(r.executed).toBe(true);
    expect(r.opened).toBe(9);
    expect(h.tabs.ops.filter((o) => o === 'open:background')).toHaveLength(9);
    const status = await h.svc.status('alpha');
    expect(status).toHaveLength(9);
    expect(status.every((s) => s.state === 'open' && s.owned && s.tabId !== undefined)).toBe(true);
    // Stored associations carry references, never the conversation URLs.
    expect(JSON.stringify(h.store.data)).not.toMatch(/fixture-alpha/);
  });

  it('expansion beyond four needs the owner to confirm the bulk preview', async () => {
    const h = harness([roster('alpha', 6)]);
    const first = await h.svc.open({ kind: 'project', projectId: 'alpha' });
    expect(first.executed).toBe(false);
    expect(first.plan.requiresConfirmation).toBe(true);
    expect(first.plan.newTabs).toBe(13);
    expect(h.tabs.tabs.size).toBe(0);
    const confirmed = await h.svc.open({ kind: 'project', projectId: 'alpha' }, { confirmed: true });
    expect(confirmed.opened).toBe(13);
    // Automatic triggers can never confirm a large batch themselves.
    const h2 = harness([roster('beta', 6)]);
    await h2.svc.setPreferences({ autoOpenOnSave: true });
    expect(await h2.svc.afterSave('beta', undefined)).toMatch(/confirm/);
    expect(h2.tabs.tabs.size).toBe(0);
  });

  it('two concurrent projects: all enabled projects at once, grouped per project when enabled', async () => {
    const h = harness([roster('alpha', 1), roster('beta', 1)]);
    await h.svc.setPreferences({ groupByProject: true });
    const r = await h.svc.open({ kind: 'all' });
    expect(r.opened).toBe(6);
    expect(h.grouped.map((g) => g.tabIds.length)).toEqual([3, 3]);
    // A second batch for a project joins the project's existing group.
    h.projects[0]!.sessions.push(sess('alpha', 'gemini-9', 'gemini', 'https://gemini.google.com/app/fixture-alpha-g-9'));
    await h.svc.open({ kind: 'project', projectId: 'alpha' });
    expect(h.grouped.at(-1)).toEqual({ tabIds: [7], groupId: 901 });
  });

  it('#196: two concurrent opens for one project create exactly one tab group', async () => {
    // Four concurrent single-session opens for one project: exactly one call creates a group, the rest join it.
    const one = harness([roster('beta', 2)]);
    await one.svc.setPreferences({ groupByProject: true });
    await Promise.all(['perplexity-0', 'gemini-0', 'perplexity-1', 'gemini-1'].map((sessionId) => one.svc.open({ kind: 'session', projectId: 'beta', sessionId })));
    expect(one.grouped.filter((g) => g.groupId === undefined)).toHaveLength(1);
    expect(new Set(one.grouped.map((g) => g.groupId ?? 901))).toEqual(new Set([901]));
  });

  it('#196: a remembered group that refuses tabs for a moment is retried, never duplicated', async () => {
    const calls: { tabIds: number[]; groupId?: number }[] = [];
    let refuse = 2;
    const h = harness([roster('alpha', 2)], {
      sleep: async () => undefined,
      groups: {
        group: async (tabIds, groupId) => {
          calls.push({ tabIds, ...(groupId !== undefined && { groupId }) });
          if (groupId !== undefined && refuse-- > 0) throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
          return groupId ?? 500;
        },
        exists: async () => true,
      },
    });
    await h.svc.setPreferences({ groupByProject: true });
    await h.svc.open({ kind: 'session', projectId: 'alpha', sessionId: 'perplexity-0' });
    await h.svc.open({ kind: 'session', projectId: 'alpha', sessionId: 'gemini-0' });
    expect(calls.filter((c) => c.groupId === undefined)).toHaveLength(1);
    expect(calls.at(-1)).toEqual({ tabIds: [2], groupId: 500 });
    // A group that keeps refusing while it still exists leaves the tab ungrouped rather than starting a second group.
    refuse = 99;
    await h.svc.open({ kind: 'session', projectId: 'alpha', sessionId: 'perplexity-1' });
    expect(calls.filter((c) => c.groupId === undefined)).toHaveLength(1);
    // A group that is gone (the owner closed it) is replaced by one new group.
    const gone = harness([roster('beta', 2)], {
      sleep: async () => undefined,
      groups: { group: async (_t, groupId) => (groupId !== undefined ? Promise.reject(new Error('No group with id')) : 600 + calls.length), exists: async () => false },
    });
    await gone.svc.setPreferences({ groupByProject: true });
    await gone.svc.open({ kind: 'session', projectId: 'beta', sessionId: 'perplexity-0' });
    await gone.svc.open({ kind: 'session', projectId: 'beta', sessionId: 'gemini-0' });
    expect(Object.keys(((await gone.store.get('loop.sessionTabs'))['loop.sessionTabs'] as { groups: object }).groups)).toEqual(['beta']);
  });

  it('names each project group with its sanitized display name, and degrades to untitled groups without chrome.tabGroups', async () => {
    const titles: { groupId: number; title: string }[] = [];
    const grouped: number[][] = [];
    const groups = {
      group: async (tabIds: number[], groupId?: number) => {
        grouped.push(tabIds);
        return groupId ?? 700 + grouped.length;
      },
    };
    const alpha = { ...roster('alpha', 1), name: 'Synthetic Alpha https://chatgpt.com/c/fixture-alpha-coord' };
    const beta = { ...roster('beta', 1), name: `Synthetic Beta ${'x'.repeat(60)} 1FixtureDriveIdAbcdefghijklmnopq` };
    const h = harness([alpha, beta], { groups: { ...groups, title: async (groupId, title) => void titles.push({ groupId, title }) } });
    await h.svc.setPreferences({ groupByProject: true });
    expect((await h.svc.open({ kind: 'all' })).opened).toBe(6);
    expect(titles.map((t) => t.groupId)).toEqual([701, 702]);
    expect(titles[0]!.title).toBe('Synthetic Alpha');
    expect([...titles[1]!.title].length).toBeLessThanOrEqual(40);
    expect(titles[1]!.title.startsWith('Synthetic Beta')).toBe(true);
    for (const t of titles) expect(t.title).not.toMatch(/https?:|\/|chatgpt|fixture|Drive/i);
    // A failing title (e.g. the group was closed meanwhile) does not fail the open.
    const failing = harness([roster('gamma', 1)], { groups: { ...groups, title: async () => Promise.reject(new Error('No group with id')) } });
    await failing.svc.setPreferences({ groupByProject: true });
    expect((await failing.svc.open({ kind: 'all' })).opened).toBe(3);
    // Without chrome.tabGroups (no title function) tabs are still grouped and opened.
    grouped.length = 0;
    const untitled = harness([roster('delta', 1)], { groups });
    await untitled.svc.setPreferences({ groupByProject: true });
    const r = await untitled.svc.open({ kind: 'all' });
    expect(r.opened).toBe(3);
    expect(r.warning).toBeUndefined();
    expect(grouped).toHaveLength(1);
  });

  it('with the default limits, a 1 + 4 + 4 project opens on save without confirmation; 1 + 6 + 6 waits', async () => {
    const h = harness([roster('alpha')], { limits: undefined });
    await h.svc.setPreferences({ autoOpenOnSave: true });
    expect(await h.svc.afterSave('alpha', undefined)).toBeUndefined();
    expect(h.tabs.tabs.size).toBe(9);
    const big = harness([roster('beta', 6)], { limits: undefined });
    await big.svc.setPreferences({ autoOpenOnSave: true });
    expect(await big.svc.afterSave('beta', undefined)).toMatch(/13 new tabs would be opened/);
    expect(big.tabs.tabs.size).toBe(0);
  });

  it('reuses existing user tabs without taking ownership, and never closes them', async () => {
    const h = harness([roster('alpha', 1)]);
    const userTab = h.tabs.userOpen('https://chatgpt.com/c/fixture-alpha-coord');
    const unrelated = h.tabs.userOpen('https://example.com/unrelated');
    const r = await h.svc.open({ kind: 'project', projectId: 'alpha' });
    expect(r.reused).toBe(1);
    expect(r.opened).toBe(2);
    const coord = (await h.svc.status('alpha')).find((s) => s.sessionId === 'coordinator');
    expect(coord).toMatchObject({ tabId: userTab, owned: false, state: 'open' });
    const closed = await h.svc.close('alpha');
    expect(closed).toEqual({ closed: 2, kept: 1 });
    expect(h.tabs.tabs.has(userTab)).toBe(true);
    expect(h.tabs.tabs.has(unrelated)).toBe(true);
  });

  it('a single explicit open focuses the tab only when background opening is off', async () => {
    const h = harness([roster('alpha', 1)]);
    await h.svc.open({ kind: 'session', projectId: 'alpha', sessionId: 'coordinator' });
    expect(h.tabs.ops).toEqual(['open:background']);
    await h.svc.setPreferences({ openInBackground: false });
    await h.svc.open({ kind: 'session', projectId: 'alpha', sessionId: 'coordinator' });
    expect(h.tabs.ops.at(-1)).toMatch(/^activate:/);
    await h.svc.open({ kind: 'session', projectId: 'alpha', sessionId: 'coordinator' }, { forceNewTab: true });
    expect(h.tabs.ops.at(-1)).toBe('open:active');
  });

  it('repeated saves are idempotent', async () => {
    const h = harness([roster('alpha')]);
    await h.svc.setPreferences({ autoOpenOnSave: true });
    expect(await h.svc.afterSave('alpha', undefined)).toBeUndefined();
    expect(await h.svc.afterSave('alpha', undefined)).toBeUndefined();
    expect(await h.svc.afterSave('alpha', undefined)).toBeUndefined();
    expect(h.tabs.tabs.size).toBe(9);
    expect(h.tabs.ops.filter((o) => o.startsWith('open'))).toHaveLength(9);
  });

  it('auto-open on save is off by default and a project choice overrides the preference', async () => {
    const h = harness([roster('alpha', 1)]);
    expect(await h.svc.afterSave('alpha', undefined)).toBeUndefined();
    expect(h.tabs.tabs.size).toBe(0);
    await h.svc.afterSave('alpha', true);
    expect(h.tabs.tabs.size).toBe(3);
  });

  it('a closed tab is marked missing and restored only when the owner enabled it', async () => {
    const h = harness([roster('alpha', 1)]);
    await h.svc.open({ kind: 'project', projectId: 'alpha' });
    const coord = (await h.svc.status('alpha')).find((s) => s.sessionId === 'coordinator')!;
    h.tabs.tabs.delete(coord.tabId!);
    await h.svc.onTabRemoved(coord.tabId!);
    expect((await h.svc.status('alpha')).find((s) => s.sessionId === 'coordinator')).toMatchObject({ state: 'missing', owned: false });
    expect((await h.svc.restore()).opened).toBe(0);
    expect(h.tabs.tabs.size).toBe(2);
    await h.svc.setPreferences({ restoreMissingTabs: true });
    expect((await h.svc.restore()).opened).toBe(1);
    expect(h.tabs.tabs.size).toBe(3);
  });

  it('after a browser restart, restored tabs are adopted by URL instead of duplicated', async () => {
    const h = harness([roster('alpha')]);
    await h.svc.setPreferences({ restoreMissingTabs: true });
    await h.svc.open({ kind: 'project', projectId: 'alpha' });
    h.tabs.restart();
    // A fresh service instance (worker restart) over the same local store.
    const svc = h.make();
    const r = await svc.restore();
    expect(r.opened).toBe(0);
    expect(r.reused).toBe(9);
    expect(h.tabs.tabs.size).toBe(9);
    const ids = new Set([...h.tabs.tabs.keys()]);
    expect((await svc.status('alpha')).every((s) => s.tabId !== undefined && ids.has(s.tabId))).toBe(true);
  });

  it('drops ownership of reused tab IDs and adopts only an exact restored conversation', async () => {
    const project = roster('alpha', 1);
    const h = harness([project]);
    await h.svc.open({ kind: 'project', projectId: 'alpha' });
    const before = await h.svc.status('alpha');
    const coordinator = before.find((s) => s.sessionId === 'coordinator')!;
    const researcher = before.find((s) => s.sessionId === 'gemini-0')!;
    const unrelated = 'https://gemini.google.com/app/fixture-other-project';
    h.tabs.tabs.set(coordinator.tabId!, unrelated);
    h.tabs.tabs.set(researcher.tabId!, unrelated);
    const restored = h.tabs.userOpen(project.sessions[0]!.url);
    const service = h.make();
    const ops = [...h.tabs.ops];
    const after = await service.status('alpha');
    expect(after.find((s) => s.sessionId === 'coordinator')).toMatchObject({ tabId: restored, owned: false, state: 'open' });
    const held = after.find((s) => s.sessionId === 'gemini-0')!;
    expect(held).toMatchObject({ owned: false, state: 'needs_attention', attention: 'unexpected_navigation' });
    expect(held.tabId).toBeUndefined();
    expect(h.tabs.ops).toEqual(ops);
  });

  it('sign-in, CAPTCHA and unexpected navigation mark the session as needing attention', async () => {
    const h = harness([roster('alpha', 1)]);
    h.tabs.redirects.set('https://chatgpt.com/c/fixture-alpha-coord', 'https://auth.example.test/login');
    h.blockers.set('https://www.perplexity.ai/search/fixture-alpha-p-0', 'captcha');
    const r = await h.svc.open({ kind: 'project', projectId: 'alpha' });
    expect(r.needsAttention).toBe(2);
    expect(r.warning).toMatch(/Nothing was sent/);
    const status = await h.svc.status('alpha');
    expect(status.find((s) => s.sessionId === 'coordinator')).toMatchObject({ state: 'needs_attention', attention: 'login' });
    expect(status.find((s) => s.sessionId === 'perplexity-0')).toMatchObject({ state: 'needs_attention', attention: 'captcha' });
    // The Gemini tab later leaves its conversation.
    const gem = status.find((s) => s.sessionId === 'gemini-0')!;
    await h.svc.onTabNavigated(gem.tabId!, 'https://gemini.google.com/app/fixture-someone-else');
    expect((await h.svc.status('alpha')).find((s) => s.sessionId === 'gemini-0')).toMatchObject({ state: 'needs_attention', attention: 'unexpected_navigation' });
    // Paused sessions are not reopened automatically.
    await h.svc.setPreferences({ autoOpenOnSave: true, restoreMissingTabs: true });
    const before = h.tabs.ops.length;
    await h.svc.afterSave('alpha', undefined);
    await h.svc.restore();
    expect(h.tabs.ops.length).toBe(before);
  });

  it('refuses invalid, non-HTTPS, unknown-host and duplicate destinations without opening anything', async () => {
    for (const url of ['http://chatgpt.com/c/fixture-insecure', 'https://chat.example.test/c/fixture-unknown', 'https://chatgpt.com/']) {
      const p = roster('alpha', 1);
      p.sessions[0] = { ...p.sessions[0]!, url };
      const h = harness([p]);
      const r = await h.svc.open({ kind: 'project', projectId: 'alpha' });
      expect(r.executed, url).toBe(false);
      expect(h.tabs.tabs.size).toBe(0);
    }
    const a = roster('alpha', 1);
    const b = roster('beta', 1);
    b.sessions[2] = { ...b.sessions[2]!, url: a.sessions[2]!.url };
    const h = harness([a, b]);
    expect((await h.svc.open({ kind: 'all' })).executed).toBe(false);
    expect(h.tabs.tabs.size).toBe(0);
  });

  it('the domain policy is checked again before each tab opens', async () => {
    const p = roster('alpha', 1);
    p.sessions[1] = { ...p.sessions[1]!, url: 'https://www.perplexity.ai/search/fixture-blocked' };
    const h = harness([p]);
    const r = await h.svc.open({ kind: 'project', projectId: 'alpha' });
    expect(r.opened).toBe(2);
    expect((await h.svc.status('alpha')).find((s) => s.sessionId === 'perplexity-0')).toMatchObject({ state: 'needs_attention', attention: 'blocked_by_policy' });
  });

  it('wrong account: a Gemini session bound to another account is refused', async () => {
    const p = roster('alpha', 0);
    p.sessions.push({ ...sess('alpha', 'gemini-0', 'gemini', 'https://gemini.google.com/u/1/app/fixture-acct'), account: 'u0' });
    const h = harness([p]);
    const r = await h.svc.open({ kind: 'project', projectId: 'alpha' });
    expect(r.executed).toBe(false);
    expect(r.plan.preview.find((x) => x.sessionId === 'gemini-0')?.reason).toBe('wrong_account');
  });

  it('a changed coordinator conversation (rollover or edit) re-points the association and leaves the old tab open', async () => {
    const h = harness([roster('alpha', 0)]);
    await h.svc.open({ kind: 'project', projectId: 'alpha' });
    const old = (await h.svc.status('alpha'))[0]!;
    h.projects[0]!.sessions[0] = { ...h.projects[0]!.sessions[0]!, url: 'https://chatgpt.com/c/fixture-alpha-coord-gen2' };
    await h.svc.reconcile();
    const now = (await h.svc.status('alpha'))[0]!;
    expect(now).toMatchObject({ state: 'missing', owned: false, ref: conversationRef('https://chatgpt.com/c/fixture-alpha-coord-gen2') });
    expect(now.tabId).toBeUndefined();
    expect(h.tabs.tabs.has(old.tabId!)).toBe(true);
    await h.svc.open({ kind: 'project', projectId: 'alpha' });
    expect(h.tabs.tabs.size).toBe(2);
    // Closing now closes only the new session tab; the previous generation's tab stays.
    await h.svc.close('alpha');
    expect([...h.tabs.tabs.keys()]).toEqual([old.tabId]);
  });

  it('removed sessions lose their association', async () => {
    const h = harness([roster('alpha', 1)]);
    await h.svc.open({ kind: 'project', projectId: 'alpha' });
    h.projects[0]!.sessions.pop();
    await h.svc.reconcile();
    expect(await h.svc.status('alpha')).toHaveLength(2);
  });
});

describe('research loop integration', () => {
  const withService = () => {
    const tabs = new FakeTabs();
    const store = new MemoryArea();
    let svc: SessionTabService | undefined;
    const s = setup({ deps: { sessionTabs: { afterSave: (id, c) => svc!.afterSave(id, c), reconcile: () => svc!.reconcile() } } });
    svc = new SessionTabService({ tabs: tabs.port(), waitForLoad: async (id) => ({ url: tabs.tabs.get(id) ?? '' }), isAllowed: async () => true, store, listProjects: async () => loopSessionTabProjects(await s.repo.listProjects()), now: () => 1 });
    return { s, svc, tabs };
  };

  it('opening tabs (even with every owner preference on) sends no prompt, records no turn and starts nothing', async () => {
    const { s, svc, tabs } = withService();
    await svc.setPreferences({ autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: true });
    const p = await s.engine.create({ projectName: 'Synthetic project', coordinatorUrl: COORD, perplexity: { url: PPLX }, gemini: { url: GEM } });
    await svc.open({ kind: 'all' });
    await svc.restore();
    expect(tabs.tabs.size).toBe(3);
    expect(p.tabOpenWarning).toBeUndefined();
    const detail = (await s.repo.detail(p.id))!;
    expect(detail.project.status).toBe('draft');
    expect(detail.project.phase).toBe('configured');
    expect(detail.turns).toEqual([]);
    expect(detail.rounds).toEqual([]);
    // The chat driver (typing, sending, inspecting) was never used.
    expect(s.world.calls).toEqual([]);
    for (const url of [COORD, PPLX, GEM]) expect(s.world.userTexts(url)).toHaveLength(0);
  });

  it('the start gate only opens once every existing gate passes, and never starts by itself', async () => {
    const { s, svc } = withService();
    const p = await s.engine.create({ projectName: 'Synthetic project', coordinatorUrl: COORD, perplexity: { url: PPLX }, gemini: { url: GEM }, autoContinue: false });
    const gate = (q: LoopProject, prefs = DEFAULT_SESSION_TAB_PREFERENCES) => svc.status(q.id).then((t) => authorizedStartGate(q, prefs, t));
    const on = { ...DEFAULT_SESSION_TAB_PREFERENCES, startAuthorizedResearch: true };
    expect((await gate(p)).reasons.join(' ')).toMatch(/turned off/);
    let g = await gate(p, on);
    expect(g.allowed).toBe(false);
    expect(g.reasons.join(' ')).toMatch(/not been initialised/);
    expect(g.reasons.join(' ')).toMatch(/open the session tab first/);
    await svc.open({ kind: 'project', projectId: p.id });
    const initialised: LoopProject = { ...p, initializedAt: 1 };
    g = await gate(initialised, on);
    expect(g).toEqual({ allowed: true, reasons: [] });
    // Unbounded continuous mode is not a budget.
    expect((await gate({ ...initialised, autoContinue: true }, on)).allowed).toBe(false);
    expect((await gate({ ...initialised, autoContinue: true, autoContinueLimit: 3 }, on)).allowed).toBe(true);
    expect((await gate({ ...initialised, status: 'running' }, on)).allowed).toBe(false);
    // Computing the gate changed nothing.
    expect((await s.repo.getProject(p.id))?.status).toBe('draft');
    expect(s.world.calls).toEqual([]);
  });

  it('save-time warnings from the service reach the project without URLs', async () => {
    const { s, svc } = withService();
    await svc.setPreferences({ autoOpenOnSave: true });
    const p = await s.engine.create({ projectName: 'Synthetic project', coordinatorUrl: 'https://chatgpt.com/c/fixture-only-coord' });
    expect(p.tabOpenWarning).toBeUndefined();
    // Large batch on save → waits for confirmation from the dashboard (limits forced low).
    const tight = new SessionTabService({ tabs: new FakeTabs().port(), waitForLoad: async () => ({ url: '' }), isAllowed: async () => true, store: new MemoryArea(), listProjects: async () => loopSessionTabProjects(await s.repo.listProjects()), limits: { confirmAbove: 0 } });
    await tight.setPreferences({ autoOpenOnSave: true });
    const warning = await tight.afterSave(p.id, undefined);
    expect(warning).toMatch(/confirm/);
    expect(warning).not.toMatch(/https?:/);
  });
});

describe('loop routes for session tabs', () => {
  it('validate the scope and never return conversation URLs to the UI', async () => {
    const { routeLoop } = await import('../../src/background/loopRoutes');
    const h = harness([roster('alpha', 1)]);
    const deps = { engine: {} as never, google: {} as never, sessionTabs: h.svc };
    const preview = await routeLoop({ type: 'loopTabsPreview', scope: { kind: 'project', projectId: 'alpha' } }, deps);
    expect(Object.keys(preview as object)).not.toContain('actions');
    expect(JSON.stringify(preview)).not.toMatch(/https?:/);
    const opened = await routeLoop({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: 'alpha' } }, deps);
    expect(JSON.stringify(opened)).not.toMatch(/https?:/);
    await expect(routeLoop({ type: 'loopTabsOpen', scope: { kind: 'evil' } as never }, deps)).rejects.toThrow(/scope/);
    await expect(routeLoop({ type: 'loopTabsPreview', scope: { kind: 'project', projectId: '<script>' } }, deps)).rejects.toThrow(/scope/);
    await expect(routeLoop({ type: 'loopTabsPrefs' }, { engine: {} as never, google: {} as never })).rejects.toThrow(/not available/);
  });
});
