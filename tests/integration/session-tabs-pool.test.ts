/**
 * Session tabs for loops linked to a researcher pool (#66 with #28, #29, #31,
 * #36). The tab planner's session list comes from the registry: the active
 * coordinator generation and every researcher, any number per provider.
 * Opening tabs never acquires a lease, bumps a fencing token, enqueues
 * scheduler work or sends text. Synthetic URLs and fake tabs only.
 */
import { describe, expect, it } from 'vitest';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { ROLLOVER_HOLD_TEXT } from '../../src/research/loop/SessionTabPlan';
import { authorizedStartGate, loopSessionTabProjects, SessionTabService, sessionTabRows } from '../../src/research/loop/sessionTabs';
import { sessionTabProjectsFor } from '../../src/research/loop/sessionTabPool';
import { ASSIGNMENT_PROTOCOL } from '../../src/research/orchestration/assignmentProtocol';
import { MemoryLeaseStore } from '../../src/research/orchestration/leases';
import { addResearcher, createProject, removeResearcher, updateResearcher, type RegistryProject } from '../../src/research/orchestration/registry';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemoryRolloverStore, RolloverManager } from '../../src/research/orchestration/rollover';
import { MemorySchedulerStateStore } from '../../src/research/orchestration/scheduler';
import type { UiResponseMap } from '../../src/shared/types/messages';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';
import { FOLDER_ID, SHEET_ID, T0, chatgptUrl, geminiUrl, perplexityUrl, seqRandom } from '../orchestrationFixtures';
import { Clock, FakeChatWorld, FakeDrive as LegacyDrive } from './loopFakes';
import { FakeTabs, MemoryArea } from './sessionTabFakes';

/** A synthetic pool: 1 coordinator + `px` Perplexity + `gm` Gemini. The same random source gives the same researcher IDs in every pool. */
function poolProject(tag: string, px = 4, gm = 4): RegistryProject {
  return createProject(
    {
      id: `prj-fixture-${tag}`,
      name: `Synthetic pool ${tag}`,
      coordinatorUrl: chatgptUrl(`${tag}-coord-1`),
      researchers: [
        ...Array.from({ length: px }, (_, i) => ({ provider: 'perplexity' as const, conversationUrl: perplexityUrl(`${tag}-px-${i}`), role: `Synthetic market angle ${i}` })),
        ...Array.from({ length: gm }, (_, i) => ({ provider: 'gemini' as const, conversationUrl: geminiUrl(`${tag}-gm-${i}`), role: `Synthetic technical angle ${i}` })),
      ],
      drive: { folderId: FOLDER_ID, registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:H' },
    },
    T0,
    seqRandom('fixture'),
  );
}

async function harness() {
  const clock = new Clock();
  const world = new FakeChatWorld(clock);
  const registry = new MemoryRegistryStore();
  const leases = new MemoryLeaseStore();
  const schedulerStore = new MemorySchedulerStateStore();
  const intents = new MemoryRolloverStore();
  const rollover = new RolloverManager({ intents, registry, now: clock.now, random: seqRandom('synthetic') });
  const repo = new MemoryLoopRepository();
  const drive = new FakeDrive(clock.t);
  drive.folder(FOLDER_ID);
  const engine = new ResearchLoopEngine({
    repo,
    chat: world,
    verifier: new LegacyDrive(clock).verifier(),
    now: clock.now,
    orchestration: { registry, scheduler: { store: schedulerStore }, leases, drive, sheets: new FakeSheet(), rollover },
  });
  const tabs = new FakeTabs();
  const store = new MemoryArea();
  const listProjects = async () => sessionTabProjectsFor(await repo.listProjects(), { registry, rollover });
  const make = () => new SessionTabService({ tabs: tabs.port(), waitForLoad: async (id) => ({ url: tabs.tabs.get(id) ?? '' }), isAllowed: async () => true, store, listProjects, now: clock.now });

  /** A loop linked to a stored pool. */
  const linked = async (rp: RegistryProject) => {
    const saved = await registry.save(rp, null);
    const loop = await engine.create({ projectName: `Loop ${rp.id}`, coordinatorUrl: saved.coordinator.active.conversationUrl, autoContinue: false });
    await engine.linkRegistry(loop.id, saved.id);
    return { loopId: loop.id, rp: saved };
  };
  const edit = async (id: string, fn: (p: RegistryProject) => RegistryProject) => {
    const cur = (await registry.get(id))!;
    return registry.save(fn(cur), cur.revision);
  };
  /** Everything opening tabs must never touch. */
  const sideEffects = async () => ({
    leases: structuredClone([...leases.records]),
    scheduler: structuredClone([...schedulerStore.states]),
    intents: structuredClone(await intents.list()),
    registry: (await registry.list()).map((p) => [p.id, p.revision]),
    chatCalls: world.calls.length,
  });
  return { clock, world, registry, leases, schedulerStore, intents, rollover, repo, engine, tabs, store, make, svc: make(), linked, edit, sideEffects, listProjects };
}

/** Walks a rollover to activation (the owner created the new conversation). */
async function activateRollover(h: Awaited<ReturnType<typeof harness>>, id: string, newUrl: string) {
  await h.rollover.captureConversation(id, newUrl);
  await h.rollover.prepareHandoff(id, 'Synthetic master prompt.');
  await h.rollover.recordSubmit(id, 'sent');
  const i = (await h.intents.get(id))!;
  await h.rollover.verify(id, '```json\n' + JSON.stringify({ type: 'coordinator_ready', protocol: ASSIGNMENT_PROTOCOL, project_id: i.projectId, nonce: i.nonce }) + '\n```');
  return h.rollover.activate(id);
}

describe('session tabs for a linked researcher pool', () => {
  it('plans 1 coordinator + 4 Perplexity + 4 Gemini from the registry, with stable researcher IDs as session IDs', async () => {
    const h = await harness();
    const { loopId, rp } = await h.linked(poolProject('alpha'));
    const [mapped] = await h.listProjects();
    expect(mapped!.sessions.map((s) => s.sessionId)).toEqual(['coordinator', ...rp.researchers.map((r) => r.id)]);
    expect(mapped!.sessions[0]).toMatchObject({ role: 'coordinator', platform: 'chatgpt', generation: 1, label: 'Coordinator (generation 1)' });
    expect(mapped!.sessions.filter((s) => s.platform === 'perplexity')).toHaveLength(4);
    expect(mapped!.sessions.filter((s) => s.platform === 'gemini')).toHaveLength(4);

    const r = await h.svc.open({ kind: 'project', projectId: loopId });
    // 9 new tabs is above the confirmation threshold of 6: the bulk preview waits for the owner.
    expect(r.executed).toBe(false);
    expect(r.plan.requiresConfirmation).toBe(true);
    expect(r.plan.newTabs).toBe(9);
    expect(h.tabs.tabs.size).toBe(0);
    const ok = await h.svc.open({ kind: 'project', projectId: loopId }, { confirmed: true });
    expect(ok.opened).toBe(9);
    const status = await h.svc.status(loopId);
    expect(status.map((s) => s.sessionId).sort()).toEqual(['coordinator', ...rp.researchers.map((x) => x.id)].sort());
    expect(status.find((s) => s.sessionId === 'coordinator')).toMatchObject({ generation: 1, owned: true, state: 'open' });
    // Rows for the dashboard: IDs, labels, provider, role text; no URLs.
    const rows = sessionTabRows(mapped!, status);
    expect(rows[1]).toMatchObject({ sessionId: rp.researchers[0]!.id, label: 'Perplexity 1', platform: 'perplexity', roleText: 'Synthetic market angle 0', state: 'open' });
    expect(JSON.stringify(rows)).not.toMatch(/https?:/);
    expect(JSON.stringify(h.store.data)).not.toMatch(/fixture-alpha/);
  });

  it('expansion to 6 + 6 opens only the new researchers; a fresh 6 + 6 pool needs confirmation', async () => {
    const h = await harness();
    const { loopId, rp } = await h.linked(poolProject('alpha'));
    await h.svc.open({ kind: 'project', projectId: loopId }, { confirmed: true });
    let next = rp;
    for (let i = 4; i < 6; i++) {
      next = await h.edit(rp.id, (p) => addResearcher(p, { provider: 'perplexity', conversationUrl: perplexityUrl(`alpha-px-${i}`) }, T0, seqRandom(`fixturen${i}`)));
      next = await h.edit(rp.id, (p) => addResearcher(p, { provider: 'gemini', conversationUrl: geminiUrl(`alpha-gm-${i}`) }, T0, seqRandom(`fixtureg${i}`)));
    }
    expect(next.researchers).toHaveLength(12);
    const r = await h.svc.open({ kind: 'project', projectId: loopId });
    expect(r.executed).toBe(true);
    expect(r.opened).toBe(4);
    expect(r.reused).toBe(9);
    expect(h.tabs.tabs.size).toBe(13);

    const h2 = await harness();
    const big = await h2.linked(poolProject('beta', 6, 6));
    const first = await h2.svc.open({ kind: 'project', projectId: big.loopId });
    expect(first).toMatchObject({ executed: false, plan: { newTabs: 13, requiresConfirmation: true } });
    expect((await h2.svc.open({ kind: 'project', projectId: big.loopId }, { confirmed: true })).opened).toBe(13);
  });

  it('a disabled researcher is skipped; a removed one disappears and its tab is left alone', async () => {
    const h = await harness();
    const { loopId, rp } = await h.linked(poolProject('alpha', 2, 2));
    const [px0, px1] = rp.researchers;
    await h.edit(rp.id, (p) => updateResearcher(p, px0!.id, { enabled: false, required: false }, T0));
    const r = await h.svc.open({ kind: 'project', projectId: loopId });
    expect(r.opened).toBe(4);
    expect(r.plan.preview.find((x) => x.sessionId === px0!.id)).toMatchObject({ action: 'skip', reason: 'disabled' });
    const [mapped] = await h.listProjects();
    expect(sessionTabRows(mapped!, await h.svc.status(loopId)).find((x) => x.sessionId === px0!.id)).toMatchObject({ enabled: false, state: 'missing' });

    const px1Tab = (await h.svc.status(loopId)).find((s) => s.sessionId === px1!.id)!.tabId!;
    await h.edit(rp.id, (p) => removeResearcher(p, px1!.id, T0));
    await h.svc.reconcile();
    const after = await h.svc.status(loopId);
    expect(after.some((s) => s.sessionId === px1!.id)).toBe(false);
    expect(h.tabs.tabs.has(px1Tab)).toBe(true);
    // Neither is opened again, by an owner request or by restore.
    await h.svc.setPreferences({ restoreMissingTabs: true });
    await h.svc.open({ kind: 'project', projectId: loopId });
    await h.svc.restore();
    expect(h.tabs.opened.filter((u) => u.includes('alpha-px-0') || u.includes('alpha-px-1'))).toEqual([perplexityUrl('alpha-px-1')]);
  });

  it('two linked projects with the same researcher IDs stay separate; unlinked loops keep the legacy roster', async () => {
    const h = await harness();
    const a = await h.linked(poolProject('alpha', 1, 1));
    const b = await h.linked(poolProject('beta', 1, 1));
    expect(a.rp.researchers.map((r) => r.id)).toEqual(b.rp.researchers.map((r) => r.id));
    const legacy = await h.engine.create({ projectName: 'Synthetic unlinked', coordinatorUrl: chatgptUrl('legacy-coord'), perplexity: { url: perplexityUrl('legacy-px') }, gemini: { url: geminiUrl('legacy-gm') } });
    const all = await h.listProjects();
    expect(all.find((p) => p.id === legacy.id)).toEqual(loopSessionTabProjects([(await h.repo.getProject(legacy.id))!])[0]);

    const r = await h.svc.open({ kind: 'all' }, { confirmed: true });
    expect(r.opened).toBe(9);
    const id = a.rp.researchers[0]!.id;
    const ta = (await h.svc.status(a.loopId)).find((s) => s.sessionId === id)!;
    const tb = (await h.svc.status(b.loopId)).find((s) => s.sessionId === id)!;
    expect(ta.tabId).not.toBe(tb.tabId);
    expect(h.tabs.tabs.get(ta.tabId!)).toBe(perplexityUrl('alpha-px-0'));
    expect(h.tabs.tabs.get(tb.tabId!)).toBe(perplexityUrl('beta-px-0'));
    // Closing one project's tabs leaves the other's.
    await h.svc.close(a.loopId);
    expect(h.tabs.tabs.size).toBe(6);
  });

  it('rollover: the coordinator is held while frozen, then the association moves to the new generation; the archived one is never reopened', async () => {
    const h = await harness();
    const { loopId, rp } = await h.linked(poolProject('alpha', 1, 1));
    await h.svc.setPreferences({ restoreMissingTabs: true, autoOpenOnSave: true });
    await h.svc.open({ kind: 'project', projectId: loopId });
    const gen1Tab = (await h.svc.status(loopId)).find((s) => s.sessionId === 'coordinator')!.tabId!;

    const intent = await h.rollover.begin(rp.id, 'owner_request', { pending: [], waves: { lastWave: 0, usedWaveIds: [] } });
    // Frozen: an explicit open of the coordinator is refused with a clear reason; nothing is focused or opened.
    const opsBefore = h.tabs.ops.length;
    const single = await h.svc.open({ kind: 'session', projectId: loopId, sessionId: 'coordinator' }, { forceNewTab: true, includeDisabled: true });
    expect(single.executed).toBe(false);
    expect(single.warning).toBe(ROLLOVER_HOLD_TEXT);
    // A project open still handles the researchers, and says why the coordinator was held.
    const proj = await h.svc.open({ kind: 'project', projectId: loopId });
    expect(proj.plan.preview.find((x) => x.sessionId === 'coordinator')).toMatchObject({ action: 'skip', reason: 'rollover_in_progress' });
    expect(proj.warning).toBe(ROLLOVER_HOLD_TEXT);
    expect(h.tabs.ops.length).toBe(opsBefore);
    // Dashboard row and start gate show the hold.
    const [mapped] = await h.listProjects();
    expect(sessionTabRows(mapped!, await h.svc.status(loopId))[0]).toMatchObject({ hold: 'rollover_in_progress' });
    const project = { ...(await h.repo.getProject(loopId))!, initializedAt: 1 };
    expect(authorizedStartGate(project, { ...(await h.svc.preferences()), startAuthorizedResearch: true }, await h.svc.status(loopId), mapped).reasons.join(' ')).toMatch(/rollover is in progress/);

    // The owner creates the new conversation in a tab of their own; the rollover captures and activates it.
    const gen2Url = chatgptUrl('alpha-coord-2');
    const ownerTab = h.tabs.userOpen(gen2Url);
    expect((await activateRollover(h, intent.id, gen2Url)).state).toBe('activated');

    // Reading the registry on the next plan moves the association; the owner's tab is adopted, not owned.
    await h.svc.reconcile();
    const coord = (await h.svc.status(loopId)).find((s) => s.sessionId === 'coordinator')!;
    expect(coord).toMatchObject({ generation: 2, tabId: ownerTab, owned: false, state: 'open', previousTabs: 1 });
    expect(h.tabs.tabs.get(gen1Tab)).toBe(chatgptUrl('alpha-coord-1'));

    // Restore, save-time opening and explicit opens never reopen or close the archived generation.
    await h.svc.restore();
    await h.svc.afterSave(loopId, undefined);
    await h.svc.open({ kind: 'all' });
    h.tabs.tabs.delete(ownerTab);
    await h.svc.onTabRemoved(ownerTab);
    const restored = await h.svc.restore();
    expect(restored.opened).toBe(1);
    expect(h.tabs.opened.filter((u) => u === chatgptUrl('alpha-coord-1'))).toHaveLength(1); // the original open only
    expect(h.tabs.opened.at(-1)).toBe(gen2Url);
    expect(h.tabs.tabs.has(gen1Tab)).toBe(true);
    expect(h.tabs.ops.filter((o) => o.startsWith('close'))).toEqual([]);

    // Only an explicit owner close closes the archived generation's tab, because the extension opened it.
    const closed = await h.svc.close(loopId, 'coordinator');
    expect(closed).toEqual({ closed: 2, kept: 0 });
    expect(h.tabs.tabs.has(gen1Tab)).toBe(false);
    expect((await h.svc.status(loopId)).find((s) => s.sessionId === 'coordinator')?.previousTabs).toBeUndefined();
  });

  it('rollover: an archived generation tab the owner opened is never closed', async () => {
    const h = await harness();
    const { loopId, rp } = await h.linked(poolProject('alpha', 1, 0));
    const ownerGen1 = h.tabs.userOpen(rp.coordinator.active.conversationUrl);
    await h.svc.open({ kind: 'project', projectId: loopId });
    expect((await h.svc.status(loopId)).find((s) => s.sessionId === 'coordinator')).toMatchObject({ tabId: ownerGen1, owned: false });
    const intent = await h.rollover.begin(rp.id, 'context_exhausted', { pending: [], waves: { lastWave: 0, usedWaveIds: [] } });
    await activateRollover(h, intent.id, chatgptUrl('alpha-coord-2'));
    // No tab shows generation 2 yet: the association moves and waits for an open.
    await h.svc.reconcile();
    expect((await h.svc.status(loopId)).find((s) => s.sessionId === 'coordinator')).toMatchObject({ generation: 2, state: 'missing', previousTabs: 1 });
    const r = await h.svc.open({ kind: 'session', projectId: loopId, sessionId: 'coordinator' });
    expect(r.opened).toBe(1);
    expect(h.tabs.opened.at(-1)).toBe(chatgptUrl('alpha-coord-2'));
    expect(await h.svc.close(loopId)).toEqual({ closed: 2, kept: 1 });
    expect(h.tabs.tabs.get(ownerGen1)).toBe(rp.coordinator.active.conversationUrl);
  });

  it('a rolled-back rollover releases the hold and keeps generation 1', async () => {
    const h = await harness();
    const { loopId, rp } = await h.linked(poolProject('alpha', 1, 0));
    const intent = await h.rollover.begin(rp.id, 'owner_request', { pending: [], waves: { lastWave: 0, usedWaveIds: [] } });
    expect((await h.svc.open({ kind: 'session', projectId: loopId, sessionId: 'coordinator' })).executed).toBe(false);
    await h.rollover.rollback(intent.id, 'Synthetic cancel');
    const r = await h.svc.open({ kind: 'session', projectId: loopId, sessionId: 'coordinator' });
    expect(r.opened).toBe(1);
    expect(h.tabs.opened).toEqual([rp.coordinator.active.conversationUrl]);
  });

  it('restart recovery: a fresh service adopts the restored pool tabs instead of duplicating them', async () => {
    const h = await harness();
    const { loopId } = await h.linked(poolProject('alpha'));
    await h.svc.setPreferences({ restoreMissingTabs: true });
    await h.svc.open({ kind: 'project', projectId: loopId }, { confirmed: true });
    h.tabs.restart();
    const svc = h.make();
    const r = await svc.restore();
    expect(r).toMatchObject({ opened: 0, reused: 9 });
    expect(h.tabs.tabs.size).toBe(9);
    const ids = new Set(h.tabs.tabs.keys());
    expect((await svc.status(loopId)).every((s) => s.tabId !== undefined && ids.has(s.tabId))).toBe(true);
  });

  it('opening, restoring, saving and closing pool tabs never acquire a lease, touch the scheduler or send text', async () => {
    const h = await harness();
    const { loopId, rp } = await h.linked(poolProject('alpha'));
    await h.linked(poolProject('beta', 2, 2));
    // A lease held elsewhere (by a running wave) must be left exactly as it is.
    const key = `perplexity:search:fixture-alpha-px-0`;
    const held = await h.leases.acquire({ conversationKey: key, projectId: rp.id, agentId: rp.researchers[0]!.id, holder: 'synthetic-wave', ttlMs: 60_000, now: h.clock.t });
    expect(held.ok).toBe(true);
    const before = await h.sideEffects();

    await h.svc.setPreferences({ autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: true });
    await h.svc.open({ kind: 'all' }, { confirmed: true });
    await h.svc.open({ kind: 'session', projectId: loopId, sessionId: rp.researchers[0]!.id }, { forceNewTab: true });
    await h.svc.restore();
    await h.svc.afterSave(loopId, true);
    h.tabs.restart();
    await h.make().restore();
    await h.svc.close(loopId);

    expect(await h.sideEffects()).toEqual(before);
    expect(h.world.calls).toEqual([]);
    const detail = (await h.repo.detail(loopId))!;
    expect(detail.turns).toEqual([]);
    expect(detail.rounds).toEqual([]);
    expect(detail.project.status).toBe('draft');
  });

  it('the dashboard status route shows pool rows (IDs, generation) after a rollover, without URLs', async () => {
    const { routeLoop } = await import('../../src/background/loopRoutes');
    const h = await harness();
    const { loopId, rp } = await h.linked(poolProject('alpha', 2, 2));
    const deps = { engine: h.engine, google: {} as never, sessionTabs: h.svc };
    const status = async () => (await routeLoop({ type: 'loopTabsStatus', projectId: loopId }, deps)) as UiResponseMap['loopTabsStatus'];
    let st = await status();
    expect(st.rows.map((r) => r.sessionId)).toEqual(['coordinator', ...rp.researchers.map((r) => r.id)]);
    expect(st.rows[0]).toMatchObject({ generation: 1, role: 'coordinator' });
    const intent = await h.rollover.begin(rp.id, 'owner_request', { pending: [], waves: { lastWave: 0, usedWaveIds: [] } });
    st = await status();
    expect(st.rows[0]!.hold).toBe('rollover_in_progress');
    await activateRollover(h, intent.id, chatgptUrl('alpha-coord-2'));
    st = await status();
    expect(st.rows[0]).toMatchObject({ generation: 2, label: 'Coordinator (generation 2)' });
    expect(st.rows[0]!.hold).toBeUndefined();
    expect(JSON.stringify(st)).not.toMatch(/https?:/);
  });
});
