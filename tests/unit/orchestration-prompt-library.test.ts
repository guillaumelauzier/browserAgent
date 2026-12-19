import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MASTER_TEMPLATE,
  IndexedDbPromptStore,
  MemoryPromptStore,
  PromptLibrary,
  projectScope,
  renderMasterPrompt,
  sha256Hex,
  validateTemplate,
  type PromptStore,
} from '../../src/research/orchestration/promptLibrary';
import { snapshotRoster } from '../../src/research/orchestration/registry';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { SHEET_ID, T0, chatgptUrl, fixtureProject } from '../orchestrationFixtures';

const stores: [string, () => Promise<PromptStore>][] = [
  ['memory', async () => new MemoryPromptStore()],
  ['indexeddb', async () => {
    const db = await openDatabase(`prompts-${Math.random()}`);
    return new IndexedDbPromptStore(async () => db);
  }],
];

describe('master prompt templates (#30)', () => {
  it('accepts the default template and rejects unknown, missing or unbalanced placeholders', () => {
    expect(validateTemplate(DEFAULT_MASTER_TEMPLATE)).toEqual([]);
    expect(validateTemplate('')).toEqual(['The master prompt is empty.']);
    expect(validateTemplate('{{roster}} {{protocol.example}} {{secrets}}').join()).toMatch(/Unknown placeholder \{\{secrets\}\}/);
    expect(validateTemplate('{{roster}} only').join()).toMatch(/must include \{\{protocol.example\}\}/);
    expect(validateTemplate('{{roster}} {{protocol.example}} {{ project.name }').join()).toMatch(/Unbalanced/);
    expect(validateTemplate('x'.repeat(50_001) + '{{roster}}{{protocol.example}}').join()).toMatch(/longer than/);
  });

  it('refuses private conversation and Drive links inside a template', () => {
    for (const url of [chatgptUrl('tpl'), 'https://drive.google.com/drive/folders/fixtureFolder0001', 'https://docs.google.com/document/d/fixtureDoc000001/edit']) {
      expect(validateTemplate(`{{roster}} {{protocol.example}} see ${url}`).join()).toMatch(/must not contain conversation or Google Drive links/);
    }
    // Public governance links are fine.
    expect(validateTemplate('{{roster}} {{protocol.example}} https://example.org/governance')).toEqual([]);
  });
});

describe.each(stores)('prompt library on %s store (#30)', (_name, make) => {
  it('creates immutable digested versions; edits never change history', async () => {
    const lib = new PromptLibrary(await make());
    const v1 = await lib.createVersion('global', DEFAULT_MASTER_TEMPLATE, T0, 'first');
    expect(v1).toMatchObject({ id: 'global#1', version: 1, digest: await sha256Hex(DEFAULT_MASTER_TEMPLATE), note: 'first' });
    const v2 = await lib.createVersion('global', DEFAULT_MASTER_TEMPLATE + '\nBe concise.', T0 + 1);
    expect(v2).toMatchObject({ id: 'global#2', parentId: 'global#1' });
    expect((await lib.history('global')).map((v) => v.template)).toEqual([DEFAULT_MASTER_TEMPLATE, DEFAULT_MASTER_TEMPLATE + '\nBe concise.']);
    await expect(lib.createVersion('global', '{{bad}}', T0)).rejects.toThrow(/Unknown placeholder/);
    expect(await lib.history('global')).toHaveLength(2);
  });

  it('activation, rollback and project overrides resolve the right version', async () => {
    const lib = new PromptLibrary(await make());
    const g1 = await lib.createVersion('global', DEFAULT_MASTER_TEMPLATE, T0);
    const g2 = await lib.createVersion('global', DEFAULT_MASTER_TEMPLATE + '\nv2', T0 + 1);
    expect(await lib.resolve('prj-a')).toBeUndefined();
    await lib.activate('global', g1.id, T0 + 2);
    await lib.activate('global', g2.id, T0 + 3);
    expect((await lib.resolve('prj-a'))!.id).toBe(g2.id);
    const rolled = await lib.rollback('global', T0 + 4);
    expect(rolled.activeVersionId).toBe(g1.id);
    expect(rolled.history.map((h) => h.reason)).toEqual(['activate', 'activate', 'rollback']);
    expect(await lib.history('global')).toHaveLength(2);

    const scope = projectScope('prj-a');
    const o1 = await lib.createVersion(scope, DEFAULT_MASTER_TEMPLATE + '\noverride', T0 + 5);
    await lib.activate(scope, o1.id, T0 + 6);
    expect((await lib.resolve('prj-a'))!.id).toBe(o1.id);
    expect((await lib.resolve('prj-b'))!.id).toBe(g1.id);
    await expect(lib.activate('global', o1.id, T0)).rejects.toThrow(/does not belong/);
  });

  it('pins resolve the exact historical version even after later edits', async () => {
    const lib = new PromptLibrary(await make());
    const v1 = await lib.createVersion('global', DEFAULT_MASTER_TEMPLATE, T0);
    await lib.activate('global', v1.id, T0);
    const pinnedId = (await lib.resolve('prj-a'))!.id;
    const v2 = await lib.createVersion('global', DEFAULT_MASTER_TEMPLATE + '\nnewer', T0 + 1);
    await lib.activate('global', v2.id, T0 + 1);
    expect((await lib.pinned(pinnedId)).template).toBe(DEFAULT_MASTER_TEMPLATE);
    await expect(lib.pinned('global#99')).rejects.toThrow(/missing/);
  });
});

describe('immutability and integrity (#30)', () => {
  it('the store refuses to overwrite a version and activation detects tampering', async () => {
    const store = new MemoryPromptStore();
    const lib = new PromptLibrary(store);
    const v1 = await lib.createVersion('global', DEFAULT_MASTER_TEMPLATE, T0);
    await expect(store.addVersion({ ...v1, template: 'changed' })).rejects.toThrow(/immutable/);
    // Tamper directly with the stored record: activation and pins refuse it.
    store.records.set(v1.id, { ...v1, template: DEFAULT_MASTER_TEMPLATE + ' tampered' });
    await expect(lib.activate('global', v1.id, T0)).rejects.toThrow(/altered/);
    await expect(lib.pinned(v1.id)).rejects.toThrow(/digest/);
  });

  it('IndexedDB store refuses to overwrite a version', async () => {
    const db = await openDatabase(`prompts-${Math.random()}`);
    const store = new IndexedDbPromptStore(async () => db);
    const v1 = await new PromptLibrary(store).createVersion('global', DEFAULT_MASTER_TEMPLATE, T0);
    await expect(store.addVersion({ ...v1, template: 'changed' })).rejects.toThrow(/immutable/);
    expect((await store.getVersion(v1.id))!.template).toBe(DEFAULT_MASTER_TEMPLATE);
  });
});

describe('rendering (#30)', () => {
  it('renders project, roster, wave, pending work and register without researcher links', async () => {
    const project = fixtureProject({ perplexity: 2, gemini: 2 });
    const lib = new PromptLibrary(new MemoryPromptStore());
    const v = await lib.createVersion('global', DEFAULT_MASTER_TEMPLATE, T0);
    const out = renderMasterPrompt(v, {
      project,
      roster: snapshotRoster(project, 'W-002', T0),
      wave: { id: 'W-002', number: 2 },
      pending: [{ assignmentId: 'W-001-A3', agentId: project.researchers[2]!.id, waveId: 'W-001' }],
      governanceLinks: ['https://example.org/governance'],
    });
    expect(out.versionId).toBe(v.id);
    expect(out.digest).toBe(v.digest);
    expect(out.text).toContain(project.name);
    for (const r of project.researchers) {
      expect(out.text).toContain(r.id);
      expect(out.text).not.toContain(r.conversationUrl!);
    }
    expect(out.text).toContain('W-002 (wave 2)');
    expect(out.text).toContain(`W-001-A3 → ${project.researchers[2]!.id}`);
    expect(out.text).toContain(`Spreadsheet ID ${SHEET_ID}, range Register!A1:H`);
    expect(out.text).toContain('"protocol": "bia.assignments/v2"');
    expect(out.text).not.toMatch(/\{\{/);
  });
});
