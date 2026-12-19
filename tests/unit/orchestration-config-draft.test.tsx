import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { routeOrchestration } from '../../src/background/orchestrationRoutes';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import type { LoopProject } from '../../src/research/loop/types';
import { DRAFT_SCHEMA, assertConfirmed, draftFromProject, emptyDraft, exportDraftJson, importDraftJson, newRow, previewDraft, type ProjectDraft } from '../../src/research/orchestration/configDraft';
import type { RegistryProject } from '../../src/research/orchestration/registry';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { PreviewView } from '../../src/ui/components/loop/ProjectRegistryEditor';
import { FOLDER_ID, T0, chatgptUrl, fixtureProject, geminiUrl, perplexityUrl, seqRandom } from '../orchestrationFixtures';

function newDraft(px: number, gm: number): ProjectDraft {
  const d = { ...emptyDraft(), name: 'Draft project', coordinatorUrl: chatgptUrl('draft-coord'), driveFolder: `https://drive.google.com/drive/folders/${FOLDER_ID}` };
  for (let i = 0; i < px; i++) d.rows.push({ ...newRow('perplexity', d.rows), conversationUrl: perplexityUrl(`draft-px-${i}`) });
  for (let i = 0; i < gm; i++) d.rows.push({ ...newRow('gemini', d.rows), conversationUrl: geminiUrl(`draft-gm-${i}`) });
  return d;
}

describe('configuration drafts (#29)', () => {
  it('previews a new project with any number of researchers and allocates stable IDs', () => {
    for (const [px, gm] of [[1, 0], [4, 4], [10, 10], [0, 12]] as const) {
      const r = previewDraft(newDraft(px, gm), undefined, [], T0, seqRandom('d'));
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(r.preview.project.researchers).toHaveLength(px + gm);
      expect(new Set(r.preview.project.researchers.map((x) => x.id)).size).toBe(px + gm);
      expect(r.preview.project.drive.folderId).toBe(FOLDER_ID);
      expect(r.preview.diff.added).toHaveLength(px + gm);
      expect(r.preview.destructive).toEqual([]);
    }
  });

  it('rejects invalid URLs, duplicates and foreign IDs without producing a project', () => {
    const bad = newDraft(2, 0);
    bad.rows[1]!.conversationUrl = bad.rows[0]!.conversationUrl;
    expect(previewDraft(bad, undefined, [], T0)).toMatchObject({ ok: false, problems: [expect.stringMatching(/same conversation/)] });
    const wrongProvider = newDraft(1, 0);
    wrongProvider.rows[0]!.conversationUrl = geminiUrl('x');
    expect(previewDraft(wrongProvider, undefined, [], T0).ok).toBe(false);
    const folder = { ...newDraft(1, 0), driveFolder: 'not a folder' };
    expect(previewDraft(folder, undefined, [], T0)).toMatchObject({ ok: false, problems: [expect.stringMatching(/Drive folder/)] });
    const other = fixtureProject({ tag: 'o', perplexity: 1, gemini: 1 });
    const clash = newDraft(1, 0);
    clash.rows[0]!.conversationUrl = other.researchers[0]!.conversationUrl!;
    expect(previewDraft(clash, undefined, [other], T0)).toMatchObject({ ok: false, problems: [expect.stringMatching(/same conversation/)] });
  });

  it('edits keep IDs, flag destructive changes and refuse coordinator replacement', () => {
    const p = fixtureProject({ perplexity: 4, gemini: 4 });
    const d = draftFromProject(p);
    d.rows.splice(2, 1); // remove one
    d.rows[0]!.conversationUrl = perplexityUrl('moved');
    d.rows[1]!.required = false;
    d.rows.push({ ...newRow('gemini', d.rows), conversationUrl: geminiUrl('added') });
    const r = previewDraft(d, p, [p], T0 + 1, seqRandom('e'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const ids = r.preview.project.researchers.map((x) => x.id);
    expect(ids.slice(0, 7)).toEqual(p.researchers.filter((_, i) => i !== 2).map((x) => x.id));
    expect(r.preview.project.retiredAgentIds).toEqual([p.researchers[2]!.id]);
    expect(r.preview.diff).toMatchObject({ added: [expect.anything()], removed: [{ id: p.researchers[2]!.id }], changed: [expect.objectContaining({ fields: ['conversationUrl'] }), expect.objectContaining({ fields: ['required'] })] });
    expect(r.preview.destructive).toHaveLength(3);
    expect(() => assertConfirmed(r.preview, false)).toThrow(/Confirm 3 destructive/);
    expect(() => assertConfirmed(r.preview, true)).not.toThrow();

    const coord = { ...draftFromProject(p), coordinatorUrl: chatgptUrl('swap') };
    expect(previewDraft(coord, p, [p], T0)).toMatchObject({ ok: false, problems: [expect.stringMatching(/Replace coordinator/)] });
    const stale = { ...draftFromProject(p), baseRevision: p.revision - 1 };
    expect(previewDraft(stale, p, [p], T0)).toMatchObject({ ok: false, problems: [expect.stringMatching(/changed elsewhere/)] });
    const foreign = draftFromProject(p);
    foreign.rows[0]!.id = 'perplexity-notmine';
    expect(previewDraft(foreign, p, [p], T0).ok).toBe(false);
    const switchProvider = draftFromProject(p);
    switchProvider.rows[0]!.provider = 'gemini';
    expect(previewDraft(switchProvider, p, [p], T0)).toMatchObject({ ok: false, problems: [expect.stringMatching(/cannot change provider/)] });
  });

  it('bulk JSON round-trips, warns on export and leaves the draft untouched on bad input', () => {
    const p = fixtureProject({ perplexity: 2, gemini: 2 });
    const d = draftFromProject(p);
    const out = exportDraftJson(d);
    expect(out.warning).toMatch(/do not share/);
    expect(JSON.parse(out.json)).toMatchObject({ schema: DRAFT_SCHEMA, warning: out.warning });
    const back = importDraftJson(out.json, d);
    expect(back).toEqual({ ok: true, draft: d });

    const before = structuredClone(d);
    for (const text of ['{', JSON.stringify({ schema: 'other' }), JSON.stringify({ schema: DRAFT_SCHEMA, researchers: [{ provider: 'openai' }] }), JSON.stringify({ schema: DRAFT_SCHEMA, researchers: [{ provider: 'gemini', id: 'BAD ID' }] }), JSON.stringify({ schema: DRAFT_SCHEMA, researchers: [{ provider: 'gemini', evil: 1 }] }), JSON.stringify({ schema: DRAFT_SCHEMA, upload_to: 'x', researchers: [] })]) {
      expect(importDraftJson(text, d).ok).toBe(false);
    }
    expect(d).toEqual(before);
  });

  it('renders the roster diff and the destructive confirmation', () => {
    const p = fixtureProject({ perplexity: 2, gemini: 1 });
    const d = draftFromProject(p);
    d.rows.pop();
    const r = previewDraft(d, p, [p], T0);
    if (!r.ok) throw new Error(r.problems.join());
    const html = renderToStaticMarkup(<PreviewView preview={r.preview} confirm={false} onConfirm={() => undefined} />);
    expect(html).toContain('1 removed');
    expect(html).toContain('I confirm');
  });
});

describe('registry routes (#29)', () => {
  const deps = () => ({ registry: new MemoryRegistryStore(), loops: new MemoryLoopRepository(), now: () => T0 });

  it('saves atomically; invalid or unconfirmed saves keep the stored configuration', async () => {
    const d = deps();
    const saved = (await routeOrchestration({ type: 'orchSave', draft: newDraft(4, 4) }, d)) as RegistryProject;
    expect(saved.researchers).toHaveLength(8);
    const draft = draftFromProject(saved);
    draft.rows.pop();
    await expect(routeOrchestration({ type: 'orchSave', draft }, d)).rejects.toThrow(/Confirm 1 destructive/);
    const invalid = draftFromProject(saved);
    invalid.rows[0]!.conversationUrl = 'https://example.org/not-a-conversation';
    await expect(routeOrchestration({ type: 'orchSave', draft: invalid }, d)).rejects.toThrow();
    expect((await d.registry.get(saved.id))).toEqual(saved);
    const ok = (await routeOrchestration({ type: 'orchSave', draft, confirmDestructive: true }, d)) as RegistryProject;
    expect(ok.researchers).toHaveLength(7);
    expect(ok.revision).toBe(1);
    // The old draft (revision 0) can no longer be saved.
    await expect(routeOrchestration({ type: 'orchSave', draft, confirmDestructive: true }, d)).rejects.toThrow(/changed elsewhere/);
    const preview = (await routeOrchestration({ type: 'orchPreview', draft: draftFromProject(ok) }, d)) as { ok: boolean };
    expect(preview.ok).toBe(true);
  });

  it('a saved pool hands its ID to the session-tab hook (#66); a refused save or a failing hook changes nothing', async () => {
    const calls: string[] = [];
    const d = { ...deps(), afterSave: async (id: string) => void calls.push(id) };
    const saved = (await routeOrchestration({ type: 'orchSave', draft: newDraft(4, 4) }, d)) as RegistryProject;
    expect(calls).toEqual([saved.id]);
    const draft = draftFromProject(saved);
    draft.rows.pop();
    await expect(routeOrchestration({ type: 'orchSave', draft }, d)).rejects.toThrow(/Confirm 1 destructive/);
    expect(calls).toEqual([saved.id]);
    const failing = { ...d, afterSave: async () => Promise.reject(new Error('synthetic tab failure')) };
    const ok = (await routeOrchestration({ type: 'orchSave', draft, confirmDestructive: true }, failing)) as RegistryProject;
    expect(ok.revision).toBe(1);
  });

  it('migrates a legacy loop once', async () => {
    const d = deps();
    const lp: LoopProject = {
      id: 'loop-a',
      status: 'paused',
      phase: 'ready',
      sessionChecks: {},
      tabs: {},
      corrections: 0,
      autoContinue: true,
      createdAt: T0,
      updatedAt: T0,
      config: { projectName: 'Legacy', coordinatorUrl: chatgptUrl('legacy-a'), agents: { perplexity: { url: perplexityUrl('legacy-a'), role: 'r', enabled: true }, gemini: { url: geminiUrl('legacy-a'), role: 'r', enabled: true } }, driveFolderId: FOLDER_ID, verification: { mode: 'metadata', minChars: 1, publicationTimeoutMs: 1 }, researchTimeoutMs: 1, coordinatorTimeoutMs: 1 },
    };
    await d.loops.putProject(lp);
    const a = (await routeOrchestration({ type: 'orchMigrateLegacy', loopId: 'loop-a' }, d)) as RegistryProject;
    const b = await routeOrchestration({ type: 'orchMigrateLegacy', loopId: 'loop-a' }, d);
    expect(a.researchers.map((r) => r.id)).toEqual(['perplexity', 'gemini']);
    expect(b).toEqual(a);
    await expect(routeOrchestration({ type: 'orchMigrateLegacy', loopId: 'nope' }, d)).rejects.toThrow(/No such/);
  });
});
