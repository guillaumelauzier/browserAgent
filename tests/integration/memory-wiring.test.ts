import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { TaskMemory } from '../../src/agent/context/taskMemory';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';
import { routeMemory } from '../../src/background/memoryRoutes';
import type { MemoryRecordView } from '../../src/shared/types/memoryMessages';
import type { PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../../src/shared/types/settings';
import { MemoryStore, openMemoryDatabase } from '../../src/storage/memory/MemoryStore';
import { isTrusted } from '../../src/storage/memory/records';
import { el, ok } from '../agent/helpers';

/**
 * M9 (#10) wiring: the opt-in `memory.enabled` setting, project scope by site,
 * hypothesis writes from completed tasks, verified-only context and the
 * side-panel review routes. Synthetic sites and records only.
 */

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

class ScriptedModel implements ModelProvider {
  requests: CompletionRequest[] = [];
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(req);
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Do the task', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: 'Click increment' }] });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Synthetic summary: counter incremented.' } };
    const n = this.requests.filter((r) => (r.tools ?? []).some((t) => t.name === 'click')).length;
    return n === 1 ? reply('click', { ref: 'e1' }) : reply('step_done', { evidence: 'Counter shows 1' });
  }
  /** Everything sent to the model, as text. */
  sent(): string {
    return JSON.stringify(this.requests.map((r) => r.messages));
  }
}

const PAGE_URL = 'https://www.synthetic-shop.example/cart';
const PROJECT = 'site:synthetic-shop.example';

function snapshot(): PageSnapshot {
  return { url: PAGE_URL, title: 'Synthetic cart', documentId: 'd1', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: [el({ ref: 'e1', name: 'Increment' })], truncated: 0, frames: [], headings: [] };
}

let seq = 0;
function setup(enabled: boolean) {
  const name = `memory-wiring-${++seq}`;
  let db: IDBDatabase | undefined;
  let ids = 0;
  let t = 1_000_000;
  const now = () => (t += 1);
  const store = new MemoryStore({ getDb: async () => (db ??= await openMemoryDatabase(name)), now, newId: () => `mem-${++ids}` });
  let settings: Settings = mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous', memory: { enabled } });
  const model = new ScriptedModel();
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: async (a) => ok(a, a.type === 'snapshot' ? 'not_applicable' : 'verified', a.type === 'snapshot' ? snapshot() : undefined),
    getProvider: async () => model,
    getSettings: async () => settings,
    getTab: async () => undefined,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    now,
    memory: new TaskMemory({ store, getSettings: async () => settings, now }),
  });
  return {
    store,
    model,
    orch,
    now,
    setEnabled: (v: boolean) => (settings = mergeSettings(settings, { memory: { enabled: v } })),
    restart() {
      db?.close();
      db = undefined;
    },
    async run(instruction = 'Increment the synthetic counter', memoryProjectId?: string) {
      const task = await orch.start({ instruction, tabId: 1, ...(memoryProjectId !== undefined && { memoryProjectId }) });
      await orch.idle(task.id);
      return (await orch.get(task.id))!;
    },
  };
}

/** A verified procedure, a hypothesis and another site's verified record. */
async function seed(s: ReturnType<typeof setup>) {
  const prov = { source: 'user' as const, actor: 'user', capturedAt: 1 };
  const verified = await s.store.create({ projectId: PROJECT, kind: 'procedure', title: 'Synthetic checkout path', content: 'VERIFIED-SYNTHETIC-0001 use the Cart button', provenance: prov, retention: { kind: 'pinned' } });
  await s.store.verify(PROJECT, verified.id, [{ kind: 'user_confirmation', ref: 'side-panel', summary: 'checked', observedAt: 2 }], 1);
  await s.store.create({ projectId: PROJECT, kind: 'fact', title: 'Unverified guess', content: 'HYPOTHESIS-SYNTHETIC-0002', provenance: prov, retention: { kind: 'pinned' } });
  const other = await s.store.create({ projectId: 'site:other.example', kind: 'fact', title: 'Other site', content: 'OTHER-SITE-SYNTHETIC-0003', provenance: prov, retention: { kind: 'pinned' } });
  await s.store.verify('site:other.example', other.id, [{ kind: 'user_confirmation', ref: 'side-panel', summary: 'checked', observedAt: 2 }], 1);
}

describe('project memory wiring (M9, #10)', () => {
  it('is off by default', () => {
    expect(DEFAULT_SETTINGS.memory.enabled).toBe(false);
  });

  it('with the setting off, sends no memory to the model and writes nothing', async () => {
    const s = setup(false);
    await seed(s);
    const before = await s.store.query({ projectId: PROJECT });
    const task = await s.run();
    expect(task.status).toBe('completed');
    const sent = s.model.sent();
    expect(sent).not.toContain('VERIFIED PROJECT MEMORY');
    expect(sent).not.toContain('VERIFIED-SYNTHETIC-0001');
    expect(sent).not.toContain('HYPOTHESIS-SYNTHETIC-0002');
    expect(task.memoryProjectId).toBeUndefined();
    expect(await s.store.query({ projectId: PROJECT })).toEqual(before);
    expect(await s.store.listProjects()).toEqual([PROJECT, 'site:other.example'].sort());
  });

  it('with the setting on, shows only verified records of the task\'s site and saves the outcome as a hypothesis', async () => {
    const s = setup(true);
    await seed(s);
    const task = await s.run();
    expect(task.status).toBe('completed');
    expect(task.memoryProjectId).toBe(PROJECT);
    const sent = s.model.sent();
    expect(sent).toContain('VERIFIED PROJECT MEMORY');
    expect(sent).toContain('VERIFIED-SYNTHETIC-0001');
    expect(sent).not.toContain('HYPOTHESIS-SYNTHETIC-0002');
    expect(sent).not.toContain('OTHER-SITE-SYNTHETIC-0003');

    const outcomes = await s.store.query({ projectId: PROJECT, tags: ['task-outcome'] });
    expect(outcomes).toHaveLength(1);
    const o = outcomes[0]!;
    expect(o).toMatchObject({ kind: 'observation', status: 'hypothesis', provenance: { source: 'agent', ref: task.id } });
    expect(o.content).toContain('Synthetic summary: counter incremented.');
    expect(o.retention.kind).toBe('ttl');
    expect(isTrusted(o, s.now())).toBe(false);

    // A later task still does not see the unverified outcome.
    s.model.requests = [];
    await s.run('Increment it again');
    expect(s.model.sent()).not.toContain('Synthetic summary: counter incremented.');
  });

  it('a user-verified outcome reaches the next task; one disabled mid-way stops at once', async () => {
    const s = setup(true);
    const first = await s.run();
    const [o] = await s.store.query({ projectId: PROJECT, tags: ['task-outcome'] });
    // Verification needs the user's note and the revision they saw.
    await expect(routeMemory({ type: 'memoryVerify', projectId: PROJECT, id: o!.id, revision: o!.revision, note: '  ' }, { store: s.store, now: s.now })).rejects.toMatchObject({ code: 'INVALID_ACTION' });
    await expect(routeMemory({ type: 'memoryVerify', projectId: PROJECT, id: o!.id, revision: o!.revision + 1, note: 'checked' }, { store: s.store, now: s.now })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const v = (await routeMemory({ type: 'memoryVerify', projectId: PROJECT, id: o!.id, revision: o!.revision, note: 'I saw the counter at 1' }, { store: s.store, now: s.now })) as MemoryRecordView;
    expect(v).toMatchObject({ status: 'verified', trusted: true });
    expect(v.provenance.ref).toBe(first.id);
    expect(v.evidence).toEqual([expect.objectContaining({ kind: 'user_confirmation', summary: 'I saw the counter at 1', revision: o!.revision })]);

    s.model.requests = [];
    await s.run('Increment it again');
    expect(s.model.sent()).toContain('Synthetic summary: counter incremented.');

    s.setEnabled(false);
    s.model.requests = [];
    const count = (await s.store.query({ projectId: PROJECT })).length;
    await s.run('And once more');
    expect(s.model.sent()).not.toContain('VERIFIED PROJECT MEMORY');
    expect(await s.store.query({ projectId: PROJECT })).toHaveLength(count);
  });

  it('lists, exports and permanently deletes records through the side-panel routes', async () => {
    const s = setup(true);
    await seed(s);
    const d = { store: s.store, now: s.now };
    expect(await routeMemory({ type: 'memoryProjects' }, d)).toEqual(['site:other.example', PROJECT]);
    const list = (await routeMemory({ type: 'memoryList', projectId: PROJECT }, d)) as { id: string; trusted: boolean; title: string }[];
    expect(list.map((r) => [r.title, r.trusted])).toEqual(
      expect.arrayContaining([
        ['Synthetic checkout path', true],
        ['Unverified guess', false],
      ]),
    );
    expect(list).toHaveLength(2);

    const one = (await routeMemory({ type: 'memoryExport', projectId: PROJECT }, d)) as { name: string; json: string };
    expect(one.name).toBe('memory-site_synthetic-shop.example.json');
    const parsed = JSON.parse(one.json) as { format: string; schemaVersion: number; records: { projectId: string }[] };
    expect(parsed).toMatchObject({ format: 'browser-agent-memory', schemaVersion: 1 });
    expect(parsed.records.every((r) => r.projectId === PROJECT)).toBe(true);
    const all = JSON.parse(((await routeMemory({ type: 'memoryExport' }, d)) as { json: string }).json) as { records: unknown[] };
    expect(all.records).toHaveLength(3);

    const rejected = await routeMemory({ type: 'memoryReject', projectId: PROJECT, id: list[1]!.id, reason: 'wrong' }, d);
    expect(rejected).toMatchObject({ status: 'rejected', trusted: false });

    expect(await routeMemory({ type: 'memoryDelete', projectId: PROJECT, id: list[0]!.id }, d)).toBe(true);
    expect(await routeMemory({ type: 'memoryDeleteProject', projectId: 'site:other.example' }, d)).toBe(1);
    s.restart();
    expect(await routeMemory({ type: 'memoryProjects' }, d)).toEqual([PROJECT]);
    expect(await routeMemory({ type: 'memoryList', projectId: PROJECT }, d)).toHaveLength(1);
    await expect(routeMemory({ type: 'memoryVerify', projectId: PROJECT, id: list[0]!.id, revision: 1, note: 'x' }, d)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(routeMemory({ type: 'memoryList', projectId: 'bad project/id' }, d)).rejects.toMatchObject({ code: 'INVALID_ACTION' });
  });

  // #135 follow-up: explicit project, user-written and edited records, import.

  it('an explicit per-task project replaces the site of the first page, and is validated', async () => {
    const s = setup(true);
    await seed(s);
    const CHOSEN = 'project:synthetic-report';
    const prov = { source: 'user' as const, actor: 'user', capturedAt: 1 };
    const r = await s.store.create({ projectId: CHOSEN, kind: 'fact', title: 'Chosen project fact', content: 'CHOSEN-SYNTHETIC-0004', provenance: prov, retention: { kind: 'pinned' } });
    await s.store.verify(CHOSEN, r.id, [{ kind: 'user_confirmation', ref: 'side-panel', summary: 'checked', observedAt: 2 }], 1);

    const task = await s.run('Increment the synthetic counter', CHOSEN);
    expect(task.memoryProjectId).toBe(CHOSEN);
    expect(task.memoryProjectPicked).toBe(true);
    const sent = s.model.sent();
    expect(sent).toContain('CHOSEN-SYNTHETIC-0004');
    expect(sent).not.toContain('VERIFIED-SYNTHETIC-0001');
    expect(await s.store.query({ projectId: CHOSEN, tags: ['task-outcome'] })).toHaveLength(1);
    expect(await s.store.query({ projectId: PROJECT, tags: ['task-outcome'] })).toHaveLength(0);

    // Default (no choice, or an empty one) is unchanged: the site of the first page.
    expect((await s.run('Again', '  ')).memoryProjectId).toBe(PROJECT);
    await expect(s.orch.start({ instruction: 'Bad project', tabId: 1, memoryProjectId: 'bad project/id' })).rejects.toMatchObject({ code: 'INVALID_ACTION' });
  });

  it('user-written records start as hypotheses; edits need the shown revision and drop verification', async () => {
    const s = setup(true);
    const d = { store: s.store, now: s.now };
    const created = (await routeMemory({ type: 'memoryCreate', record: { projectId: 'project:synthetic-notes', kind: 'procedure', title: 'Export steps', content: 'Open Synthetic menu, choose Export', tags: ['Howto'] } }, d)) as MemoryRecordView;
    expect(created).toMatchObject({ status: 'hypothesis', trusted: false, revision: 1, tags: ['howto'], provenance: { source: 'user', actor: 'user' }, retention: { kind: 'pinned' } });
    await expect(routeMemory({ type: 'memoryCreate', record: { projectId: 'project:synthetic-notes', kind: 'fact', title: 'Key', content: 'api_key=sk-SyntheticExample000000000000000000' } }, d)).rejects.toMatchObject({ code: 'INVALID_ACTION', details: { memoryCode: 'secret' } });

    const verified = (await routeMemory({ type: 'memoryVerify', projectId: created.projectId, id: created.id, revision: 1, note: 'followed the steps' }, d)) as MemoryRecordView;
    expect(verified.trusted).toBe(true);
    await expect(routeMemory({ type: 'memoryRevise', projectId: created.projectId, id: created.id, revision: 2, patch: { title: 'Stale edit' } }, d)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const edited = (await routeMemory({ type: 'memoryRevise', projectId: created.projectId, id: created.id, revision: 1, patch: { kind: 'fact', content: 'The export lives in the Synthetic menu' } }, d)) as MemoryRecordView;
    expect(edited).toMatchObject({ kind: 'fact', status: 'hypothesis', trusted: false, revision: 2, title: 'Export steps' });
    expect(await routeMemory({ type: 'memoryProjects' }, d)).toEqual(['project:synthetic-notes']);
  });

  it('import is previewed without writing, gated on the approved digest, unverified and duplicate-safe', async () => {
    const source = setup(true);
    await seed(source);
    const exported = ((await routeMemory({ type: 'memoryExport' }, { store: source.store, now: source.now })) as { json: string }).json;

    const s = setup(true);
    const d = { store: s.store, now: s.now };
    // One record already present: it is a duplicate, never overwritten.
    await s.store.create({ projectId: PROJECT, kind: 'fact', title: 'Unverified guess', content: 'HYPOTHESIS-SYNTHETIC-0002', provenance: { source: 'user', actor: 'user', capturedAt: 1 }, retention: { kind: 'pinned' } });
    const before = await s.store.query({ projectId: PROJECT });

    const preview = (await routeMemory({ type: 'memoryImportPreview', json: exported }, d)) as { digest: string; counts: Record<string, number>; items: { action: string; title?: string }[] };
    expect(preview.counts).toEqual({ add: 2, duplicate: 1, invalid: 0, expired: 0 });
    expect(preview.items.find((i) => i.title === 'Unverified guess')?.action).toBe('duplicate');
    expect(await s.store.query({ projectId: PROJECT })).toEqual(before);
    expect(await s.store.listProjects()).toEqual([PROJECT]);

    await expect(routeMemory({ type: 'memoryImportApply', json: exported, digest: '0'.repeat(64) }, d)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(routeMemory({ type: 'memoryImportApply', json: `${exported} `, digest: preview.digest }, d)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(await s.store.listProjects()).toEqual([PROJECT]);

    // Storage fails on the second record: the first is not kept, and the error says nothing was imported.
    const add = IDBObjectStore.prototype.add;
    let calls = 0;
    IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<typeof add>) {
      if (++calls === 2) throw new Error('synthetic: storage full');
      return add.apply(this, args);
    };
    try {
      await expect(routeMemory({ type: 'memoryImportApply', json: exported, digest: preview.digest }, d)).rejects.toMatchObject({ code: 'INTERNAL', message: expect.stringMatching(/nothing was imported.*storage full/) });
    } finally {
      IDBObjectStore.prototype.add = add;
    }
    expect(calls).toBe(2);
    expect(await s.store.listProjects()).toEqual([PROJECT]);
    expect(await s.store.query({ projectId: PROJECT })).toEqual(before);

    // The same approved file can then be imported again.
    const result = await routeMemory({ type: 'memoryImportApply', json: exported, digest: preview.digest }, d);
    expect(result).toEqual({ added: 2, skipped: 1, projects: [PROJECT, 'site:other.example'].sort() });
    for (const projectId of [PROJECT, 'site:other.example']) {
      for (const r of await s.store.query({ projectId })) {
        expect(r.status).toBe('hypothesis');
        expect(isTrusted(r, s.now())).toBe(false);
      }
    }
    const imported = (await s.store.query({ projectId: PROJECT, tags: ['imported'] }))[0]!;
    expect(imported).toMatchObject({ title: 'Synthetic checkout path', evidence: [], provenance: { actor: 'import' } });
    const original = (await source.store.query({ projectId: PROJECT })).find((r) => r.title === imported.title)!;
    expect(imported.importedFrom).toBe(original.id);
    expect(imported.id).not.toBe(original.id);
    expect(await s.store.query({ projectId: PROJECT })).toHaveLength(2);

    // Importing the same file again adds nothing.
    const again = (await routeMemory({ type: 'memoryImportPreview', json: exported }, d)) as { digest: string; counts: Record<string, number> };
    expect(again.counts).toMatchObject({ add: 0, duplicate: 3 });
    expect(await routeMemory({ type: 'memoryImportApply', json: exported, digest: again.digest }, d)).toEqual({ added: 0, skipped: 3, projects: [] });

    // Verified records imported this way never reach the model until the user verifies them here.
    s.model.requests = [];
    await s.run();
    expect(s.model.sent()).not.toContain('VERIFIED-SYNTHETIC-0001');
    await expect(routeMemory({ type: 'memoryImportPreview', json: '{"format":"other"}' }, d)).rejects.toMatchObject({ code: 'INVALID_ACTION' });
  });
});
