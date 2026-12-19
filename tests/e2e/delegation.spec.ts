import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import type { AuditEntry } from '../../src/shared/types/messages';
import type { MemoryRecordView } from '../../src/shared/types/memoryMessages';

interface TreeView {
  agents: { id: string; roleId: string; status: string; parentId?: string }[];
  leases: unknown[];
  uncertain: unknown[];
}

/** M10 rollout gate 4 (#11): delegation behind agent.delegation.enabled, real extension, mock model. */
test.describe('Delegation (real extension, mock OpenAI-compatible model)', () => {
  test.beforeEach(async ({ send }) => {
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    expect(p.ok).toBe(true);
  });

  test('off by default: the coordinator scenario is not offered delegate_task', async ({ send, openFixture }) => {
    const { tabId } = await openFixture('/index.html');
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' } });
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'DELEGATE: read the counter page with a helper', tabId });
    expect(started.ok).toBe(true);
    const id = started.ok ? started.data.id : '';
    await expect.poll(async () => {
      const t = await send<TaskRecord>({ type: 'getTask', id });
      return t.ok && t.data.status;
    }, { timeout: 20_000 }).toBe('awaiting_user');
    const t = await send<TaskRecord>({ type: 'getTask', id });
    expect(t.ok && t.data.delegation).toBeFalsy();
    expect(t.ok && JSON.stringify(t.data.pending)).toContain('delegate_task not offered');
    const view = await send<TreeView | null>({ type: 'delegationView', id });
    expect(view.ok && view.data).toBeNull();
  });

  test('on: a coordinator delegates to one reader helper, which completes; its verified result is promoted', async ({ send, openFixture }) => {
    const { tabId } = await openFixture('/index.html');
    const s = await send<{ agent: { delegation?: { enabled: boolean } } }>({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous', agent: { delegation: { enabled: true } }, memory: { enabled: true } } });
    expect(s.ok && s.data.agent.delegation).toEqual({ enabled: true });

    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'DELEGATE: read the counter page with a helper', tabId });
    expect(started.ok).toBe(true);
    const id = started.ok ? started.data.id : '';
    await expect.poll(async () => {
      const t = await send<TaskRecord>({ type: 'getTask', id });
      return t.ok && t.data.status;
    }, { timeout: 30_000 }).toBe('completed');

    const tasks = await send<TaskRecord[]>({ type: 'listTasks' });
    const all = tasks.ok ? tasks.data : [];
    const root = all.find((t) => t.id === id)!;
    const helper = all.find((t) => t.delegation?.parentTaskId === id)!;
    expect(root.delegation).toMatchObject({ treeId: id, role: 'coordinator' });
    expect(helper).toMatchObject({ status: 'completed', tabId, delegation: { treeId: id, role: 'reader', required: true } });
    const key = Object.keys(root.variables).find((k) => k.startsWith('helper_s1_reader_'));
    expect(key).toBeTruthy();
    expect(String(root.variables[key!])).toContain('Synthetic counter page read');

    const view = await send<TreeView>({ type: 'delegationView', id });
    expect(view.ok && view.data.agents.map((a) => [a.roleId, a.status])).toEqual([
      ['coordinator', 'completed'],
      ['reader', 'completed'],
    ]);
    expect(view.ok && view.data.leases).toEqual([]);
    expect(view.ok && view.data.uncertain).toEqual([]);

    // Memory is on: the promoted result is kept as an unverified hypothesis with the helper's provenance.
    const list = await send<MemoryRecordView[]>({ type: 'memoryList', projectId: 'site:127.0.0.1' });
    const kept = list.ok ? list.data.filter((r) => r.tags.includes('delegated-result')) : [];
    expect(kept.map((r) => [r.status, r.trusted, r.provenance.actor])).toEqual([['hypothesis', false, helper.id]]);

    const audit = await send<AuditEntry[]>({ type: 'getAuditLog', limit: 200 });
    const entries = audit.ok ? audit.data.filter((e) => e.actionType === 'delegation') : [];
    expect(entries.some((e) => (e.action as { event?: string }).event === 'delegate:reader' && e.outcome === 'success')).toBe(true);
    expect(entries.some((e) => e.errorCode === 'DELEGATION_INVARIANT')).toBe(false);
  });
});
