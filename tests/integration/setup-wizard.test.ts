/**
 * Project setup wizard (#29, #66) through the real routes, engine and session
 * tab service with fake tabs: the read-only tab preview of an unsaved draft,
 * then the wizard's save sequence (orchSave → loopCreate → loopLinkRegistry →
 * loopTabsOpen) for 1 + 4 + 4 and an expanded 1 + 8 + 8 pool. Opening never
 * sends text; above the threshold nothing opens until the owner confirms.
 * Synthetic URLs only.
 */
import { describe, expect, it } from 'vitest';
import { routeLoop } from '../../src/background/loopRoutes';
import { routeOrchestration } from '../../src/background/orchestrationRoutes';
import { WIZARD_NEW_LOOP_ID, routeWizard } from '../../src/background/wizardRoutes';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { DEFAULT_SESSION_TAB_LIMITS } from '../../src/research/loop/SessionTabPlan';
import { SessionTabService } from '../../src/research/loop/sessionTabs';
import { sessionTabProjectsFor } from '../../src/research/loop/sessionTabPool';
import { newProjectDraft, newRow, type ProjectDraft } from '../../src/research/orchestration/configDraft';
import { MemoryLeaseStore } from '../../src/research/orchestration/leases';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemorySchedulerStateStore } from '../../src/research/orchestration/scheduler';
import type { UiRequest, UiResponseMap, WizardTabsPreview } from '../../src/shared/types/messages';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';
import { FOLDER_ID, SHEET_ID, T0, chatgptUrl, geminiUrl, perplexityUrl } from '../orchestrationFixtures';
import { Clock, FakeChatWorld, FakeDrive as LegacyDrive } from './loopFakes';
import { FakeTabs, MemoryArea } from './sessionTabFakes';

function harness() {
  const clock = new Clock();
  const world = new FakeChatWorld(clock);
  const registry = new MemoryRegistryStore();
  const repo = new MemoryLoopRepository();
  const drive = new FakeDrive(clock.t);
  drive.folder(FOLDER_ID);
  const tabs = new FakeTabs();
  const store = new MemoryArea();
  const sessionTabs = new SessionTabService({ tabs: tabs.port(), waitForLoad: async (id) => ({ url: tabs.tabs.get(id) ?? '' }), isAllowed: async () => true, store, listProjects: async () => sessionTabProjectsFor(await repo.listProjects(), { registry }), now: clock.now });
  const engine = new ResearchLoopEngine({
    repo,
    chat: world,
    verifier: new LegacyDrive(clock).verifier(),
    now: clock.now,
    orchestration: { registry, scheduler: { store: new MemorySchedulerStateStore() }, leases: new MemoryLeaseStore(), drive, sheets: new FakeSheet() },
    sessionTabs: { afterSave: (id, choice) => sessionTabs.afterSave(id, choice), reconcile: () => sessionTabs.reconcile() },
  });
  const wizard = (req: Extract<UiRequest, { type: 'wizardTabsPreview' }>) => routeWizard(req, { registry, loops: () => engine.list(), sessionTabs, tabs: tabs.port(), now: () => T0 });
  // The extension's after-save hook (extension/background/index.ts, #153): a saved pool's linked loops open their tabs.
  const hooks: Promise<void>[] = [];
  const afterSave = async (registryProjectId: string) => {
    for (const lp of await repo.listProjects()) if (lp.orchestration?.registryProjectId === registryProjectId) await sessionTabs.afterSave(lp.id, lp.autoOpenOnSave, { recordNotice: true });
  };
  const orch = async <R extends Extract<UiRequest, { type: `orch${string}` }>>(req: R) => (await routeOrchestration(req, { registry, loops: repo, now: () => T0, afterSave: (id) => {
    const p = afterSave(id);
    hooks.push(p);
    return p;
  } })) as UiResponseMap[R['type']];
  const loop = async <R extends Extract<UiRequest, { type: `loop${string}` }>>(req: R) => (await routeLoop(req, { engine, google: { status: async () => ({ connected: false }) as never, getToken: async () => 'token' }, sessionTabs })) as UiResponseMap[R['type']];
  return { clock, world, registry, repo, engine, tabs, sessionTabs, wizard, orch, loop, hooks };
}

function draft(tag: string, px: number, gm: number): ProjectDraft {
  const d: ProjectDraft = { ...newProjectDraft({ perplexity: 0, gemini: 0 }), name: `Wizard ${tag}`, coordinatorUrl: chatgptUrl(`${tag}-coord`), driveFolder: FOLDER_ID, registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:H' };
  for (let i = 0; i < px; i++) d.rows.push({ ...newRow('perplexity', d.rows), conversationUrl: perplexityUrl(`${tag}-px-${i}`) });
  for (let i = 0; i < gm; i++) d.rows.push({ ...newRow('gemini', d.rows), conversationUrl: geminiUrl(`${tag}-gm-${i}`) });
  return d;
}

const ok = (p: WizardTabsPreview) => {
  if (!p.ok) throw new Error(p.problems.join(' '));
  return p;
};

/** The wizard's save sequence (SetupWizard.save), through the same routes. */
async function wizardSave(h: ReturnType<typeof harness>, d: ProjectDraft) {
  const project = await h.orch({ type: 'orchSave', draft: d });
  const created = await h.loop({ type: 'loopCreate', input: { projectName: project.name, coordinatorUrl: project.coordinator.active.conversationUrl, driveFolder: d.driveFolder, autoContinue: false } });
  await h.loop({ type: 'loopLinkRegistry', id: created.id, registryProjectId: project.id });
  const prefs = await h.loop({ type: 'loopTabsPrefs' });
  const opened = prefs.autoOpenOnSave ? await h.loop({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: created.id } }) : undefined;
  return { project, loopId: created.id, opened };
}

const ALL_ON = { autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: true };

describe('setup wizard: tab preview of an unsaved draft (planning only)', () => {
  it('previews 1 + 4 + 4 = 9 sessions with reuse, grouping, background and the threshold, and opens or stores nothing', async () => {
    const h = harness();
    await h.loop({ type: 'loopTabsSetPrefs', prefs: ALL_ON });
    const d = draft('nine', 4, 4);
    // The owner already has one of the conversations open.
    const existing = h.tabs.userOpen(d.rows[2]!.conversationUrl);
    const before = structuredClone(await h.sessionTabs.status());
    const p = ok(await h.wizard({ type: 'wizardTabsPreview', draft: d }));
    expect(p.loop).toBeUndefined();
    expect(p.plan.ok).toBe(true);
    expect(p.plan.preview).toHaveLength(9);
    expect(p.plan.preview.every((r) => r.projectId === WIZARD_NEW_LOOP_ID)).toBe(true);
    expect(p.plan.preview.filter((r) => r.role === 'coordinator')).toHaveLength(1);
    expect(p.plan.preview.filter((r) => r.action === 'reuse').map((r) => r.tabId)).toEqual([existing]);
    expect(p.plan.newTabs).toBe(8);
    expect(p.plan.requiresConfirmation).toBe(8 > DEFAULT_SESSION_TAB_LIMITS.confirmAbove);
    expect(p.limits).toEqual(DEFAULT_SESSION_TAB_LIMITS);
    expect(p.plan.groups).toEqual({ [WIZARD_NEW_LOOP_ID]: 'Wizard nine' });
    expect(p.prefs.openInBackground).toBe(true);
    // Nothing happened: no tab, no association, no registry write, no loop.
    expect(h.tabs.opened).toEqual([]);
    expect(h.tabs.ops).toEqual([]);
    expect(await h.sessionTabs.status()).toEqual(before);
    expect(await h.registry.list()).toEqual([]);
    expect(await h.engine.list()).toEqual([]);
    // No conversation link leaves the background.
    const json = JSON.stringify(p);
    for (const u of [d.coordinatorUrl, ...d.rows.map((r) => r.conversationUrl)]) expect(json).not.toContain(u);
    expect(h.world.calls).toEqual([]);
  });

  it('returns the draft problems instead of a plan, and refuses an unknown loop', async () => {
    const h = harness();
    const bad = draft('bad', 1, 1);
    bad.rows[0] = { ...bad.rows[0]!, conversationUrl: geminiUrl('wrong-provider') };
    const p = await h.wizard({ type: 'wizardTabsPreview', draft: bad });
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.problems.join(' ')).toMatch(/not an existing Perplexity conversation/);
    await expect(h.wizard({ type: 'wizardTabsPreview', draft: draft('x', 1, 1), loopId: 'no-such-loop' })).rejects.toThrow(/No such research loop/);
    await expect(h.wizard({ type: 'wizardTabsPreview', draft: draft('x', 1, 1), loopId: '../bad id' })).rejects.toThrow(/Unknown research loop/);
  });

  it('a conversation already owned by another loop is refused in the preview (duplicate conversation across projects)', async () => {
    const h = harness();
    const d = draft('dup', 2, 2);
    await h.loop({ type: 'loopCreate', input: { projectName: 'Other loop', coordinatorUrl: chatgptUrl('other-coord'), perplexity: { url: d.rows[0]!.conversationUrl }, autoContinue: false } });
    const p = ok(await h.wizard({ type: 'wizardTabsPreview', draft: d }));
    expect(p.plan.ok).toBe(false);
    expect(p.plan.reason).toMatch(/more than one session/);
    expect(p.plan.preview.find((r) => r.action === 'reject')?.reason).toBe('duplicate_conversation');
  });

  it('previews an existing loop to link with the same coordinator, replacing its own two-agent roster', async () => {
    const h = harness();
    const d = draft('link', 4, 4);
    const lp = await h.loop({ type: 'loopCreate', input: { projectName: 'Existing loop', coordinatorUrl: d.coordinatorUrl, perplexity: { url: perplexityUrl('old-agent') }, autoContinue: false } });
    const p = ok(await h.wizard({ type: 'wizardTabsPreview', draft: d, loopId: lp.id }));
    expect(p.loop).toEqual({ id: lp.id, name: 'Existing loop' });
    expect(p.plan.preview).toHaveLength(9);
    expect(p.plan.preview.every((r) => r.projectId === lp.id)).toBe(true);
  });
});

describe('setup wizard: save, link and open (fixtures)', () => {
  it('1 + 4 + 4: saved locally, a loop created and linked, nine sessions open on save without confirmation (at most 12 new tabs)', async () => {
    const h = harness();
    await h.loop({ type: 'loopTabsSetPrefs', prefs: ALL_ON });
    const d = draft('save9', 4, 4);
    const { project, loopId, opened } = await wizardSave(h, d);
    expect(project.researchers).toHaveLength(8);
    expect((await h.engine.view(loopId)).project.orchestration?.registryProjectId).toBe(project.id);
    const status = await h.loop({ type: 'loopTabsStatus', projectId: loopId });
    expect(status.rows).toHaveLength(9);
    // loopCreate opened the coordinator on save (before the link); the pool's eight researchers follow.
    expect(h.tabs.opened[0]).toBe(d.coordinatorUrl);
    expect(opened!.plan.newTabs).toBe(8);
    const needsConfirm = 8 > DEFAULT_SESSION_TAB_LIMITS.confirmAbove;
    // Since #162 the threshold is SESSION_TAB_CONFIRM_ABOVE (12): nine sessions open without confirmation.
    expect(needsConfirm).toBe(false);
    expect(opened!.executed).toBe(!needsConfirm);
    if (needsConfirm) {
      expect(opened!.warning).toMatch(/8 new tabs would be opened/);
      const confirmed = await h.loop({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: loopId }, confirmed: true });
      expect(confirmed).toMatchObject({ executed: true, opened: 8, reused: 1 });
    }
    expect(h.tabs.opened).toHaveLength(9);
    expect(h.tabs.ops.filter((o) => o.startsWith('open:')).every((o) => o === 'open:background')).toBe(true);
    // Opening is navigation only: nothing typed, and the loop is still a draft.
    expect(h.world.calls).toEqual([]);
    expect((await h.engine.view(loopId)).project.status).toBe('draft');
    const gate = (await h.loop({ type: 'loopTabsStatus', projectId: loopId })).gate;
    expect(gate.allowed).toBe(false);
    expect(gate.reasons.join(' ')).toMatch(/not been initialised/);
  });

  it('expanded 1 + 8 + 8: the preview and the save both wait for the owner to confirm the large batch', async () => {
    const h = harness();
    await h.loop({ type: 'loopTabsSetPrefs', prefs: ALL_ON });
    const d = draft('big', 8, 8);
    const p = ok(await h.wizard({ type: 'wizardTabsPreview', draft: d }));
    expect(p.plan.preview).toHaveLength(17);
    expect(p.plan.newTabs).toBe(17);
    expect(p.plan.requiresConfirmation).toBe(true);
    const { loopId, opened } = await wizardSave(h, d);
    expect(opened).toMatchObject({ executed: false, opened: 0 });
    expect(opened!.plan.requiresConfirmation).toBe(true);
    expect(opened!.plan.newTabs).toBe(16);
    expect(h.tabs.opened).toHaveLength(1);
    const confirmed = await h.loop({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: loopId }, confirmed: true });
    expect(confirmed).toMatchObject({ executed: true, opened: 16, reused: 1 });
    // Saving the same pool again changes nothing and opens nothing new (reuse).
    const again = await h.loop({ type: 'loopTabsOpen', scope: { kind: 'project', projectId: loopId } });
    expect(again).toMatchObject({ executed: true, opened: 0, reused: 17 });
    expect(h.tabs.opened).toHaveLength(17);
    expect(h.world.calls).toEqual([]);
  });

  it('with opening on save off, the wizard opens nothing until the owner asks', async () => {
    const h = harness();
    await h.loop({ type: 'loopTabsSetPrefs', prefs: { ...ALL_ON, autoOpenOnSave: false } });
    const p = ok(await h.wizard({ type: 'wizardTabsPreview', draft: draft('off', 4, 4) }));
    expect(p.prefs.autoOpenOnSave).toBe(false);
    const { opened } = await wizardSave(h, draft('off', 4, 4));
    expect(opened).toBeUndefined();
    expect(h.tabs.opened).toEqual([]);
  });

  it('editing a linked pool relies on the after-save hook: the new researcher opens on save, without the wizard opening anything', async () => {
    const h = harness();
    await h.loop({ type: 'loopTabsSetPrefs', prefs: ALL_ON });
    const { project, loopId } = await wizardSave(h, draft('edit', 2, 2));
    await Promise.all(h.hooks);
    expect(h.tabs.opened).toHaveLength(5);
    // The wizard's edit: draft from the stored pool plus one Gemini row; preview, then save only.
    const d: ProjectDraft = { ...draft('edit', 2, 2), projectId: project.id, baseRevision: project.revision, rows: [...project.researchers.map((r) => ({ id: r.id, provider: r.provider, label: r.label, conversationUrl: r.conversationUrl!, role: r.role, priority: r.priority, enabled: r.enabled, required: r.required })), { ...newRow('gemini', []), label: 'Gemini 3', conversationUrl: geminiUrl('edit-gm-new') }] };
    const p = ok(await h.wizard({ type: 'wizardTabsPreview', draft: d }));
    expect(p.loop).toEqual({ id: loopId, name: 'Wizard edit' });
    expect(p.plan.preview.filter((r) => r.action === 'reuse')).toHaveLength(5);
    expect(p.plan.newTabs).toBe(1);
    await h.orch({ type: 'orchSave', draft: d });
    await Promise.all(h.hooks);
    expect(h.tabs.opened).toHaveLength(6);
    expect(h.tabs.opened.at(-1)).toBe(geminiUrl('edit-gm-new'));
    expect((await h.loop({ type: 'loopTabsStatus', projectId: loopId })).rows.every((r) => r.state === 'open')).toBe(true);
    expect(h.world.calls).toEqual([]);
  });
});
