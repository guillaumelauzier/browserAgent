import { describe, expect, it } from 'vitest';
import { IndexedDbRegistryStore, MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { intentProblem } from '../../src/research/loop/dispatch';
import { readdressUnsent } from '../../src/research/loop/rolloverFlow';
import type { ChatTurn } from '../../src/research/loop/types';
import { validateProject } from '../../src/research/orchestration/registry';
import {
  IndexedDbRolloverStore,
  MemoryRolloverStore,
  RolloverManager,
  checkReady,
  type PendingWork,
  type RolloverIntent,
  type RolloverStore,
} from '../../src/research/orchestration/rollover';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { T0, chatgptUrl, fixtureProject, seqRandom } from '../orchestrationFixtures';

const PENDING: PendingWork[] = [
  { assignmentId: 'W-003-A1', agentId: 'perplexity-x', waveId: 'W-003', status: 'research_in_progress' },
  { assignmentId: 'W-003-A5', agentId: 'gemini-y', waveId: 'W-003', status: 'waiting_for_publication' },
];
const WAVES = { lastWaveId: 'W-003', lastWave: 3, usedWaveIds: ['W-001', 'W-002', 'W-003'] };
const NEW = chatgptUrl('p-coord-2');

async function setup(intents: RolloverStore = new MemoryRolloverStore()) {
  const registry = new MemoryRegistryStore();
  const project = await registry.save(fixtureProject({ perplexity: 4, gemini: 4 }), null);
  const other = await registry.save(fixtureProject({ tag: 'o', perplexity: 1, gemini: 1 }), null);
  let t = T0;
  const deps = { intents, registry, now: () => ++t, random: seqRandom('ro') };
  return { registry, intents, project, other, deps, mgr: () => new RolloverManager(deps) };
}

const ready = (i: Pick<RolloverIntent, 'projectId' | 'nonce'>) => '```json\n' + JSON.stringify({ type: 'coordinator_ready', protocol: 'bia.assignments/v2', project_id: i.projectId, nonce: i.nonce }) + '\n```';

async function invariants(s: Awaited<ReturnType<typeof setup>>) {
  const p = (await s.registry.get(s.project.id))!;
  expect(validateProject(p)).toEqual([]);
  expect([p.coordinator.active, ...p.coordinator.archived].filter((g) => g.state === 'active')).toHaveLength(1);
  // Researchers (IDs and URLs) are never touched by a rollover.
  expect(p.researchers).toEqual(s.project.researchers);
  return p;
}

describe('coordinator rollover (#31)', () => {
  it('moves a proven-unsent prompt to the successor without reusing the old conversation baseline', () => {
    const old = chatgptUrl('fixture-predecessor');
    const saved: ChatTurn = { id: 'fixture-turn', projectId: 'fixture-project', session: 'coordinator', kind: 'next',
      text: 'Next', url: old, state: 'failed', attempts: 1, baseline: { userCount: 6, assistantCount: 6 },
      attemptLog: [{ at: T0, outcome: 'not_sent' }], createdAt: T0, updatedAt: T0 };
    const uncertain = { ...saved, attemptLog: [{ at: T0, outcome: 'unclear' as const }] };
    expect(readdressUnsent(uncertain, NEW)).toBe(false);
    expect(uncertain.url).toBe(old);
    expect(readdressUnsent(saved, NEW)).toBe(true);
    expect(saved).toMatchObject({ url: NEW, text: 'Next', state: 'pending', attempts: 0, attemptLog: [{ outcome: 'not_sent' }] });
    expect(saved.baseline).toBeUndefined();
    expect(intentProblem(saved, NEW)).toBeUndefined();
    expect(intentProblem(saved, old)).toMatch(/conversation changed/);
  });
  it('happy path: freeze, capture, handoff, verify, atomic activation, archive old URL', async () => {
    const s = await setup();
    const m = s.mgr();
    let i = await m.begin(s.project.id, 'context_exhausted', { pending: PENDING, waves: WAVES, promptVersionId: 'global#2' });
    expect(await m.isFrozen(s.project.id)).toBe(true);
    expect(await m.isFrozen(s.other.id)).toBe(false);
    await expect(m.begin(s.project.id, 'owner_request', { pending: [], waves: WAVES })).rejects.toThrow(/already in progress/);

    i = await m.captureConversation(i.id, NEW);
    i = await m.prepareHandoff(i.id, 'MASTER PROMPT v2');
    const text = await m.handoffText(i.id);
    expect(text).toMatch(/^MASTER PROMPT v2/);
    for (const p of PENDING) expect(text).toContain(p.assignmentId);
    expect(text).toContain('W-001, W-002, W-003');
    expect(text).toContain(i.nonce);
    for (const r of s.project.researchers) expect(text).not.toContain(r.conversationUrl!);
    expect(text).not.toContain(s.project.coordinator.active.conversationUrl);

    i = await m.recordSubmit(i.id, 'sent');
    i = await m.verify(i.id, ready(i));
    expect(i.state).toBe('verified');
    // Still frozen until the registry switched.
    expect(await m.isFrozen(s.project.id)).toBe(true);
    i = await m.activate(i.id);
    expect(i.state).toBe('activated');
    expect(await m.isFrozen(s.project.id)).toBe(false);

    const p = await invariants(s);
    expect(p.coordinator.active).toMatchObject({ generation: 2, conversationUrl: NEW, promptVersionId: 'global#2' });
    expect(p.coordinator.archived).toEqual([expect.objectContaining({ generation: 1, conversationUrl: s.project.coordinator.active.conversationUrl, archiveReason: 'rollover', state: 'archived' })]);
    expect(i.pending).toEqual(PENDING);
    expect(i.waves).toEqual(WAVES);
  });

  it('pins the new generation to the carried prompt version and digest, else to the old generation’s pin (#30)', async () => {
    const D1 = 'a'.repeat(64);
    const D2 = 'b'.repeat(64);
    const run = async (s: Awaited<ReturnType<typeof setup>>, carry: { promptVersionId?: string; promptDigest?: string }) => {
      const m = s.mgr();
      let i = await m.begin(s.project.id, 'owner_request', { pending: [], waves: WAVES, ...carry });
      i = await m.captureConversation(i.id, NEW);
      i = await m.prepareHandoff(i.id, 'MASTER PROMPT');
      i = await m.recordSubmit(i.id, 'sent');
      i = await m.verify(i.id, ready(i));
      await m.activate(i.id);
      return invariants(s);
    };
    // The then-active version is carried.
    let s = await setup();
    let p = await run(s, { promptVersionId: 'global#2', promptDigest: D2 });
    expect(p.coordinator.active).toMatchObject({ generation: 2, promptVersionId: 'global#2', promptDigest: D2 });

    // No active library version: the old generation's pin (with its digest) carries over.
    s = await setup();
    const cur = (await s.registry.get(s.project.id))!;
    cur.coordinator.active = { ...cur.coordinator.active, promptVersionId: 'global#1', promptDigest: D1 };
    await s.registry.save(cur, cur.revision);
    s.project = (await s.registry.get(s.project.id))!;
    p = await run(s, {});
    expect(p.coordinator.active).toMatchObject({ generation: 2, promptVersionId: 'global#1', promptDigest: D1 });
    expect(p.coordinator.archived[0]).toMatchObject({ generation: 1, promptVersionId: 'global#1', promptDigest: D1 });
  });

  it('captures the URL once and refuses conversations already in use', async () => {
    const s = await setup();
    const m = s.mgr();
    const i = await m.begin(s.project.id, 'owner_request', { pending: [], waves: WAVES });
    await expect(m.captureConversation(i.id, 'https://chatgpt.com/')).rejects.toThrow(/existing ChatGPT conversation/);
    await expect(m.captureConversation(i.id, s.project.coordinator.active.conversationUrl)).rejects.toThrow(/already used by this project/);
    await expect(m.captureConversation(i.id, s.other.coordinator.active.conversationUrl)).rejects.toThrow(/another project/);
    await m.captureConversation(i.id, NEW);
    expect((await m.captureConversation(i.id, NEW + '/')).newUrl).toBe(NEW);
    await expect(m.captureConversation(i.id, chatgptUrl('p-coord-3'))).rejects.toThrow(/already captured/);
  });

  it('unclear handoff send is reconciled by marker, never blindly re-sent', async () => {
    const s = await setup();
    const m = s.mgr();
    let i = await m.begin(s.project.id, 'owner_request', { pending: PENDING, waves: WAVES });
    await m.captureConversation(i.id, NEW);
    await m.prepareHandoff(i.id, 'MASTER');
    i = await m.recordSubmit(i.id, 'unclear');
    expect(i.state).toBe('submit_uncertain');
    await expect(m.handoffText(i.id)).rejects.toThrow(/expected handoff_prepared/);
    expect((await m.reconcileSubmit(i.id, ['bia-000000000000'])).state).toBe('submit_uncertain');
    expect((await m.reconcileSubmit(i.id, [i.marker])).state).toBe('handoff_submitted');
  });

  it('failed verification rolls back: the old generation stays active and dispatch resumes', async () => {
    const s = await setup();
    const m = s.mgr();
    let i = await m.begin(s.project.id, 'context_exhausted', { pending: PENDING, waves: WAVES });
    await m.captureConversation(i.id, NEW);
    await m.prepareHandoff(i.id, 'MASTER');
    i = await m.recordSubmit(i.id, 'sent');
    const wrong = [ready({ projectId: s.other.id, nonce: i.nonce }), ready({ projectId: s.project.id, nonce: 'n-wrong' }), 'I am ready!'];
    for (const r of wrong) i = await m.verify(i.id, r);
    expect(i.state).toBe('rolled_back');
    expect(await m.isFrozen(s.project.id)).toBe(false);
    const p = await invariants(s);
    expect(p.coordinator.active.generation).toBe(1);
    expect(p.coordinator.archived).toEqual([]);
  });

  it('a concurrent registry change makes activation roll back instead of overwriting', async () => {
    const s = await setup();
    const m = s.mgr();
    let i = await m.begin(s.project.id, 'owner_request', { pending: [], waves: WAVES });
    await m.captureConversation(i.id, NEW);
    await m.prepareHandoff(i.id, 'MASTER');
    i = await m.recordSubmit(i.id, 'sent');
    await m.verify(i.id, ready(i));
    // Another rollover/editor switched the generation meanwhile.
    const cur = (await s.registry.get(s.project.id))!;
    const bumped = structuredClone(cur);
    bumped.coordinator.archived.push({ ...bumped.coordinator.active, state: 'archived', archivedAt: T0 });
    bumped.coordinator.active = { generation: 2, conversationUrl: chatgptUrl('p-coord-other'), state: 'active', activatedAt: T0 };
    await s.registry.save(bumped, cur.revision);
    expect((await m.activate(i.id)).state).toBe('rolled_back');
    expect((await s.registry.get(s.project.id))!.coordinator.active.conversationUrl).toBe(chatgptUrl('p-coord-other'));
  });

  it('recovery releases an obsolete freeze when another successor is already active', async () => {
    const s = await setup();
    const m = s.mgr();
    const i = await m.begin(s.project.id, 'context_exhausted', { pending: PENDING, waves: WAVES });
    await m.captureConversation(i.id, NEW);
    const p = (await s.registry.get(s.project.id))!;
    p.coordinator.archived.push({ ...p.coordinator.active, state: 'archived', archivedAt: T0 });
    const other = chatgptUrl('fixture-successor-other');
    p.coordinator.active = { generation: 2, conversationUrl: other, state: 'active', activatedAt: T0 };
    await s.registry.save(p, p.revision);
    const restarted = s.mgr();
    expect(await restarted.recover()).toEqual([expect.objectContaining({ id: i.id, state: 'rolled_back' })]);
    expect(await restarted.isFrozen(s.project.id)).toBe(false);
    expect((await invariants(s)).coordinator.active.conversationUrl).toBe(other);
  });

  const steps: ((m: RolloverManager, i: RolloverIntent) => Promise<unknown>)[] = [
    (m, i) => m.captureConversation(i.id, NEW),
    (m, i) => m.prepareHandoff(i.id, 'MASTER'),
    (m, i) => m.recordSubmit(i.id, 'sent'),
    async (m, i) => m.verify(i.id, ready((await m['d'].intents.get(i.id))!)),
    (m, i) => m.activate(i.id),
  ];

  it.each(steps.map((_, k) => [k]))('crash after step %i: restart leaves exactly one active coordinator and resumes', async (k) => {
    const s = await setup();
    const first = await s.mgr().begin(s.project.id, 'context_exhausted', { pending: PENDING, waves: WAVES });
    for (let j = 0; j <= k; j++) await steps[j]!(s.mgr(), first);
    // Crash: a fresh manager over the same durable stores.
    const after = s.mgr();
    const [recovered] = await after.recover();
    await invariants(s);
    const state = (await s.intents.get(first.id))!.state;
    expect(await after.isFrozen(s.project.id)).toBe(state !== 'activated');
    // Resume from wherever it stopped.
    for (let j = k + 1; j < steps.length; j++) await steps[j]!(after, first);
    expect((await s.intents.get(first.id))!.state).toBe('activated');
    const p = await invariants(s);
    expect(p.coordinator.active.conversationUrl).toBe(NEW);
    expect(p.coordinator.archived).toHaveLength(1);
    void recovered;
  });

  it('crash between the registry switch and the intent record is reconciled as activated', async () => {
    const s = await setup();
    const m = s.mgr();
    let i = await m.begin(s.project.id, 'owner_request', { pending: [], waves: WAVES });
    await m.captureConversation(i.id, NEW);
    await m.prepareHandoff(i.id, 'MASTER');
    i = await m.recordSubmit(i.id, 'sent');
    await m.verify(i.id, ready(i));
    const put = s.intents.put.bind(s.intents);
    let fail = true;
    s.intents.put = async (x) => {
      if (fail && x.state === 'activated') {
        fail = false;
        throw new Error('crash');
      }
      return put(x);
    };
    await expect(m.activate(i.id)).rejects.toThrow('crash');
    expect((await s.intents.get(i.id))!.state).toBe('verified');
    await invariants(s);
    // A rollback attempt after the switch cannot undo it: it reconciles instead.
    expect((await s.mgr().rollback(i.id, 'owner cancelled')).state).toBe('activated');
    expect((await s.registry.get(s.project.id))!.coordinator.active.generation).toBe(2);
  });

  it('intents persist in IndexedDB across manager instances', async () => {
    const db = await openDatabase(`rollover-${Math.random()}`);
    const s = await setup(new IndexedDbRolloverStore(async () => db));
    const i = await s.mgr().begin(s.project.id, 'owner_request', { pending: PENDING, waves: WAVES });
    const again = new RolloverManager({ ...s.deps, intents: new IndexedDbRolloverStore(async () => db) });
    expect(await again.isFrozen(s.project.id)).toBe(true);
    expect((await again.captureConversation(i.id, NEW)).state).toBe('conversation_captured');
  });

  it('checkReady requires exactly one confirmation for this project and nonce', () => {
    expect(checkReady(ready({ projectId: 'prj-p', nonce: 'n-1' }), 'prj-p', 'n-1')).toEqual({ ok: true });
    expect(checkReady(ready({ projectId: 'prj-p', nonce: 'n-1' }).repeat(2), 'prj-p', 'n-1').ok).toBe(false);
    expect(checkReady('', 'prj-p', 'n-1').ok).toBe(false);
  });
});

it('retains three independent 4+4 project configs across reopened IndexedDB connections and rejects a stale edit after activation', async () => {
  const dbName = 'rollover-persistent-project-config';
  let setupDb = await openDatabase(dbName);
  const first = new IndexedDbRegistryStore(async () => setupDb);
  const configs = await Promise.all(['a', 'b', 'c'].map((tag) => first.save(fixtureProject({ tag, perplexity: 4, gemini: 4 }), null)));
  setupDb.close();

  const editorDb = await openDatabase(dbName);
  const workerDb = await openDatabase(dbName);
  try {
    const editor = new IndexedDbRegistryStore(async () => editorDb);
    const registry = new IndexedDbRegistryStore(async () => workerDb);
    const intents = new IndexedDbRolloverStore(async () => workerDb);
    expect(await editor.list()).toEqual(configs);
    for (const p of configs) {
      expect(p.researchers.filter((r) => r.provider === 'gemini')).toHaveLength(4);
      expect(p.researchers.filter((r) => r.provider === 'perplexity')).toHaveLength(4);
    }
    const chosen = configs[0]!;
    const draft = (await editor.get(chosen.id))!;
    const manager = new RolloverManager({ registry, intents, now: () => T0, random: seqRandom('persist') });
    const intent = await manager.begin(chosen.id, 'owner_request', { pending: PENDING, waves: WAVES });
    await manager.captureConversation(intent.id, NEW);
    await manager.prepareHandoff(intent.id, 'Synthetic master prompt');
    await manager.recordSubmit(intent.id, 'sent');
    await manager.verify(intent.id, ready(intent));
    expect((await manager.activate(intent.id)).state).toBe('activated');
    await expect(editor.save({ ...draft, name: 'Stale synthetic edit' }, draft.revision)).rejects.toMatchObject({ code: 'conflict' });
  } finally {
    editorDb.close();
    workerDb.close();
  }

  setupDb = await openDatabase(dbName);
  try {
    const reopened = new IndexedDbRegistryStore(async () => setupDb);
    const chosen = await reopened.get(configs[0]!.id);
    expect(chosen).toMatchObject({ revision: 1, researchers: configs[0]!.researchers, drive: configs[0]!.drive });
    expect(chosen?.coordinator.active).toMatchObject({ generation: 2, conversationUrl: NEW });
    expect(chosen?.coordinator.archived).toEqual([expect.objectContaining({ conversationUrl: configs[0]!.coordinator.active.conversationUrl, state: 'archived' })]);
    for (const other of configs.slice(1)) expect(await reopened.get(other.id)).toEqual(other);
  } finally {
    setupDb.close();
  }
});
