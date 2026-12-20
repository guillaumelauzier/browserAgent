/**
 * Research tab control centre, end to end through the loopTabs* routes, the
 * session tab service and the loop engine: restart re-binding, duplicate
 * prevention, opening and importing links, assigning tabs to loops and
 * researcher pools, selected-tab execution through the authorized start
 * gate, per-project and per-session pause. Synthetic URLs, fake tabs and
 * fake chat pages only; nothing here reaches a network.
 */
import { describe, expect, it } from 'vitest';
import { routeLoop } from '../../src/background/loopRoutes';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { loopSessionTabProjects, SessionTabService } from '../../src/research/loop/sessionTabs';
import { sessionTabProjectsFor } from '../../src/research/loop/sessionTabPool';
import { MemoryLeaseStore } from '../../src/research/orchestration/leases';
import { createProject } from '../../src/research/orchestration/registry';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemoryRolloverStore, RolloverManager } from '../../src/research/orchestration/rollover';
import { MemorySchedulerStateStore } from '../../src/research/orchestration/scheduler';
import type { UiRequest, UiResponseMap } from '../../src/shared/types/messages';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';
import { FOLDER_ID, SHEET_ID, T0, chatgptUrl, geminiUrl, perplexityUrl, seqRandom } from '../orchestrationFixtures';
import { COORD, Clock, FakeChatWorld, FakeDrive as LegacyDrive, GEM, PPLX, isNext } from './loopFakes';
import { setup, until } from './loopHarness';
import { FakeTabs, MemoryArea } from './sessionTabFakes';

type Res<T extends UiRequest['type']> = UiResponseMap[T];

function centre(s: ReturnType<typeof setup>) {
  const tabs = new FakeTabs();
  const store = new MemoryArea();
  const svc = new SessionTabService({
    tabs: tabs.port(),
    waitForLoad: async (id) => ({ url: tabs.tabs.get(id) ?? '' }),
    isAllowed: async (url) => !url.includes('blocked'),
    store,
    listProjects: async () => loopSessionTabProjects(await s.repo.listProjects()),
    now: s.clock.now,
  });
  const deps = { engine: s.engine, google: {} as never, sessionTabs: svc };
  const call = <T extends UiRequest['type']>(req: Extract<UiRequest, { type: T }>) => routeLoop(req as never, deps) as Promise<Res<T>>;
  return { tabs, store, svc, call };
}

const inserts = (s: ReturnType<typeof setup>, url: string) => s.world.calls.filter((c) => c.op === 'insert' && c.url === url).length;

describe('tab control centre: inventory, restart and duplicates', () => {
  it('re-binds every session to the tabs Chrome restored with new ids, without reopening or duplicating them', async () => {
    const s = setup({ userUrls: true });
    const c = centre(s);
    const a = await s.create();
    const opened = await c.call({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: a.id } });
    expect(opened.opened).toBe(3);
    const before = (await c.svc.status(a.id)).map((x) => x.tabId);

    c.tabs.restart();
    const inv = await c.call({ type: 'loopTabsInventory' });
    expect(inv.inventory.tabs).toHaveLength(3);
    expect(inv.inventory.tabs.every((t) => t.mapping?.projectId === a.id && t.mapping.via === 'association')).toBe(true);
    expect(inv.inventory.missing).toEqual([]);
    const after = await c.svc.status(a.id);
    expect(after.every((x) => x.state === 'open' && x.tabId !== undefined && !before.includes(x.tabId))).toBe(true);
    // Adopted, never owned: the extension will not close a tab it can no longer prove it opened.
    expect(after.every((x) => x.owned === false)).toBe(true);
    // The start gate counts the re-bound tabs as open.
    const p = inv.projects.find((x) => x.id === a.id)!;
    expect(p.gate.reasons.some((r) => /open the session tab/.test(r))).toBe(false);
    // Opening the project again reuses them: no new tab.
    const again = await c.call({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: a.id } });
    expect(again.opened).toBe(0);
    expect(c.tabs.tabs.size).toBe(3);
    // Nothing was typed anywhere.
    expect(s.world.calls.filter((x) => x.op === 'insert' || x.op === 'submit')).toHaveLength(0);
  });

  it('never opens a second tab on an open conversation; closes only confirmed duplicates', async () => {
    const s = setup({ userUrls: true });
    const c = centre(s);
    const a = await s.create();
    await c.call({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: a.id } });
    const dup = c.tabs.userOpen(`${PPLX}#again`);
    const other = c.tabs.userOpen('https://example.test/unrelated');

    const r = await c.call({ type: 'loopTabsOpenUrl', url: PPLX });
    expect(r.reused).toBe(true);
    expect(c.tabs.tabs.size).toBe(5);

    const inv = await c.call({ type: 'loopTabsInventory' });
    expect(inv.inventory.duplicates).toBe(1);
    expect(inv.inventory.tabs.find((t) => t.tabId === dup)!.duplicateOf).toBeDefined();
    await expect(c.call({ type: 'loopTabsCloseDuplicates', tabIds: [dup], confirmed: false })).rejects.toThrow(/Confirm/);
    const closed = await c.call({ type: 'loopTabsCloseDuplicates', tabIds: inv.inventory.tabs.map((t) => t.tabId), confirmed: true });
    expect(closed).toEqual({ closed: 1, kept: 4 });
    expect(c.tabs.tabs.has(other)).toBe(true);
    expect(c.tabs.tabs.has(dup)).toBe(false);
  });

  it('opens supported provider links only, checks the domain policy again, and imports a list with a preview and confirmation', async () => {
    const s = setup({ userUrls: true });
    const c = centre(s);
    await expect(c.call({ type: 'loopTabsOpenUrl', url: 'https://example.test/page' })).rejects.toThrow(/Only ChatGPT, Perplexity and Gemini/);
    await expect(c.call({ type: 'loopTabsOpenUrl', url: 'https://www.perplexity.ai/search/synthetic-blocked-0001' })).rejects.toThrow(/domain policy/);
    expect((await c.call({ type: 'loopTabsOpenUrl', url: 'https://chatgpt.com/' })).reused).toBe(false);

    c.tabs.userOpen(GEM);
    const list = [perplexityUrl('import-1'), perplexityUrl('import-1'), geminiUrl('import-2'), GEM, 'https://www.perplexity.ai/search/synthetic-blocked-0002'].join('\n');
    const preview = await c.call({ type: 'loopTabsImportPreview', text: list });
    expect(preview.rows.map((x) => x.status)).toEqual(['open', 'duplicate_in_list', 'open', 'already_open', 'open']);
    expect(JSON.stringify(preview)).not.toContain('import-1');
    const before = c.tabs.tabs.size;
    const done = await c.call({ type: 'loopTabsImport', text: list });
    expect(done).toMatchObject({ executed: true, opened: 2, blocked: 1 });
    expect(c.tabs.tabs.size).toBe(before + 2);
    // Every imported tab opened in the background.
    expect(c.tabs.ops.slice(-2)).toEqual(['open:background', 'open:background']);

    // Above the threshold (12): nothing opens until the owner confirms.
    const many = Array.from({ length: 13 }, (_, i) => perplexityUrl(`bulk-${String(i).padStart(2, '0')}`)).join('\n');
    const held = await c.call({ type: 'loopTabsImport', text: many });
    expect(held.executed).toBe(false);
    expect(held.warning).toMatch(/13 new tabs/);
    expect((await c.call({ type: 'loopTabsImport', text: many, confirmed: true })).opened).toBe(13);
    expect(s.world.calls.filter((x) => x.op === 'insert')).toHaveLength(0);
  });
});

describe('tab control centre: assigning tabs', () => {
  it('assigns an open conversation to an unlinked loop through its configuration, refusing conflicts', async () => {
    const s = setup({ userUrls: true });
    const c = centre(s);
    const a = await s.create();
    const b = await s.engine.create({ projectName: 'Project B', coordinatorUrl: chatgptUrl('pb-coord'), autoContinue: false });
    const fresh = c.tabs.userOpen(perplexityUrl('pb-p1'));
    const wrongProvider = c.tabs.userOpen(geminiUrl('pb-g1'));
    const used = c.tabs.userOpen(PPLX);

    await expect(c.call({ type: 'loopTabsAssign', tabId: wrongProvider, projectId: b.id, sessionId: 'perplexity' })).rejects.toThrow(/needs perplexity/);
    await expect(c.call({ type: 'loopTabsAssign', tabId: used, projectId: b.id, sessionId: 'perplexity' })).rejects.toThrow(/already used by/);
    const r = await c.call({ type: 'loopTabsAssign', tabId: fresh, projectId: b.id, sessionId: 'perplexity' });
    expect(r).toEqual({ projectId: b.id, sessionId: 'perplexity', adopted: true });
    expect((await s.engine.view(b.id)).project.config.agents.perplexity.url).toBe(perplexityUrl('pb-p1'));
    const inv = await c.call({ type: 'loopTabsInventory' });
    expect(inv.inventory.tabs.find((t) => t.tabId === fresh)!.mapping).toMatchObject({ projectId: b.id, sessionId: 'perplexity', via: 'association' });
    // The tab of Project A's researcher stays Project A's.
    expect(inv.inventory.tabs.find((t) => t.tabId === used)!.mapping!.projectId).toBe(a.id);
    // Assigning is configuration only: nothing typed.
    expect(s.world.calls.filter((x) => x.op === 'insert')).toHaveLength(0);
  });

  it('assigns a tab to a researcher pool with compare-and-set, as a new researcher or an existing one; never the pool coordinator', async () => {
    const clock = new Clock();
    const world = new FakeChatWorld(clock);
    const registry = new MemoryRegistryStore();
    const intents = new MemoryRolloverStore();
    const rollover = new RolloverManager({ intents, registry, now: clock.now, random: seqRandom('synthetic') });
    const repo = new MemoryLoopRepository();
    const drive = new FakeDrive(clock.t);
    drive.folder(FOLDER_ID);
    const engine = new ResearchLoopEngine({ repo, chat: world, verifier: new LegacyDrive(clock).verifier(), now: clock.now, orchestration: { registry, scheduler: { store: new MemorySchedulerStateStore() }, leases: new MemoryLeaseStore(), drive, sheets: new FakeSheet(), rollover } });
    const rp = await registry.save(
      createProject({ id: 'prj-fixture-pa', name: 'Project A', coordinatorUrl: chatgptUrl('pa-coord'), researchers: [{ provider: 'perplexity', conversationUrl: perplexityUrl('pa-p1'), role: 'Synthetic angle' }], drive: { folderId: FOLDER_ID, registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:H' } }, T0, seqRandom('fixture')),
      null,
    );
    const loop = await engine.create({ projectName: 'Project A', coordinatorUrl: rp.coordinator.active.conversationUrl, autoContinue: false });
    await engine.linkRegistry(loop.id, rp.id);
    const tabs = new FakeTabs();
    const svc = new SessionTabService({ tabs: tabs.port(), waitForLoad: async (id) => ({ url: tabs.tabs.get(id) ?? '' }), isAllowed: async () => true, store: new MemoryArea(), listProjects: async () => sessionTabProjectsFor(await repo.listProjects(), { registry, rollover }), now: clock.now });
    const deps = { engine, google: {} as never, sessionTabs: svc, registry };
    const call = <T extends UiRequest['type']>(req: Extract<UiRequest, { type: T }>) => routeLoop(req as never, deps) as Promise<Res<T>>;

    const view = await call({ type: 'loopTabsInventory' });
    const p = view.projects.find((x) => x.id === loop.id)!;
    expect(p).toMatchObject({ linked: true, revision: rp.revision });

    const g = tabs.userOpen(geminiUrl('pa-g-new'));
    const coordTab = tabs.userOpen(chatgptUrl('pa-coord-other'));
    await expect(call({ type: 'loopTabsAssign', tabId: coordTab, projectId: loop.id, sessionId: 'coordinator' })).rejects.toThrow(/rollover/);
    await expect(call({ type: 'loopTabsAssign', tabId: g, projectId: loop.id, sessionId: 'new', expectedRevision: rp.revision - 1 })).rejects.toThrow(/changed since/);
    const r = await call({ type: 'loopTabsAssign', tabId: g, projectId: loop.id, sessionId: 'new', expectedRevision: rp.revision, confirmed: true });
    const saved = (await registry.get(rp.id))!;
    expect(saved.revision).toBe(rp.revision + 1);
    expect(saved.researchers).toHaveLength(2);
    expect(r.sessionId).toBe(saved.researchers[1]!.id);
    expect(r.adopted).toBe(true);
    // Replacing an existing researcher's conversation goes through the same preview and save.
    const p2 = tabs.userOpen(perplexityUrl('pa-p1-replacement'));
    await call({ type: 'loopTabsAssign', tabId: p2, projectId: loop.id, sessionId: saved.researchers[0]!.id, expectedRevision: saved.revision, confirmed: true });
    expect((await registry.get(rp.id))!.researchers[0]!.conversationUrl).toBe(perplexityUrl('pa-p1-replacement'));
    expect(world.calls.filter((x) => x.op === 'insert')).toHaveLength(0);
  });
});

describe('tab control centre: execution and pause', () => {
  it('selected-tab execution goes through the authorized start gate; unassigned tabs are refused with a reason', async () => {
    const s = setup({ userUrls: true });
    const c = centre(s);
    const a = await s.create();
    await c.call({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: a.id } });
    const stray = c.tabs.userOpen('https://example.test/unrelated');
    const ids = [...c.tabs.tabs.keys()];

    // Not initialised and the start preference is off: refused, nothing typed.
    const refused = await c.call({ type: 'loopTabsRun', action: 'start', tabIds: ids, expected: { [a.id]: 'draft' } });
    expect(refused.refused).toEqual([{ tabId: stray, reason: 'unassigned' }]);
    expect(refused.results).toEqual([{ projectId: a.id, ok: false, error: expect.stringMatching(/Not ready to start: .*turned off.*not been initialised/) }]);
    expect(s.world.calls.filter((x) => x.op === 'insert')).toHaveLength(0);
    // A stale status is refused too.
    await c.svc.setPreferences({ startAuthorizedResearch: true });
    const stale = await c.call({ type: 'loopTabsRun', action: 'pause', projectIds: [a.id], expected: { [a.id]: 'running' } });
    expect(stale.results[0]).toMatchObject({ ok: false, error: expect.stringMatching(/Refresh before acting/) });
  });

  it('per-project pause and resume through the guarded loop command', async () => {
    const s = setup({ userUrls: true });
    const c = centre(s);
    const a = await s.create();
    await s.engine.initialize(a.id);
    await until(s, a.id, (x) => x.phase === 'requesting_next');
    const paused = await c.call({ type: 'loopTabsRun', action: 'pause', projectIds: [a.id], expected: { [a.id]: 'running' } });
    expect(paused.results).toEqual([{ projectId: a.id, ok: true, status: 'paused' }]);
    const resumed = await c.call({ type: 'loopTabsRun', action: 'resume', projectIds: [a.id], expected: { [a.id]: 'paused' } });
    expect(resumed.results[0]).toMatchObject({ ok: true, status: 'running' });
  });

  it('per-session pause: nothing new is typed into the paused session, the other researcher continues, resume sends exactly once', async () => {
    const s = setup({ userUrls: true });
    const c = centre(s);
    const a = await s.create();
    await c.call({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: a.id } });
    await s.engine.initialize(a.id);
    await until(s, a.id, (x) => x.phase === 'requesting_next');
    expect(inserts(s, PPLX)).toBe(0);

    // Pause the Perplexity tab's session from the selected tabs.
    const inv = await c.call({ type: 'loopTabsInventory' });
    const pplxTab = inv.inventory.tabs.find((t) => t.mapping?.sessionId === 'perplexity')!.tabId;
    const r = await c.call({ type: 'loopTabsRun', action: 'pause', tabIds: [pplxTab] });
    expect(r.results).toEqual([{ projectId: a.id, ok: true, sessions: ['perplexity'], status: 'running' }]);
    expect((await s.engine.view(a.id)).project.sessionPauses).toEqual({ perplexity: { at: expect.any(Number) } });

    await until(s, a.id, () => inserts(s, GEM) === 1);
    await s.run(a.id, 10);
    expect(inserts(s, PPLX)).toBe(0);
    const view = await c.call({ type: 'loopTabsInventory' });
    const research = view.projects.find((x) => x.id === a.id)!.research;
    expect(research.sessions.find((x) => x.sessionId === 'perplexity')!.status).toBe('paused');
    expect(research.blocked.map((b) => b.sessionId)).toEqual(['perplexity']);
    const turn = (await s.engine.view(a.id)).turns.find((t) => t.session === 'perplexity')!;
    expect(turn).toMatchObject({ state: 'pending', error: expect.stringMatching(/Paused by the owner/) });

    await c.call({ type: 'loopTabsPauseSession', projectId: a.id, sessionId: 'perplexity', paused: false });
    await until(s, a.id, () => s.world.userTexts(COORD).filter(isNext).length === 2);
    expect(s.world.submissions(PPLX)).toHaveLength(1);
    expect(s.world.submissions(GEM)).toHaveLength(1);
    await expect(c.call({ type: 'loopTabsPauseSession', projectId: a.id, sessionId: 'not-a-session', paused: true })).rejects.toThrow(/not configured/);
  });

  it('the emergency stop is the existing route and stops every loop', async () => {
    const s = setup({ userUrls: true });
    const c = centre(s);
    const a = await s.create();
    await s.engine.initialize(a.id);
    const r = await c.call({ type: 'loopEmergencyStop' });
    expect(r.stopped).toEqual([a.id]);
  });
});
