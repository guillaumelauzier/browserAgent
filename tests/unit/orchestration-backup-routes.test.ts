/**
 * Registry backup and restore routes (#44 G6). Synthetic fixtures only: every
 * conversation link and Drive ID is a `fixture-…` placeholder. In-memory
 * stores; nothing leaves the test.
 */
import { describe, expect, it } from 'vitest';
import { routeOrchestration, type OrchestrationDeps } from '../../src/background/orchestrationRoutes';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { MAX_BACKUP_BYTES, RESTORE_ERROR_TEXT, registryStateToken, type RegistryBackupFile, type RestorePlan, type RestoreResult } from '../../src/research/orchestration/backupRestore';
import { BACKUP_WARNING } from '../../src/research/orchestration/privacy';
import type { RegistryProject } from '../../src/research/orchestration/registry';
import { IndexedDbRegistryStore, MemoryRegistryStore, type RegistryStore } from '../../src/research/orchestration/RegistryStore';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { T0, chatgptUrl, fixtureProject } from '../orchestrationFixtures';

async function setup(projects: RegistryProject[] = []) {
  const registry = new MemoryRegistryStore();
  for (const p of projects) await registry.save(p, null);
  const d: OrchestrationDeps = { registry, loops: new MemoryLoopRepository(), now: () => T0 };
  const call = <T>(req: Parameters<typeof routeOrchestration>[0]) => routeOrchestration(req, d) as Promise<T>;
  const exportJson = async () => (await call<RegistryBackupFile>({ type: 'orchBackupExport', confirmed: true })).json;
  const preview = (json: string) => call<RestorePlan>({ type: 'orchBackupPreview', json });
  const restore = (json: string, stateToken: string, confirmed = true) => call<RestoreResult>({ type: 'orchBackupRestore', json, confirmed, stateToken });
  return { registry, d, call, exportJson, preview, restore };
}

const A = () => fixtureProject({ id: 'prj-a', perplexity: 2, gemini: 1, tag: 'a' });
const B = () => fixtureProject({ id: 'prj-b', perplexity: 1, gemini: 1, tag: 'b' });
const C = () => fixtureProject({ id: 'prj-c', perplexity: 1, gemini: 0, tag: 'c' });

/** Strips the store's revision so projects from two stores compare by content. */
const content = (ps: RegistryProject[]) => ps.map(({ revision: _r, ...rest }) => rest);

/** Any text from the backup that must never be echoed in an error. */
const FILE_MARKERS = ['fixture-', 'Fixture project', 'prj-', 'fixtureFolder', 'fixtureSheet'];
const echoes = (v: unknown) => FILE_MARKERS.filter((m) => JSON.stringify(v).includes(m));

describe('registry backup export route (#44 G6)', () => {
  it('refuses without explicit confirmation', async () => {
    const { call } = await setup([A()]);
    await expect(call({ type: 'orchBackupExport', confirmed: false })).rejects.toThrow(/explicit confirmation/);
    await expect(call({ type: 'orchBackupExport', confirmed: 'yes' as unknown as boolean })).rejects.toThrow(/explicit confirmation/);
  });

  it('returns the warning, a git-ignored file name and every stored project', async () => {
    const { call } = await setup([A(), B()]);
    const file = await call<RegistryBackupFile>({ type: 'orchBackupExport', confirmed: true });
    expect(file.warning).toBe(BACKUP_WARNING);
    expect(file.fileName).toBe('bia-registry-backup-2026-12-01.json');
    expect(file.projectCount).toBe(2);
    expect(JSON.parse(file.json)).toMatchObject({ format: 'bia-registry-backup', version: 2, warning: BACKUP_WARNING });
  });

  it('never includes credential fields, even when a stored project carries one', async () => {
    const { registry, call } = await setup([A()]);
    // A stray key-shaped field on a stored record (not something the extension writes) must not leave.
    const tainted = { ...(await registry.get('prj-a'))!, apiKey: 'sk-synthetic-0000', researchers: (await registry.get('prj-a'))!.researchers.map((r) => ({ ...r, token: 'synthetic-token-0000' })) };
    registry.projects.set('prj-a', tainted as RegistryProject);
    const file = await call<RegistryBackupFile>({ type: 'orchBackupExport', confirmed: true });
    expect(file.json).not.toMatch(/apiKey|"token"|clientId|client_secret|password|refresh_token|access_token/i);
    expect(file.json).not.toContain('synthetic-token-0000');
    expect(file.json).not.toContain('sk-synthetic-0000');
    // The export is built from the registry only: no settings or provider data are read.
    const keys = new Set<string>();
    JSON.parse(file.json, (k, v: unknown) => (keys.add(k), v));
    expect([...keys].filter((k) => /key|token|secret|password|credential|auth/i.test(k))).toEqual([]);
  });
});

describe('registry restore routes (#44 G6)', () => {
  it('round-trips: export, then restore into a fresh registry', async () => {
    const src = await setup([A(), B()]);
    const json = await src.exportJson();
    const dst = await setup();
    const plan = await dst.preview(json);
    expect(plan).toMatchObject({ ok: true, counts: { inBackup: 2, added: 2, replaced: 0, kept: 0, researchers: 5, archivedCoordinators: 0 }, replacedNames: [] });
    if (!plan.ok) throw new Error('plan');
    // Preview writes nothing.
    expect(await dst.registry.list()).toEqual([]);
    const r = await dst.restore(json, plan.stateToken);
    expect(r).toEqual({ ok: true, counts: plan.counts });
    expect(content(await dst.registry.list())).toEqual(content(await src.registry.list()));
  });

  it('replaces projects with the same ID and keeps the others (the documented conflict policy)', async () => {
    const src = await setup([A()]);
    const json = await src.exportJson();
    const renamed = { ...A(), name: 'Fixture project a, edited on this device' };
    const dst = await setup([renamed, C()]);
    const plan = await dst.preview(json);
    expect(plan).toMatchObject({ ok: true, counts: { inBackup: 1, added: 0, replaced: 1, kept: 1 }, replacedNames: ['Fixture project a, edited on this device'] });
    if (!plan.ok) throw new Error('plan');
    expect((await dst.restore(json, plan.stateToken)).ok).toBe(true);
    const after = await dst.registry.list();
    expect(after.map((p) => [p.id, p.name, p.revision])).toEqual([
      ['prj-a', 'Fixture project a', 1],
      ['prj-c', 'Fixture project c', 0],
    ]);
  });

  it('cancel (no confirmation) writes nothing', async () => {
    const json = await (await setup([A()])).exportJson();
    const dst = await setup([C()]);
    const before = await dst.registry.list();
    const plan = await dst.preview(json);
    if (!plan.ok) throw new Error('plan');
    expect(await dst.restore(json, plan.stateToken, false)).toEqual({ ok: false, code: 'not_confirmed', problemCount: 1 });
    expect(await dst.restore(json, plan.stateToken, 'yes' as unknown as boolean)).toMatchObject({ ok: false, code: 'not_confirmed' });
    expect(await dst.registry.list()).toEqual(before);
  });

  it('refuses when the registry changed after the preview', async () => {
    const json = await (await setup([A()])).exportJson();
    const dst = await setup([C()]);
    const plan = await dst.preview(json);
    if (!plan.ok) throw new Error('plan');
    const c = (await dst.registry.get('prj-c'))!;
    await dst.registry.save({ ...c, name: 'Fixture project c, renamed' }, c.revision);
    expect(await dst.restore(json, plan.stateToken)).toEqual({ ok: false, code: 'changed', problemCount: 1 });
    expect((await dst.registry.list()).map((p) => p.id)).toEqual(['prj-c']);
  });

  it('rejects oversized, empty, non-JSON, foreign and wrong-version files with fixed codes and no echo', async () => {
    const dst = await setup([C()]);
    const valid = JSON.parse(await (await setup([A()])).exportJson()) as Record<string, unknown>;
    const cases: [string, string][] = [
      ['x'.repeat(MAX_BACKUP_BYTES + 1), 'too_large'],
      // Multi-byte characters: within the character limit, over the byte limit.
      [`{"pad":"${'é'.repeat(MAX_BACKUP_BYTES / 2 + 10)}"}`, 'too_large'],
      ['', 'empty'],
      ['   \n', 'empty'],
      ['[1,2,3]', 'not_json'],
      ['{not json, fixture-a-coord-1', 'not_json'],
      ['Fixture project a', 'not_json'],
      [JSON.stringify({ format: 'other', projects: valid.projects }), 'not_backup'],
      [JSON.stringify({ ...valid, projects: 'none' }), 'not_backup'],
      [JSON.stringify({ ...valid, version: 3 }), 'unsupported_version'],
      [JSON.stringify({ ...valid, version: '1' }), 'unsupported_version'],
    ];
    for (const [json, code] of cases) {
      const r = await dst.preview(json);
      expect(r, code).toMatchObject({ ok: false, code });
      expect(echoes(r), code).toEqual([]);
      // The restore step re-checks: the same file is refused there too, and nothing is written.
      expect(await dst.restore(json, registryStateToken(await dst.registry.list()))).toMatchObject({ ok: false, code });
    }
    expect((await dst.call<RegistryProject[]>({ type: 'orchList' })).map((p) => p.id)).toEqual(['prj-c']);
    // A non-string payload is refused without throwing.
    expect(await dst.preview(42 as unknown as string)).toMatchObject({ ok: false, code: 'not_json' });
    expect(Object.keys(RESTORE_ERROR_TEXT).sort()).toEqual(['changed', 'conflicts', 'empty', 'invalid_projects', 'invalid_sections', 'not_backup', 'not_confirmed', 'not_json', 'secret_fields', 'too_large', 'unsupported_version']);
  });

  it('rejects invalid projects, conflicts and credential fields as a whole', async () => {
    const valid = JSON.parse(await (await setup([A(), B()])).exportJson()) as { projects: RegistryProject[] } & Record<string, unknown>;
    const dst = await setup([C()]);

    const broken = { ...valid, projects: [valid.projects[0], { ...valid.projects[1], coordinator: null }] };
    const r1 = await dst.preview(JSON.stringify(broken));
    expect(r1).toMatchObject({ ok: false, code: 'invalid_projects' });
    expect(echoes(r1)).toEqual([]);

    // The backup's project B uses the coordinator conversation of project C kept on this device.
    const c = (await dst.registry.get('prj-c'))!;
    const b = valid.projects[1]!;
    const clash = { ...valid, projects: [valid.projects[0], { ...b, coordinator: { ...b.coordinator, active: { ...b.coordinator.active, conversationUrl: c.coordinator.active.conversationUrl } } }] };
    const r2 = await dst.preview(JSON.stringify(clash));
    expect(r2).toMatchObject({ ok: false, code: 'conflicts' });
    expect(echoes(r2)).toEqual([]);

    const secret = { ...valid, projects: [{ ...valid.projects[0], apiKey: 'sk-synthetic-0000' }, valid.projects[1]] };
    const r3 = await dst.preview(JSON.stringify(secret));
    expect(r3).toEqual({ ok: false, code: 'secret_fields', problemCount: 1 });

    for (const bad of [broken, clash, secret]) {
      expect((await dst.restore(JSON.stringify(bad), registryStateToken(await dst.registry.list()))).ok).toBe(false);
    }
    expect((await dst.registry.list()).map((p) => p.id)).toEqual(['prj-c']);
  });

  it('writes all projects or none (store-level failure leaves the registry unchanged)', async () => {
    const json = await (await setup([A(), B()])).exportJson();
    const dst = await setup([C()]);
    const plan = await dst.preview(json);
    if (!plan.ok) throw new Error('plan');
    // Simulate a concurrent writer: project prj-b appears between the plan and the write.
    const inner = dst.registry;
    const racing: RegistryStore = {
      get: (id) => inner.get(id),
      list: () => inner.list(),
      save: (p, r) => inner.save(p, r),
      delete: (id, r) => inner.delete(id, r),
      saveMany: async (writes) => {
        await inner.save({ ...B(), name: 'Fixture project b, raced' }, null);
        return inner.saveMany(writes);
      },
    };
    dst.d.registry = racing;
    const r = await dst.restore(json, plan.stateToken);
    expect(r).toMatchObject({ ok: false, code: 'changed' });
    expect(echoes(r)).toEqual([]);
    expect((await inner.list()).map((p) => [p.id, p.name])).toEqual([
      ['prj-c', 'Fixture project c'],
      ['prj-b', 'Fixture project b, raced'],
    ]);
  });

  it('a conversation swap between two projects restores in one step', async () => {
    // On the device, A and B; the backup has the coordinator links of A and B swapped. Writing one at a
    // time would pass through an invalid registry; the single saveMany step does not.
    const a = A();
    const b = B();
    const dst = await setup([a, b]);
    const src = await setup([
      { ...a, coordinator: { ...a.coordinator, active: { ...a.coordinator.active, conversationUrl: chatgptUrl('b-coord-1') } } },
      { ...b, coordinator: { ...b.coordinator, active: { ...b.coordinator.active, conversationUrl: chatgptUrl('a-coord-1') } } },
    ]);
    const json = await src.exportJson();
    const plan = await dst.preview(json);
    if (!plan.ok) throw new Error(plan.code);
    expect(plan.counts).toMatchObject({ replaced: 2, added: 0 });
    expect((await dst.restore(json, plan.stateToken)).ok).toBe(true);
    expect((await dst.registry.get('prj-a'))!.coordinator.active.conversationUrl).toBe(chatgptUrl('b-coord-1'));
  });

  it('refuses a restore when the store cannot write atomically', async () => {
    const json = await (await setup([A()])).exportJson();
    const dst = await setup();
    const plan = await dst.preview(json);
    if (!plan.ok) throw new Error('plan');
    const inner = dst.registry;
    dst.d.registry = { get: (id) => inner.get(id), list: () => inner.list(), save: (p, r) => inner.save(p, r), delete: (id, r) => inner.delete(id, r) };
    await expect(dst.restore(json, plan.stateToken)).rejects.toThrow(/not available/);
    expect(await inner.list()).toEqual([]);
  });
});

describe('registry store saveMany (#44 G6)', () => {
  const stores: [string, () => Promise<RegistryStore>][] = [
    ['memory', async () => new MemoryRegistryStore()],
    [
      'indexeddb',
      async () => {
        const db = await openDatabase(`registry-backup-${Math.random()}`);
        return new IndexedDbRegistryStore(async () => db);
      },
    ],
  ];

  it.each(stores)('%s: writes every project in one step, or none', async (_n, make) => {
    const store = await make();
    const a = await store.save(A(), null);
    // New and replaced projects together.
    const written = await store.saveMany!([
      { project: { ...a, name: 'Fixture project a, restored' }, expectedRevision: a.revision },
      { project: B(), expectedRevision: null },
    ]);
    expect(written.map((p) => [p.id, p.revision])).toEqual([
      ['prj-a', 1],
      ['prj-b', 0],
    ]);
    // A stale revision in any write: nothing is written.
    await expect(store.saveMany!([{ project: C(), expectedRevision: null }, { project: A(), expectedRevision: 0 }])).rejects.toMatchObject({ code: 'conflict' });
    // A conversation clash in the combined result: nothing is written.
    const b = (await store.get('prj-b'))!;
    const clash = { ...C(), coordinator: { ...C().coordinator, active: { ...C().coordinator.active, conversationUrl: b.coordinator.active.conversationUrl } } };
    await expect(store.saveMany!([{ project: clash, expectedRevision: null }])).rejects.toMatchObject({ code: 'invalid' });
    // The same project twice: refused.
    await expect(store.saveMany!([{ project: C(), expectedRevision: null }, { project: C(), expectedRevision: null }])).rejects.toMatchObject({ code: 'invalid' });
    expect((await store.list()).map((p) => [p.id, p.name])).toEqual([
      ['prj-a', 'Fixture project a, restored'],
      ['prj-b', 'Fixture project b'],
    ]);
  });
});
