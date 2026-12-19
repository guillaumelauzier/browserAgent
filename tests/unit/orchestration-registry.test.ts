import { describe, expect, it } from 'vitest';
import {
  RegistryError,
  addResearcher,
  createProject,
  legacyRegistryProjectId,
  migrateLegacyLoopProject,
  removeResearcher,
  resolveResearcher,
  snapshotRoster,
  updateResearcher,
  validateProject,
  validateRegistry,
  type RegistryProject,
} from '../../src/research/orchestration/registry';
import { IndexedDbRegistryStore, MemoryRegistryStore, type RegistryStore } from '../../src/research/orchestration/RegistryStore';
import { openDatabase } from '../../src/storage/indexeddb/db';
import type { LoopProject } from '../../src/research/loop/types';
import { FOLDER_ID, SHEET_ID, T0, chatgptUrl, fixtureProject, geminiUrl, perplexityUrl, roster, seqRandom } from '../orchestrationFixtures';

const ids = (p: RegistryProject) => p.researchers.map((r) => r.id);

describe('project registry schema (#28)', () => {
  it.each([
    [1, 1],
    [4, 4],
    [10, 10],
  ])('holds %i Perplexity and %i Gemini researchers with unique stable IDs', (px, gm) => {
    const p = fixtureProject({ perplexity: px, gemini: gm });
    expect(validateProject(p)).toEqual([]);
    expect(p.researchers.filter((r) => r.provider === 'perplexity')).toHaveLength(px);
    expect(p.researchers.filter((r) => r.provider === 'gemini')).toHaveLength(gm);
    expect(new Set(ids(p)).size).toBe(px + gm);
    for (const r of p.researchers) expect(r.id).toMatch(/^(perplexity|gemini)-[a-z0-9]+$/);
    expect(p.coordinator.active).toMatchObject({ generation: 1, state: 'active' });
  });

  it('IDs are not derived from positions: removing and reordering keeps every other ID', () => {
    const p = fixtureProject({ perplexity: 4, gemini: 4 });
    const before = ids(p);
    const removed = removeResearcher(p, before[1]!, T0 + 1);
    expect(ids(removed)).toEqual(before.filter((_, i) => i !== 1));
    expect(removed.retiredAgentIds).toEqual([before[1]]);
    // A new researcher never reuses the retired ID, even with a colliding random source.
    const suffixes = [before[1]!.replace(/^perplexity-/, ''), 'fresh1'];
    const added = addResearcher(removed, { provider: 'perplexity', conversationUrl: perplexityUrl('new') }, T0 + 2, () => suffixes.shift()!);
    expect(new Set(ids(added)).size).toBe(ids(added).length);
    expect(added.researchers.at(-1)!.id).toBe('perplexity-fresh1');
    expect(added.researchers.at(-1)!.id).not.toBe(before[1]);
  });

  it('rejects duplicate IDs, retired IDs and shared conversations inside a project', () => {
    const p = fixtureProject({ perplexity: 2, gemini: 1 });
    const dupId = structuredClone(p);
    dupId.researchers[1]!.id = dupId.researchers[0]!.id;
    expect(validateProject(dupId).join()).toMatch(/Duplicate researcher ID/);

    const retired = removeResearcher(p, p.researchers[0]!.id, T0);
    const reuse = structuredClone(retired);
    reuse.researchers[0]!.id = p.researchers[0]!.id;
    expect(validateProject(reuse).join()).toMatch(/retired/);

    expect(() => updateResearcher(p, p.researchers[1]!.id, { conversationUrl: p.researchers[0]!.conversationUrl }, T0)).toThrow(/same conversation/);
    expect(() => updateResearcher(p, p.researchers[0]!.id, { conversationUrl: p.coordinator.active.conversationUrl }, T0)).toThrow(RegistryError);
  });

  it('rejects provider/URL mismatches, required-but-disabled rows and bad account bindings', () => {
    const p = fixtureProject({ perplexity: 1, gemini: 1 });
    const [px, gm] = p.researchers;
    expect(() => updateResearcher(p, px!.id, { conversationUrl: geminiUrl('x') }, T0)).toThrow(/not an existing Perplexity conversation/);
    expect(() => updateResearcher(p, px!.id, { enabled: false }, T0)).toThrow(/required but disabled/);
    expect(updateResearcher(p, px!.id, { enabled: false, required: false }, T0).researchers[0]!.enabled).toBe(false);
    expect(() => updateResearcher(p, gm!.id, { account: { index: 1 } }, T0)).toThrow(/\/u\/0, not the bound \/u\/1/);
    expect(updateResearcher(p, gm!.id, { conversationUrl: geminiUrl('acct', 1), account: { index: 1 } }, T0).researchers[1]!.account).toEqual({ index: 1 });
  });

  it('keeps exactly one active coordinator generation', () => {
    const p = fixtureProject();
    const two = structuredClone(p);
    two.coordinator.archived.push({ ...two.coordinator.active, generation: 0, state: 'active' });
    expect(validateProject(two).join()).toMatch(/More than one coordinator generation is active/);
    const newer = structuredClone(p);
    newer.coordinator.archived.push({ ...newer.coordinator.active, generation: 5, state: 'archived', conversationUrl: chatgptUrl('old') });
    expect(validateProject(newer).join()).toMatch(/newer than the active/);
    const notChat = structuredClone(p);
    notChat.coordinator.active.conversationUrl = perplexityUrl('c');
    expect(validateProject(notChat).join()).toMatch(/existing ChatGPT conversation/);
  });

  it('a generation\'s master prompt pin carries a SHA-256 digest only with a version ID (#30)', () => {
    const p = fixtureProject();
    const ok = structuredClone(p);
    ok.coordinator.active = { ...ok.coordinator.active, promptVersionId: 'global#1', promptDigest: 'c'.repeat(64) };
    expect(validateProject(ok)).toEqual([]);
    const bad = structuredClone(ok);
    bad.coordinator.active.promptDigest = 'not-a-digest';
    expect(validateProject(bad).join()).toMatch(/master prompt digest that is not valid/);
    const orphan = structuredClone(p);
    orphan.coordinator.active.promptDigest = 'c'.repeat(64);
    expect(validateProject(orphan).join()).toMatch(/master prompt digest that is not valid/);
  });

  it('isolates projects: shared conversations are refused, IDs resolve only in their project', () => {
    const a = fixtureProject({ tag: 'a', perplexity: 2, gemini: 2 });
    const b = fixtureProject({ tag: 'b', perplexity: 2, gemini: 2 });
    expect(validateRegistry([a, b])).toEqual([]);
    const clash = structuredClone(b);
    clash.researchers[0]!.conversationUrl = a.researchers[0]!.conversationUrl;
    expect(validateRegistry([a, clash]).join()).toMatch(/use the same conversation/);
    // An archived coordinator of one project is still that project's conversation.
    const reuseOldCoord = structuredClone(b);
    reuseOldCoord.coordinator.active.conversationUrl = a.coordinator.active.conversationUrl;
    expect(validateRegistry([a, reuseOldCoord])).not.toEqual([]);
    // Archived projects release their conversations.
    expect(validateRegistry([{ ...a, archived: true }, clash])).toEqual([]);

    expect(resolveResearcher([a, b], a.id, a.researchers[0]!.id).id).toBe(a.researchers[0]!.id);
    expect(() => resolveResearcher([a, b], a.id, b.researchers[0]!.id)).toThrow(/belongs to another project/);
    expect(() => resolveResearcher([a, b], a.id, 'perplexity-nope')).toThrow(/No researcher/);
  });

  it('wave snapshots are frozen: later edits do not change an active wave roster', () => {
    let p = fixtureProject({ perplexity: 4, gemini: 4 });
    const snap = snapshotRoster(p, 'wave-1', T0);
    expect(snap.agents).toHaveLength(8);
    expect(Object.isFrozen(snap.agents)).toBe(true);
    p = addResearcher(p, { provider: 'gemini', conversationUrl: geminiUrl('added') }, T0 + 1, seqRandom('add'));
    p = removeResearcher(p, p.researchers[0]!.id, T0 + 2);
    expect(snap.agents).toHaveLength(8);
    expect(snap.agents[0]!.agentId).not.toBe(p.researchers[0]!.id);
    const next = snapshotRoster(p, 'wave-2', T0 + 3);
    expect(next.agents).toHaveLength(8);
    expect(next.revision).toBeGreaterThan(snap.revision);
    // Disabled or link-less researchers are not in a snapshot.
    p = updateResearcher(p, p.researchers[0]!.id, { enabled: false, required: false }, T0 + 4);
    expect(snapshotRoster(p, 'wave-3', T0 + 5).agents).toHaveLength(7);
  });
});

describe('legacy two-agent migration (#28)', () => {
  const legacy = (over: Partial<LoopProject['config']> = {}, status: LoopProject['status'] = 'running'): Pick<LoopProject, 'id' | 'config' | 'status' | 'createdAt' | 'updatedAt'> => ({
    id: 'loop-legacy-1',
    status,
    createdAt: T0 - 1000,
    updatedAt: T0 - 500,
    config: {
      projectName: 'Legacy project',
      description: 'Synthetic legacy fixture',
      coordinatorUrl: chatgptUrl('legacy-coord'),
      agents: { perplexity: { url: perplexityUrl('legacy-px'), role: 'Market', enabled: true }, gemini: { url: geminiUrl('legacy-gm'), role: 'Technical', enabled: true } },
      driveFolderId: FOLDER_ID,
      verification: { mode: 'metadata', minChars: 500, publicationTimeoutMs: 1 },
      researchTimeoutMs: 1,
      coordinatorTimeoutMs: 1,
      ...over,
    },
  });

  it('keeps legacy agent keys as stable IDs, history pointers and every field', () => {
    const p = migrateLegacyLoopProject(legacy(), T0);
    expect(validateProject(p)).toEqual([]);
    expect(p.id).toBe('loop-legacy-1');
    expect(ids(p)).toEqual(['perplexity', 'gemini']);
    expect(p.researchers.map((r) => [r.conversationUrl, r.role, r.required])).toEqual([
      [perplexityUrl('legacy-px'), 'Market', true],
      [geminiUrl('legacy-gm'), 'Technical', true],
    ]);
    expect(p.legacy).toEqual({ loopProjectId: 'loop-legacy-1', migratedAt: T0, agentIds: { perplexity: 'perplexity', gemini: 'gemini' } });
    expect(p.drive.folderId).toBe(FOLDER_ID);
    expect(p.coordinator.active.conversationUrl).toBe(chatgptUrl('legacy-coord'));
    // Idempotent apart from the migration time.
    expect({ ...migrateLegacyLoopProject(legacy(), T0 + 9), updatedAt: 0, legacy: undefined }).toEqual({ ...p, updatedAt: 0, legacy: undefined });
  });

  it('carries the legacy delivery gate\'s master register into the pool mapping (#8); without one the mapping has none', () => {
    const p = migrateLegacyLoopProject(legacy({ deliveryGate: { register: { spreadsheetId: SHEET_ID, range: 'Register!A1:F' } } }), T0);
    expect(p.drive).toEqual({ folderId: FOLDER_ID, registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:F', libraryFolderIds: [] });
    expect(validateProject(p)).toEqual([]);
    expect(migrateLegacyLoopProject(legacy(), T0).drive).toEqual({ folderId: FOLDER_ID, libraryFolderIds: [] });
    expect(legacyRegistryProjectId('loop-legacy-1')).toBe('loop-legacy-1');
    expect(legacyRegistryProjectId('0F3A-UUID')).toBe('legacy-0f3auuid');
  });

  it('keeps a disabled agent (disabled, optional) and archives finished projects', () => {
    const p = migrateLegacyLoopProject(legacy({ agents: { perplexity: { url: perplexityUrl('only'), role: 'r', enabled: true }, gemini: { role: '', enabled: false } } }, 'completed'), T0);
    expect(p.researchers[1]).toMatchObject({ id: 'gemini', enabled: false, required: false });
    expect(p.archived).toBe(true);
  });

  it('an expanded roster grows from a migrated project without touching legacy IDs', () => {
    let p = migrateLegacyLoopProject(legacy(), T0);
    for (const r of roster(3, 3, 'grow')) p = addResearcher(p, r, T0 + 1, seqRandom('g'));
    expect(ids(p).slice(0, 2)).toEqual(['perplexity', 'gemini']);
    expect(p.researchers).toHaveLength(8);
    expect(validateProject(p)).toEqual([]);
  });
});

describe('registry store compare-and-set (#28)', () => {
  const stores: [string, () => Promise<RegistryStore>][] = [
    ['memory', async () => new MemoryRegistryStore()],
    ['indexeddb', async () => {
      const db = await openDatabase(`registry-${Math.random()}`);
      return new IndexedDbRegistryStore(async () => db);
    }],
  ];

  it.each(stores)('%s: saves with revisions, refuses stale writes and cross-project clashes', async (_n, make) => {
    const store = await make();
    const a = await store.save(fixtureProject({ tag: 'a', perplexity: 1, gemini: 1 }), null);
    expect(a.revision).toBe(0);
    await expect(store.save(a, null)).rejects.toMatchObject({ code: 'conflict' });
    const edited = updateResearcher(a, a.researchers[0]!.id, { role: 'New role' }, T0 + 1);
    const saved = await store.save(edited, 0);
    expect(saved.revision).toBe(1);
    // A second editor still holding revision 0 cannot overwrite.
    await expect(store.save(updateResearcher(a, a.researchers[0]!.id, { role: 'Lost' }, T0 + 2), 0)).rejects.toMatchObject({ code: 'conflict' });
    expect((await store.get(a.id))!.researchers[0]!.role).toBe('New role');

    const b = fixtureProject({ tag: 'b', perplexity: 1, gemini: 1 });
    b.researchers[0]!.conversationUrl = a.researchers[0]!.conversationUrl;
    await expect(store.save(b, null)).rejects.toMatchObject({ code: 'invalid' });
    expect(await store.list()).toHaveLength(1);

    await expect(store.delete(a.id, 0)).rejects.toMatchObject({ code: 'conflict' });
    await store.delete(a.id, 1);
    expect(await store.get(a.id)).toBeUndefined();
  });

  it('createProject validates its input', () => {
    expect(() => createProject({ name: ' ', coordinatorUrl: chatgptUrl('x') }, T0)).toThrow(/needs a name/);
    expect(() => createProject({ name: 'n', coordinatorUrl: 'https://chatgpt.com/' }, T0)).toThrow(/ChatGPT conversation/);
  });
});
