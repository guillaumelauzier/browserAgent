/**
 * Session tabs (#66) with every owner preference on: stale tabs after a
 * restart, the notice an automatic open leaves for the owner, reuse of an
 * address variant, and the start gate for a loop that is ready. Synthetic
 * URLs and a fake tab layer only; no browser, no network.
 */
import { describe, expect, it } from 'vitest';
import { conversationRef } from '../../src/research/loop/isolation';
import { authorizedStartGate, loopSessionTabProjects, SessionTabService } from '../../src/research/loop/sessionTabs';
import { planOpenSessions, type ConfiguredSessionTab, type SessionTabPreferences, type SessionTabProject } from '../../src/research/loop/SessionTabPlan';
import type { LoopProject } from '../../src/research/loop/types';
import { setup } from './loopHarness';
import { COORD, GEM, PPLX } from './loopFakes';
import { FakeTabs, MemoryArea } from './sessionTabFakes';

const ALL_ON: SessionTabPreferences = { autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: true };

const sess = (projectId: string, sessionId: string, platform: ConfiguredSessionTab['platform'], url: string): ConfiguredSessionTab => ({ projectId, sessionId, platform, url, enabled: true, role: sessionId === 'coordinator' ? 'coordinator' : 'researcher' });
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

function harness(projects: SessionTabProject[]) {
  const tabs = new FakeTabs();
  const store = new MemoryArea();
  const make = () => new SessionTabService({ tabs: tabs.port(), waitForLoad: async (id) => ({ url: tabs.tabs.get(id) ?? '' }), isAllowed: async () => true, store, listProjects: async () => projects, now: () => 1_000 });
  return { tabs, store, make, svc: make() };
}

describe('session tabs with every owner preference on', () => {
  it('a remembered tab that no longer exists (browser restart) is reported missing, not open', async () => {
    const h = harness([roster('alpha', 1)]);
    await h.svc.setPreferences({ ...ALL_ON, restoreMissingTabs: false });
    await h.svc.open({ kind: 'project', projectId: 'alpha' });
    h.tabs.tabs.clear(); // Chrome restarted without restoring its tabs; no onRemoved event was seen.
    const svc = h.make();
    await svc.reconcile();
    const status = await svc.status('alpha');
    expect(status.map((s) => s.state)).toEqual(['missing', 'missing', 'missing']);
    expect(status.every((s) => s.tabId === undefined && !s.owned)).toBe(true);
    // With restore off, nothing is reopened; the association stays for a later open.
    expect((await svc.restore()).opened).toBe(0);
    expect(h.tabs.tabs.size).toBe(0);
  });

  it('a standard 1 + 4 + 4 project is restored without confirmation (threshold 12)', async () => {
    const h = harness([roster('alpha')]);
    await h.svc.setPreferences(ALL_ON);
    await h.svc.open({ kind: 'project', projectId: 'alpha' });
    h.tabs.tabs.clear();
    const r = await h.make().restore();
    expect(r).toMatchObject({ executed: true, opened: 9 });
    expect(h.tabs.tabs.size).toBe(9);
  });

  it('a restore above 12 new tabs waits for the owner and leaves a notice; the owner’s confirmed open clears it', async () => {
    const h = harness([roster('alpha', 6)]);
    await h.svc.setPreferences(ALL_ON);
    await h.svc.open({ kind: 'project', projectId: 'alpha' }, { confirmed: true });
    h.tabs.tabs.clear();
    const svc = h.make();
    const r = await svc.restore();
    expect(r).toMatchObject({ executed: false, opened: 0 });
    expect(h.tabs.tabs.size).toBe(0);
    expect(await svc.notice('alpha')).toMatchObject({ trigger: 'restore', text: expect.stringContaining('13 new tabs would be opened') });
    expect(JSON.stringify(h.store.data)).not.toMatch(/fixture-alpha/);
    // The owner's confirmed open goes through and clears it.
    const ok = await svc.open({ kind: 'project', projectId: 'alpha' }, { confirmed: true });
    expect(ok.opened).toBe(13);
    expect(await svc.notice('alpha')).toBeUndefined();
  });

  it('a save that asks for a notice keeps the warning only for the projects held back', async () => {
    const h = harness([roster('alpha', 6), roster('beta', 1)]);
    await h.svc.setPreferences(ALL_ON);
    expect(await h.svc.afterSave('alpha', undefined, { recordNotice: true })).toMatch(/13 new tabs/);
    expect(await h.svc.afterSave('beta', undefined, { recordNotice: true })).toBeUndefined();
    expect((await h.svc.notice('alpha'))?.trigger).toBe('save');
    expect(await h.svc.notice('beta')).toBeUndefined();
    // Without the option (a loop save, whose response carries the warning) nothing is kept.
    const h2 = harness([roster('alpha', 6)]);
    await h2.svc.setPreferences(ALL_ON);
    await h2.svc.afterSave('alpha', undefined);
    expect(await h2.svc.notice('alpha')).toBeUndefined();
  });

  it('a tab on the same conversation with a trailing slash, query or fragment is reused, never duplicated', () => {
    const p = roster('alpha', 1);
    const existingTabs = [
      { id: 11, url: 'https://chatgpt.com/c/fixture-alpha-coord/' },
      { id: 12, url: 'https://www.perplexity.ai/search/fixture-alpha-p-0?utm=owner' },
      { id: 13, url: 'https://gemini.google.com/app/fixture-alpha-g-0#latest' },
    ];
    for (const trigger of ['user', 'save', 'restore'] as const) {
      const plan = planOpenSessions({ projects: [p], scope: { kind: 'project', projectId: 'alpha' }, existingTabs, associations: p.sessions.map((s) => ({ projectId: 'alpha', sessionId: s.sessionId, ref: conversationRef(s.url), owned: false, state: 'missing', updatedAt: 1 })), preferences: ALL_ON, trigger });
      expect(plan.newTabs).toBe(0);
      expect(plan.actions.map((a) => (a.kind === 'reuse' ? a.tabId : a.kind))).toEqual([11, 12, 13]);
    }
    // Another account on Gemini (/u/1/) is another conversation.
    const other = planOpenSessions({ projects: [p], scope: { kind: 'project', projectId: 'alpha' }, existingTabs: [{ id: 14, url: 'https://gemini.google.com/u/1/app/fixture-alpha-g-0' }], preferences: ALL_ON, trigger: 'save' });
    expect(other.newTabs).toBe(3);
  });
});

describe('the start gate for a loop that is ready', () => {
  const withService = async () => {
    const tabs = new FakeTabs();
    let svc: SessionTabService | undefined;
    const s = setup({ deps: { sessionTabs: { afterSave: (id, c) => svc!.afterSave(id, c), reconcile: () => svc!.reconcile() } } });
    svc = new SessionTabService({ tabs: tabs.port(), waitForLoad: async (id) => ({ url: tabs.tabs.get(id) ?? '' }), isAllowed: async () => true, store: new MemoryArea(), listProjects: async () => loopSessionTabProjects(await s.repo.listProjects()), now: () => 1 });
    await svc.setPreferences(ALL_ON);
    const p = await s.engine.create({ projectName: 'Synthetic project', coordinatorUrl: COORD, perplexity: { url: PPLX }, gemini: { url: GEM }, autoContinue: false });
    return { s, svc, p };
  };

  it('offers Start when the session check passed and the loop waits for the owner, never when it is blocked', async () => {
    const { s, svc, p } = await withService();
    const tabs = await svc.status(p.id);
    expect(tabs.map((t) => t.state)).toEqual(['open', 'open', 'open']);
    const ready: LoopProject = { ...p, initializedAt: 1, status: 'awaiting_user', phase: 'ready' };
    expect(authorizedStartGate(ready, ALL_ON, tabs)).toEqual({ allowed: true, reasons: [] });
    expect(authorizedStartGate({ ...ready, blockedReason: 'Synthetic block.' }, ALL_ON, tabs).allowed).toBe(false);
    expect(authorizedStartGate({ ...ready, phase: 'confirming_config' }, ALL_ON, tabs).allowed).toBe(false);
    expect(authorizedStartGate({ ...ready, phase: 'researching' }, ALL_ON, tabs).allowed).toBe(false);
    expect(authorizedStartGate({ ...ready, status: 'running' }, ALL_ON, tabs).allowed).toBe(false);
    // The gate is advice for the dashboard: computing it started nothing.
    expect((await s.repo.getProject(p.id))?.status).toBe('draft');
    expect(s.world.calls).toEqual([]);
  });
});
