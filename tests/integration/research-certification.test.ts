/**
 * Expanded fixture certification (#42): the scenarios the owner's live pilot
 * will exercise, each driven end to end through the real modules in one
 * test: the pool save route and its session-tab hook (#29, #66), the
 * session tab service with every owner preference on, the start gate, the
 * research loop engine with a linked pool (#28, #35), the shared scheduler
 * and leases (#36), Drive receipts (#37), the register gate (#38) and the
 * coordinator rollover (#31).
 *
 * Scenarios already proven elsewhere are not repeated here; the matrix in
 * docs/M7-CERTIFICATION.md points at those tests.
 *
 * FIXTURE-CERTIFIED only: fake chat pages, fake tabs, fake Drive and a fake
 * register. Synthetic URLs and IDs. Nothing here is live certification.
 */
import { describe, expect, it } from 'vitest';
import { routeLoop } from '../../src/background/loopRoutes';
import { routeOrchestration } from '../../src/background/orchestrationRoutes';
import type { UiResponseMap } from '../../src/shared/types/messages';
import type { SessionTabPreferences } from '../../src/research/loop/SessionTabPlan';
import { SessionTabService, type TabGroupsPort } from '../../src/research/loop/sessionTabs';
import { sessionTabProjectsFor } from '../../src/research/loop/sessionTabPool';
import { draftFromProject } from '../../src/research/orchestration/configDraft';
import { REGISTER_COLUMNS } from '../../src/research/orchestration/registerGate';
import { chatgptUrl, perplexityUrl } from '../orchestrationFixtures';
import { pool } from './poolHarness';
import { FakeTabs, MemoryArea } from './sessionTabFakes';

/** The owner's six preferences (owner decision 2026-12-19), all on. */
const OWNER_PREFS: SessionTabPreferences = { autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: true };

type Pool = Awaited<ReturnType<typeof pool>>;

/** A fake chrome.tabs.group / chrome.tabGroups pair that records group titles. */
class FakeGroups {
  next = 500;
  readonly titles = new Map<number, string>();
  readonly members = new Map<number, Set<number>>();
  port(): TabGroupsPort {
    return {
      group: async (tabIds, groupId) => {
        const id = groupId ?? this.next++;
        const set = this.members.get(id) ?? new Set<number>();
        for (const t of tabIds) set.add(t);
        this.members.set(id, set);
        return id;
      },
      title: async (groupId, title) => void this.titles.set(groupId, title),
    };
  }
}

/** Session tabs over a pool harness's stores, wired like extension/background/index.ts. */
function tabsFor(s: Pick<Pool, 'repo' | 'registry' | 'rollover' | 'clock'>, tabs = new FakeTabs(), store = new MemoryArea(), groups = new FakeGroups()) {
  const make = () =>
    new SessionTabService({
      tabs: tabs.port(),
      waitForLoad: async (id) => ({ url: tabs.tabs.get(id) ?? '' }),
      isAllowed: async () => true,
      groups: groups.port(),
      store,
      listProjects: async () => sessionTabProjectsFor(await s.repo.listProjects(), { registry: s.registry, rollover: s.rollover }),
      now: s.clock.now,
    });
  const svc = make();
  /** The pool-save hook of extension/background/index.ts (sessionTabsAfterPoolSave), awaited here. */
  const afterPoolSave = async (registryProjectId: string) => {
    for (const lp of await s.repo.listProjects()) {
      if (lp.orchestration?.registryProjectId !== registryProjectId) continue;
      await svc.afterSave(lp.id, lp.autoOpenOnSave, { recordNotice: true });
    }
  };
  return { tabs, store, groups, make, svc, afterPoolSave };
}

/** The owner saves the pool unchanged through the real save route; resolves once the tab hook has run. */
async function savePool(s: Pool, afterPoolSave: (id: string) => Promise<void>) {
  let hook: Promise<void> = Promise.resolve();
  const current = (await s.registry.get(s.rp.id))!;
  const saved = await routeOrchestration({ type: 'orchSave', draft: draftFromProject(current) }, { registry: s.registry, loops: s.repo, now: s.clock.now, afterSave: (id) => (hook = afterPoolSave(id)) });
  await hook;
  return saved;
}

/** Every conversation URL of a pool (coordinator and researchers). */
const poolUrls = (s: Pool) => [s.coord, ...s.rp.researchers.map((r) => r.conversationUrl!)];

/** Every researcher prompt typed so far, per researcher ID. */
const promptCounts = (s: Pool) => Object.fromEntries(s.rp.researchers.map((r) => [r.id, s.prompts(r.id).length]));

describe('M7 fixture certification: 1 coordinator + 4 Perplexity + 4 Gemini (#42 scenario a)', () => {
  it('save opens 9 background tabs in one named group (reusing an open one), sends nothing, starts only on click, runs a full wave, then "Next" exactly once', async () => {
    const s = await pool({ perplexity: 4, gemini: 4, tag: 'cert-a', waves: 2 });
    expect(s.rp.researchers).toHaveLength(8);
    const t = tabsFor(s);
    await t.svc.setPreferences(OWNER_PREFS);
    // The owner already had one researcher conversation open.
    const own = t.tabs.userOpen(s.rp.researchers[2]!.conversationUrl!);
    await s.engine.linkRegistry(s.id, s.rp.id);

    // 1. Save through the real route: the hook opens the linked loop's sessions.
    await savePool(s, t.afterPoolSave);
    const status = await t.svc.status(s.id);
    expect(status).toHaveLength(9);
    expect(status.every((x) => x.state === 'open')).toBe(true);
    expect(t.tabs.opened.sort()).toEqual(poolUrls(s).filter((u) => u !== s.rp.researchers[2]!.conversationUrl).sort());
    expect(t.tabs.ops.filter((o) => o.startsWith('open:'))).toEqual(Array(8).fill('open:background'));
    expect(status.find((x) => x.sessionId === s.rp.researchers[2]!.id)).toMatchObject({ tabId: own, owned: false });
    // One group for the project, titled with its display name; the owner's own tab is left out of it.
    expect(t.groups.members.size).toBe(1);
    const [groupId, members] = [...t.groups.members][0]!;
    expect(members.has(own)).toBe(false);
    expect(members.size).toBe(8);
    expect(t.groups.titles.get(groupId)).toBe('Pool loop cert-a');
    // No Drive tab, no notice (9 is within the threshold of 12), nothing typed anywhere.
    expect([...t.tabs.tabs.values()].some((u) => /drive\.google|docs\.google/.test(u))).toBe(false);
    expect(await t.svc.notice(s.id)).toBeUndefined();
    expect(s.world.calls).toEqual([]);
    // Saving again is idempotent.
    await savePool(s, t.afterPoolSave);
    expect(t.tabs.tabs.size).toBe(9);

    // 2. The start gate opens, but research does not start by itself.
    // The gate as the dashboard's status route computes it (pool roster, every tab open, loop ready).
    const st = (await routeLoop({ type: 'loopTabsStatus', projectId: s.id }, { engine: s.engine, google: {} as never, sessionTabs: t.svc })) as UiResponseMap['loopTabsStatus'];
    expect(st.gate).toEqual({ allowed: true, reasons: [] });
    expect(st.rows).toHaveLength(9);
    expect(JSON.stringify(st)).not.toMatch(/https?:/);
    for (let i = 0; i < 10; i++) {
      s.clock.tick(5_000);
      await s.engine.tick();
    }
    expect(s.world.calls).toEqual([]);
    expect((await s.repo.getProject(s.id))!.status).toBe('awaiting_user');

    // 3. The owner's click: one wave, one prompt per researcher conversation, receipts, register gate.
    await s.engine.start(s.id);
    const ready = await s.until((x) => x.status === 'awaiting_user' && x.phase === 'ready', 200);
    expect(ready.blockedReason).toMatch(/Round complete/);
    expect(s.nexts).toHaveLength(1);
    expect(Object.values(promptCounts(s))).toEqual(Array(8).fill(1));
    const v = await s.engine.view(s.id);
    expect(v.assignments).toHaveLength(8);
    expect(v.assignments.every((a) => a.status === 'completed' && a.v2?.receipt?.content === 'checked' && a.v2.receipt.method === 'drive_api')).toBe(true);
    expect(v.rounds.at(-1)!.wave!.gate).toMatchObject({ open: true, problems: [] });
    expect(s.sheet.values).toHaveLength(9);
    const receiptsMsg = s.world.userTexts(s.coord).filter((x) => x.includes('verified_receipts'));
    expect(receiptsMsg).toHaveLength(1);
    expect(receiptsMsg[0]).not.toMatch(/https?:/);

    // 4. Between waves nothing is sent by itself (one wave per click, auto-continue off).
    for (let i = 0; i < 20; i++) {
      s.clock.tick(5_000);
      await s.engine.tick();
    }
    expect(s.nexts).toHaveLength(1);
    // Wave 1 gave every lease and scheduler slot back.
    expect(await s.leases.live(s.clock.t)).toEqual([]);

    // 5. "Next" exactly once: a second request while the wave runs is refused.
    await s.engine.requestNext(s.id);
    await expect(s.engine.requestNext(s.id)).rejects.toThrow();
    await s.until((x) => x.phase === 'researching' || x.phase === 'completed', 40);
    expect(s.nexts).toHaveLength(2);
    expect(s.nexts.filter((n) => /\[bia nonce /.test(n))).toHaveLength(2);
    // (The harness's random source is constant, so both nonces are equal here; nonce freshness is covered in research-loop-protocol-v2.test.ts.)
    // Wave 2 holds leases only on this project's researcher conversations.
    expect((await s.leases.live(s.clock.t)).every((l) => l.projectId === s.rp.id)).toBe(true);
  });
});

describe('M7 fixture certification: expanded pools (#42 scenario b)', () => {
  it('1 + 8 + 8: a save above 12 tabs waits for the owner; once confirmed, a full wave dispatches each of the 16 researchers once and the gate opens', async () => {
    const s = await pool({ perplexity: 8, gemini: 8, tag: 'cert-b' });
    const t = tabsFor(s);
    await t.svc.setPreferences(OWNER_PREFS);
    await s.engine.linkRegistry(s.id, s.rp.id);
    await savePool(s, t.afterPoolSave);
    // 17 new tabs exceeds the threshold of 12: nothing opens, a notice (no URLs) waits for the owner.
    expect(t.tabs.tabs.size).toBe(0);
    const notice = await t.svc.notice(s.id);
    expect(notice?.text).toBeTruthy();
    expect(notice!.text).not.toMatch(/https?:/);
    const confirmed = await t.svc.open({ kind: 'project', projectId: s.id }, { confirmed: true });
    expect(confirmed).toMatchObject({ executed: true, opened: 17 });
    expect(await t.svc.notice(s.id)).toBeUndefined();

    await s.engine.start(s.id);
    const ready = await s.until((x) => x.status === 'awaiting_user' && x.phase === 'ready', 400);
    expect(ready.blockedReason).toMatch(/Round complete/);
    expect(Object.values(promptCounts(s))).toEqual(Array(16).fill(1));
    const v = await s.engine.view(s.id);
    expect(v.rounds.at(-1)!.wave!.roster.agents).toHaveLength(16);
    expect(v.rounds.at(-1)!.wave!.gate).toMatchObject({ open: true, problems: [] });
    expect(s.sheet.values).toHaveLength(17);
    expect(s.nexts).toHaveLength(1);
    expect(t.tabs.tabs.size).toBe(17);
  });

  it('a 10 + 10 registry plans 21 session tabs, which wait for confirmation', async () => {
    const s = await pool({ perplexity: 10, gemini: 10, tag: 'cert-b10' });
    const t = tabsFor(s);
    await t.svc.setPreferences(OWNER_PREFS);
    await s.engine.linkRegistry(s.id, s.rp.id);
    const plan = await t.svc.preview({ kind: 'project', projectId: s.id });
    expect(plan.newTabs).toBe(21);
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.preview.filter((r) => r.role === 'researcher')).toHaveLength(20);
    expect(JSON.stringify(plan.preview)).not.toMatch(/fixture-cert-b10/);
  });
});

describe('M7 fixture certification: two projects at once (#42 scenario c)', () => {
  /** Both coordinators record their rows with a project_id column, as one shared register would. */
  async function twoProjects() {
    const a = await pool({ tag: 'cert-ca', perplexity: 4, gemini: 4, integrate: false });
    const b = await pool({ tag: 'cert-cb', perplexity: 4, gemini: 4, integrate: false, shared: a.shared });
    a.sheet.values = [[...REGISTER_COLUMNS, 'project_id']];
    for (const [s, tag] of [[a, 'cert-ca'], [b, 'cert-cb']] as const) {
      s.world.conv(s.coord).respond = (text) => {
        const r = s.coordinatorScript(text);
        if (!r) return r;
        if (text.includes('verified_receipts')) {
          const json = JSON.parse(text.slice(text.indexOf('```json') + 7, text.lastIndexOf('```'))) as { wave_id: string; receipts: { assignment_id: string; file_id: string; evidence_ids: string[] }[] };
          for (const x of json.receipts) for (const ev of x.evidence_ids) s.sheet.values.push([ev, x.assignment_id, json.wave_id, x.file_id, 'integrated', new Date(s.clock.t).toISOString(), s.rp.id]);
        }
        // Each project names its own documents (they share one fixture folder).
        return { ...r, text: r.text.replaceAll('-Report"', `-${tag}-Report"`) };
      };
    }
    return { a, b };
  }

  it('interleaved waves under one engine: leases exclusive at every step, no prompt or receipt crosses projects, both gates open', async () => {
    const { a, b } = await twoProjects();
    const engine = a.engine;
    const t = tabsFor(a);
    await t.svc.setPreferences(OWNER_PREFS);
    await engine.linkRegistry(a.id, a.rp.id);
    await engine.linkRegistry(b.id, b.rp.id);
    await t.svc.open({ kind: 'all' }, { confirmed: true });
    // Two projects, two named groups, 18 tabs.
    expect(t.tabs.tabs.size).toBe(18);
    expect([...t.groups.titles.values()].sort()).toEqual(['Pool loop cert-ca', 'Pool loop cert-cb']);

    const owner = new Map<string, string>();
    for (const s of [a, b]) for (const r of s.rp.researchers) owner.set(r.conversationUrl!, s.rp.id);
    const keyOwner = new Map<string, string>();
    await engine.start(a.id);
    await engine.start(b.id);
    let maxLive = 0;
    for (let i = 0; i < 300; i++) {
      a.clock.tick(1_000);
      await engine.tick();
      const live = await a.leases.live(a.clock.t);
      maxLive = Math.max(maxLive, live.length);
      // One live lease per conversation, and a conversation is only ever leased to its own project.
      expect(new Set(live.map((l) => l.conversationKey)).size).toBe(live.length);
      for (const l of live) {
        const prev = keyOwner.get(l.conversationKey);
        if (prev) expect(l.projectId).toBe(prev);
        keyOwner.set(l.conversationKey, l.projectId);
      }
      const [pa, pb] = [(await a.repo.getProject(a.id))!, (await a.repo.getProject(b.id))!];
      if (pa.phase === 'ready' && pb.phase === 'ready') break;
    }
    // The waves really overlapped.
    expect(maxLive).toBeGreaterThan(1);
    expect(new Set(keyOwner.values())).toEqual(new Set([a.rp.id, b.rp.id]));

    for (const [s, other] of [[a, b], [b, a]] as const) {
      const v = await engine.view(s.id);
      expect(v.project.phase).toBe('ready');
      expect(v.rounds.at(-1)!.wave!.gate).toMatchObject({ open: true, problems: [] });
      // Each researcher got exactly its own project's assignment, in its own conversation.
      for (const r of s.rp.researchers) {
        const texts = s.prompts(r.id);
        expect(texts).toHaveLength(1);
        expect(texts[0]).toContain(`-${s === a ? 'cert-ca' : 'cert-cb'}-Report`);
      }
      // Receipts name only this project's documents.
      const files = v.assignments.map((x) => x.v2!.receipt!.fileId);
      const otherFiles = (await engine.view(other.id)).assignments.map((x) => x.v2!.receipt!.fileId);
      expect(files.filter((f) => otherFiles.includes(f))).toEqual([]);
      const receipts = s.world.userTexts(s.coord).filter((x) => x.includes('verified_receipts'));
      expect(receipts).toHaveLength(1);
      for (const f of otherFiles) expect(receipts[0]).not.toContain(f);
      expect(s.nexts).toHaveLength(1);
    }
    // Each coordinator only ever saw its own project.
    expect(a.world.userTexts(a.coord).some((x) => x.includes(b.rp.id))).toBe(false);
    expect(b.world.userTexts(b.coord).some((x) => x.includes(a.rp.id))).toBe(false);
    expect(await a.leases.live(a.clock.t)).toEqual([]);
    const sched = (await a.schedulerStore.load())!;
    expect(sched.running).toEqual([]);
    expect(sched.queue).toEqual([]);
  });

  it('a live lease held by another project refuses the conversation (exclusive leases)', async () => {
    const { a, b } = await twoProjects();
    const r = a.rp.researchers[0]!;
    const key = (await (async () => {
      await a.engine.linkRegistry(a.id, a.rp.id);
      await a.engine.start(a.id);
      await a.until((x) => x.phase === 'researching', 20);
      return (await a.engine.view(a.id)).assignments.find((x) => x.v2?.agentId === r.id)!.v2!.conversationKey;
    })());
    const foreign = await b.leases.acquire({ conversationKey: key, projectId: b.rp.id, agentId: b.rp.researchers[0]!.id, holder: 'research-loop-engine', ttlMs: 60_000, now: a.clock.t });
    expect(foreign.ok).toBe(false);
  });
});

describe('M7 fixture certification: restart mid-wave (#42 scenario d)', () => {
  it('a browser and service-worker restart mid-wave: tabs restored without duplicates, no prompt sent twice, no premature "Next"', async () => {
    const s = await pool({ perplexity: 4, gemini: 4, tag: 'cert-d', waves: 2 });
    const t = tabsFor(s);
    await t.svc.setPreferences(OWNER_PREFS);
    await s.engine.linkRegistry(s.id, s.rp.id);
    await savePool(s, t.afterPoolSave);
    expect(t.tabs.tabs.size).toBe(9);
    // Two researchers are slow, so the restart lands with their prompts not yet typed.
    const slow = s.rp.researchers.slice(0, 2);
    for (const r of slow) s.convs.get(r.id)!.pending = { text: 'earlier answer', polls: 50, left: 50 };

    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching', 20);
    await s.step(6);
    const before = promptCounts(s);
    expect(before[slow[0]!.id]).toBe(0);
    expect(Object.values(before).filter((n) => n === 1).length).toBeGreaterThan(0);
    expect(s.nexts).toHaveLength(1);

    // The browser restarts: Chrome restores 7 of the 9 tabs (new IDs); the worker restarts with new instances over the same stores.
    t.tabs.restart();
    const lost = [...t.tabs.tabs].filter(([, u]) => u === slow[0]!.conversationUrl || u === s.coord);
    for (const [id] of lost) t.tabs.tabs.delete(id);
    expect(t.tabs.tabs.size).toBe(7);
    s.restart();
    const svc2 = t.make();
    const restored = await svc2.restore();
    expect(restored).toMatchObject({ executed: true, opened: 2, reused: 7 });
    expect(t.tabs.tabs.size).toBe(9);
    expect(new Set(t.tabs.tabs.values()).size).toBe(9);
    expect((await svc2.status(s.id)).every((x) => x.state === 'open')).toBe(true);
    await s.engine.recover();

    // No premature "Next" while the wave is still open.
    await expect(s.engine.requestNext(s.id)).rejects.toThrow();
    for (const r of slow) s.convs.get(r.id)!.pending!.left = 1;
    await s.until((x) => x.status === 'awaiting_user' && x.phase === 'ready', 300);
    expect(Object.values(promptCounts(s))).toEqual(Array(8).fill(1));
    expect(s.nexts).toHaveLength(1);
    expect((await s.engine.view(s.id)).rounds.at(-1)!.wave!.gate).toMatchObject({ open: true });
    // A second restart between waves sends nothing by itself and opens no tab.
    s.restart();
    await s.engine.recover();
    expect((await t.make().restore()).opened).toBe(0);
    for (let i = 0; i < 10; i++) {
      s.clock.tick(5_000);
      await s.engine.tick();
    }
    expect(s.nexts).toHaveLength(1);
    expect(t.tabs.tabs.size).toBe(9);
  });
});

describe('M7 fixture certification: coordinator replacement mid-wave (#42 scenario e)', () => {
  it('manual rollover: researcher sessions, tabs and outstanding assignments are kept; exactly one active coordinator; receipts go to the new one', async () => {
    const s = await pool({ perplexity: 4, gemini: 4, tag: 'cert-e', waves: 2 });
    const t = tabsFor(s);
    await t.svc.setPreferences(OWNER_PREFS);
    await s.engine.linkRegistry(s.id, s.rp.id);
    await savePool(s, t.afterPoolSave);
    const researcherTabs = (await t.svc.status(s.id)).filter((x) => x.sessionId !== 'coordinator').map((x) => [x.sessionId, x.tabId]);
    // Half the researchers are slow, so their assignments are still outstanding when the rollover starts.
    const slow = s.rp.researchers.slice(0, 4);
    for (const r of slow) s.convs.get(r.id)!.pending = { text: 'earlier answer', polls: 40, left: 40 };
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching', 20);
    await s.step(4);
    const outstanding = (await s.engine.view(s.id)).assignments.filter((a) => a.status !== 'completed').map((a) => a.v2!.assignmentId).sort();
    expect(outstanding.length).toBeGreaterThan(0);
    const allIds = (await s.engine.view(s.id)).assignments.map((a) => a.v2!.assignmentId).sort();

    const begun = await s.engine.rolloverBegin(s.id);
    expect(begun).toMatchObject({ state: 'requested', oldGeneration: 1, lastWaveId: 'W-001' });
    // While frozen, the coordinator tab is held; researcher tabs stay.
    expect((await t.svc.preview({ kind: 'project', projectId: s.id })).preview.find((r) => r.sessionId === 'coordinator')).toMatchObject({ action: 'skip', reason: 'rollover_in_progress' });

    const newCoord = chatgptUrl('cert-e-coord-2');
    const old = s.world.conv(s.coord).respond;
    s.world.add(newCoord, 'chatgpt', (text, c) => {
      const ready = text.match(/\{"type":"coordinator_ready"[^\n]*\}/)?.[0];
      if (ready) return { text: 'Taking over.\n```json\n' + ready + '\n```', polls: 1 };
      return old(text, c);
    });
    await expect(s.engine.rolloverCapture(s.id, perplexityUrl('cert-e-wrong'))).rejects.toThrow(/ChatGPT conversation/);
    await s.engine.rolloverCapture(s.id, newCoord);
    await s.engine.rolloverSend(s.id);
    // The slow researchers finish meanwhile.
    for (const r of slow) s.convs.get(r.id)!.pending!.left = 1;
    for (let k = 0; k < 8; k++) {
      s.clock.tick(1_000);
      await s.engine.tick();
    }
    expect((await s.engine.rolloverStatus(s.id))!.state).toBe('activated');

    // Exactly one active coordinator; generation 1 archived; researchers unchanged.
    const rp = (await s.registry.get(s.rp.id))!;
    expect(rp.coordinator.active).toMatchObject({ generation: 2, conversationUrl: newCoord });
    expect(rp.coordinator.archived.map((g) => g.generation)).toEqual([1]);
    expect(rp.researchers.map((r) => [r.id, r.conversationUrl])).toEqual(s.rp.researchers.map((r) => [r.id, r.conversationUrl]));

    // With the default of 8 researchers at once (owner decision 2026-12-19) the wave can already be complete here.
    const cur = (await s.repo.getProject(s.id))!;
    if (cur.status !== 'running' && !(cur.status === 'awaiting_user' && cur.phase === 'ready')) await s.engine.resume(s.id);
    await s.until((x) => x.status === 'awaiting_user' && x.phase === 'ready', 200);
    const v = await s.engine.view(s.id);
    // The same assignments, none re-dispatched: one prompt per researcher across the rollover.
    expect(v.assignments.map((a) => a.v2!.assignmentId).sort()).toEqual(allIds);
    expect(Object.values(promptCounts(s))).toEqual(Array(8).fill(1));
    expect(v.rounds.at(-1)!.wave!.gate).toMatchObject({ open: true });
    // Receipts went to the new coordinator only; the old one got nothing after the rollover began.
    expect(s.world.userTexts(newCoord).filter((x) => x.includes('verified_receipts'))).toHaveLength(1);
    expect(s.world.userTexts(s.coord).some((x) => x.includes('verified_receipts'))).toBe(false);

    // Tabs: the coordinator session now points at generation 2; researcher tabs are the same tabs.
    await t.svc.open({ kind: 'project', projectId: s.id });
    const after = await t.svc.status(s.id);
    expect(after.find((x) => x.sessionId === 'coordinator')).toMatchObject({ generation: 2, state: 'open' });
    expect(after.filter((x) => x.sessionId !== 'coordinator').map((x) => [x.sessionId, x.tabId])).toEqual(researcherTabs);
    // The old coordinator's tab was not closed.
    expect([...t.tabs.tabs.values()]).toContain(s.coord);

    // The next "Next" goes to the new coordinator once, with wave IDs continuing.
    await s.engine.requestNext(s.id);
    await s.until((x) => x.phase === 'researching' || x.phase === 'completed', 40);
    expect(s.world.userTexts(newCoord).filter((x) => /\[bia nonce /.test(x))).toHaveLength(1);
    expect(s.nexts).toHaveLength(2);
  });
});
