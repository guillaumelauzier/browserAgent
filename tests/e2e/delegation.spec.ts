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

  test('off by default: the coordinator scenario is not offered delegate_task, and the panel shows no tree', async ({ send, openFixture, panel }) => {
    const { tabId } = await openFixture('/index.html');
    await panel.getByRole('tab', { name: 'Settings' }).click();
    await expect(panel.getByRole('checkbox', { name: /Delegate to helper agents/ })).not.toBeChecked();
    await panel.getByRole('tab', { name: 'Agent' }).click();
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
    await expect(panel.getByTestId('task-status')).toHaveText('Needs you');
    await expect(panel.getByTestId('delegation-tree')).toHaveCount(0);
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

  test('panel (gate 5): the Settings toggle turns delegation on; the tree shows grants, budgets and leases; Stop ends a helper subtree', async ({ send, openFixture, panel }) => {
    const { tabId } = await openFixture('/index.html');
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' } });
    await panel.getByRole('tab', { name: 'Settings' }).click();
    const toggle = panel.getByRole('checkbox', { name: /Delegate to helper agents/ });
    await expect(toggle).not.toBeChecked();
    await panel.getByText('Delegate to helper agents (experimental)').click();
    await expect(toggle).toBeChecked();
    const s = await send<{ agent: { delegation?: { enabled: boolean } } }>({ type: 'getSettings' });
    expect(s.ok && s.data.agent.delegation).toEqual({ enabled: true });

    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'DELEGATEHOLD: read the counter page with a helper', tabId });
    expect(started.ok).toBe(true);
    const id = started.ok ? started.data.id : '';
    // The helper waits for the user; the panel follows it, and shows the whole tree.
    await expect.poll(async () => {
      const list = await send<TaskRecord[]>({ type: 'listTasks' });
      return list.ok && list.data.find((t) => t.delegation?.parentTaskId === id)?.status;
    }, { timeout: 30_000 }).toBe('awaiting_user');

    const tree = panel.getByTestId('delegation-tree');
    await expect(tree).toBeVisible();
    const agents = tree.getByTestId('delegation-agent');
    await expect(agents).toHaveCount(2);
    const coordinator = panel.locator('[data-testid="delegation-agent"][data-role="coordinator"]');
    const reader = panel.locator('[data-testid="delegation-agent"][data-role="reader"]');
    await expect(reader).toHaveAttribute('data-status', 'running');
    await expect(coordinator).toContainText('Coordinator');
    await expect(reader).toContainText('Reader helper');
    await expect(reader).toContainText('read; autonomous mode');
    await expect(reader).toContainText('cannot delegate');
    await expect(reader.getByTestId('delegation-budget-actions')).toContainText('used of 20');
    await expect(reader.getByTestId('delegation-budget-modelCalls')).toContainText('used of 40');
    await expect(reader.getByTestId('delegation-budget-activeMs')).toContainText('used of 10 min');
    await expect(reader.getByTestId('delegation-leases')).toHaveText('none held');
    await expect(coordinator.getByRole('button', { name: /^Stop coordinator/ })).toHaveCount(0);

    // Stop the helper's subtree from the tree: the helper task stops, it is cancelled in the tree, the coordinator asks the user.
    await reader.getByRole('button', { name: 'Stop reader helper and its helpers' }).click();
    await expect(reader).toHaveAttribute('data-status', 'cancelled', { timeout: 10_000 });
    await expect(panel.getByTestId('delegation-summary')).toContainText('Reader helper stopped');
    await expect(reader.getByRole('button', { name: 'Stop reader helper and its helpers' })).toHaveCount(0);
    await expect.poll(async () => {
      const t = await send<TaskRecord>({ type: 'getTask', id });
      return t.ok && t.data.status;
    }, { timeout: 10_000 }).toBe('awaiting_user');
    const root = await send<TaskRecord>({ type: 'getTask', id });
    expect(root.ok && root.data.pending?.kind === 'question' && root.data.pending.question).toContain('was stopped');
    const view = await send<TreeView>({ type: 'delegationView', id });
    expect(view.ok && view.data.agents.map((a) => [a.roleId, a.status])).toEqual([
      ['coordinator', 'running'],
      ['reader', 'cancelled'],
    ]);
    expect(view.ok && view.data.uncertain).toEqual([]);

    // Turning it off from Settings: new tasks get no tree.
    await panel.getByRole('tab', { name: 'Settings' }).click();
    await panel.getByText('Delegate to helper agents (experimental)').click();
    await expect(toggle).not.toBeChecked();
    const off = await send<{ agent: { delegation?: { enabled: boolean } } }>({ type: 'getSettings' });
    expect(off.ok && off.data.agent.delegation).toBeUndefined();
  });
});
