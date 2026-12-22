import { describe, expect, it, vi } from 'vitest';
import { TaskMemory, projectForUrl } from '../../src/agent/context/taskMemory';
import { renderContext } from '../../src/agent/context/ContextManager';
import type { AgentContext, TaskRecord } from '../../src/agent/types';
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../../src/shared/types/settings';
import { sanitize } from '../../src/storage/settings/SettingsStore';
import type { MemoryRecord, NewMemoryRecord } from '../../src/storage/memory/types';

const task = (over: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 'task_synthetic_1',
  instruction: 'Add a synthetic item to the cart',
  status: 'completed',
  mode: 'supervised',
  variables: {},
  completed: ['s1'],
  log: [],
  stats: { actions: 2, verified: 2, unverified: 0, failed: 0, modelCalls: 4 },
  createdAt: 1,
  updatedAt: 1,
  summary: 'Item added.',
  currentUrl: 'https://shop.example/cart',
  ...over,
});

function fakeStore() {
  const created: NewMemoryRecord[] = [];
  return {
    created,
    query: vi.fn(async () => [] as MemoryRecord[]),
    create: vi.fn(async (r: NewMemoryRecord) => {
      created.push(r);
      return r as unknown as MemoryRecord;
    }),
  };
}

const withMemory = (enabled: boolean): Settings => mergeSettings(DEFAULT_SETTINGS, { memory: { enabled } });

describe('projectForUrl (M9 project scope)', () => {
  it('scopes web pages by host, sharing www and bare host', () => {
    expect(projectForUrl('https://www.Shop.Example/a?b=1')).toBe('site:shop.example');
    expect(projectForUrl('http://shop.example:8080/')).toBe('site:shop.example');
    expect(projectForUrl('https://docs.shop.example/')).toBe('site:docs.shop.example');
  });
  it('has no project for non-web or unparsable pages', () => {
    for (const u of [undefined, '', 'chrome://extensions', 'file:///tmp/x.html', 'about:blank', 'not a url']) expect(projectForUrl(u)).toBeUndefined();
  });
});

describe('TaskMemory', () => {
  it('reads and writes nothing while disabled', async () => {
    const store = fakeStore();
    const m = new TaskMemory({ store, getSettings: async () => withMemory(false) });
    const t = task();
    expect(await m.contextFor(t, 'https://shop.example/')).toBe('');
    await m.recordOutcome(t);
    expect(store.query).not.toHaveBeenCalled();
    expect(store.create).not.toHaveBeenCalled();
    expect(t.memoryProjectId).toBeUndefined();
  });

  it('fixes the project on first use and asks only for trusted records of it', async () => {
    const store = fakeStore();
    const m = new TaskMemory({ store, getSettings: async () => withMemory(true) });
    const t = task();
    await m.contextFor(t, 'https://shop.example/cart');
    await m.contextFor(t, 'https://elsewhere.example/');
    expect(t.memoryProjectId).toBe('site:shop.example');
    expect(store.query).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'site:shop.example', trustedOnly: true }));
    expect(store.query).not.toHaveBeenCalledWith(expect.objectContaining({ projectId: 'site:elsewhere.example' }));
  });

  it('gives no memory while the task is on another site, and again once it is back (#44 ISO-3)', async () => {
    const store = fakeStore();
    store.query.mockResolvedValue([
      { id: 'm1', projectId: 'site:shop.example', kind: 'fact', title: 'Synthetic fact', content: 'SHOP-ONLY-SYNTHETIC', status: 'verified', revision: 1, tags: [], evidence: [{ kind: 'user_confirmation', ref: 'side-panel', summary: 'checked', observedAt: 1, revision: 1 }], provenance: { source: 'user', actor: 'user', capturedAt: 1 }, retention: { kind: 'pinned' }, verifiedAt: 1, createdAt: 1, updatedAt: 1 } as unknown as MemoryRecord,
    ]);
    const m = new TaskMemory({ store, getSettings: async () => withMemory(true) });
    const t = task();
    expect(await m.contextFor(t, 'https://shop.example/cart')).toContain('SHOP-ONLY-SYNTHETIC');
    store.query.mockClear();
    for (const u of ['https://elsewhere.example/', 'https://docs.shop.example/', 'chrome://settings', undefined]) expect(await m.contextFor(t, u)).toBe('');
    expect(store.query).not.toHaveBeenCalled();
    expect(await m.contextFor(t, 'https://www.shop.example/again')).toContain('SHOP-ONLY-SYNTHETIC');
    // The outcome is still filed under the site the task started on.
    expect(t.memoryProjectId).toBe('site:shop.example');
  });

  it('a project the owner picked follows the task across sites (#44 ISO-3)', async () => {
    const store = fakeStore();
    const m = new TaskMemory({ store, getSettings: async () => withMemory(true) });
    for (const t of [
      task({ memoryProjectId: 'site:shop.example', memoryProjectPicked: true }),
      // Tasks stored before the flag existed: only an owner could name a non-site project.
      task({ memoryProjectId: 'project:synthetic-report' }),
    ]) {
      store.query.mockClear();
      await m.contextFor(t, 'https://elsewhere.example/');
      expect(store.query).toHaveBeenCalledWith(expect.objectContaining({ projectId: t.memoryProjectId }));
    }
  });

  it('saves a completed task as a hypothesis with provenance and a retention limit', async () => {
    const store = fakeStore();
    const m = new TaskMemory({ store, getSettings: async () => withMemory(true), now: () => 1_000 });
    await m.recordOutcome(task());
    expect(store.created).toHaveLength(1);
    const r = store.created[0]!;
    expect(r).toMatchObject({ projectId: 'site:shop.example', kind: 'observation', tags: ['task-outcome'], provenance: { source: 'agent', ref: 'task_synthetic_1', capturedAt: 1_000 } });
    expect(r.retention).toEqual({ kind: 'ttl', expiresAt: 1_000 + 30 * 24 * 60 * 60_000 });
    expect('status' in r).toBe(false);
  });

  it('skips unfinished tasks, table-job rows and pages without a project, and survives a refused write', async () => {
    const store = fakeStore();
    const m = new TaskMemory({ store, getSettings: async () => withMemory(true) });
    await m.recordOutcome(task({ status: 'failed' }));
    await m.recordOutcome(task({ jobId: 'job_1' }));
    await m.recordOutcome(task({ currentUrl: 'chrome://settings' }));
    expect(store.create).not.toHaveBeenCalled();
    store.create.mockRejectedValueOnce(new Error('refused'));
    await expect(m.recordOutcome(task())).resolves.toBeUndefined();
  });
});

describe('memory setting', () => {
  it('defaults off and only an explicit true turns it on', () => {
    expect(DEFAULT_SETTINGS.memory).toEqual({ enabled: false });
    expect(sanitize(mergeSettings(DEFAULT_SETTINGS, {})).memory.enabled).toBe(false);
    expect(sanitize(mergeSettings(DEFAULT_SETTINGS, { memory: { enabled: 'yes' as unknown as boolean } })).memory.enabled).toBe(false);
    expect(sanitize(mergeSettings(DEFAULT_SETTINGS, { memory: { enabled: true } })).memory.enabled).toBe(true);
  });
  it('fills the default for settings stored before memory existed', () => {
    const { memory: _m, ...old } = DEFAULT_SETTINGS;
    expect(mergeSettings(old as Settings, { executionMode: 'assisted' }).memory).toEqual({ enabled: false });
  });
});

describe('renderContext memory section', () => {
  const ctx: AgentContext = { goal: 'g', constraints: [], planOutline: 'p', currentStep: 's', stepKind: 'act', variables: {}, history: [], notes: [] };
  it('adds the section only when given', () => {
    expect(renderContext(ctx)).not.toContain('VERIFIED PROJECT MEMORY');
    expect(renderContext({ ...ctx, memory: 'VERIFIED PROJECT MEMORY (x):\nbody' })).toContain('VERIFIED PROJECT MEMORY (x):\nbody');
  });
});
