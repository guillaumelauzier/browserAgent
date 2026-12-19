import type { BrowserContext, Page } from '@playwright/test';
import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import type { AuditEntry } from '../../src/shared/types/messages';
import type { MemoryRecordView } from '../../src/shared/types/memoryMessages';

interface TreeView {
  agents: { id: string; roleId: string; status: string; parentId?: string }[];
  leases: { resource: string; holder: string; fence: number }[];
  uncertain: unknown[];
  quarantined?: string[];
}

/** Stops the extension's background service worker, as the browser does when it is idle or updated (it starts again on the next message). */
async function stopServiceWorker(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();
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

/**
 * M10 rollout gate 6 (#11): a real background restart in the middle of a
 * delegated page write. The fixture's button keeps the page busy for four
 * seconds, so the click's result cannot reach the background before the
 * service worker is stopped (Chrome DevTools Protocol, ServiceWorker.stopAllWorkers).
 * On restart the worker reconciles the delegation log and recovers tasks: the
 * coordinator and its writer helper are paused, the helper keeps its tab
 * lease, and the interrupted click is not repeated until the user decides in
 * the panel.
 */
test.describe('Delegation: background restart mid-write (real extension, mock model)', () => {
  test.beforeEach(async ({ send }) => {
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    expect(p.ok).toBe(true);
    const s = await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous', agent: { delegation: { enabled: true } } } });
    expect(s.ok).toBe(true);
  });

  /** Starts a coordinator, approves its writer's plan, stops the worker mid-click and waits for recovery. */
  async function interruptedWrite(send: <T>(m: Record<string, unknown>) => Promise<{ ok: true; data: T } | { ok: false; error: { message: string } }>, context: BrowserContext, panel: Page, page: Page, tabId: number) {
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'DELEGATEWRITE: save the slow page with a writer helper', tabId });
    expect(started.ok).toBe(true);
    const id = started.ok ? started.data.id : '';
    const helperOf = async () => {
      const list = await send<TaskRecord[]>({ type: 'listTasks' });
      return list.ok ? list.data.find((t) => t.delegation?.parentTaskId === id) : undefined;
    };
    // A writer helper is at most supervised: its plan waits for the user's approval.
    await expect.poll(async () => (await helperOf())?.status, { timeout: 30_000 }).toBe('awaiting_plan_approval');
    const helperId = (await helperOf())!.id;
    expect(await send({ type: 'approvePlan', id: helperId, approved: true })).toMatchObject({ ok: true });
    // The click is in flight (saved as such before it was sent to the page); the page is busy with it.
    await expect.poll(async () => (await helperOf())?.inFlight?.action.type, { timeout: 30_000 }).toBe('click');
    await stopServiceWorker(context, panel);
    // The page finishes the click once (the background is gone, so its result is lost).
    await expect(page.locator('#saved')).toHaveText('1', { timeout: 15_000 });
    // The next message starts the worker again; recovery pauses both tasks.
    await expect.poll(async () => (await helperOf())?.status, { timeout: 30_000 }).toBe('paused');
    await expect.poll(async () => {
      const t = await send<TaskRecord>({ type: 'getTask', id });
      return t.ok && t.data.status;
    }, { timeout: 30_000 }).toBe('paused');
    const helper = (await helperOf())!;
    expect(helper.error).toContain('Interrupted');
    expect(helper.inFlight).toMatchObject({ idempotent: false, action: { type: 'click' } });
    // The tree, reconciled from its durable log: both agents paused, the helper still holds its tab lease at fence 1.
    const view = await send<TreeView>({ type: 'delegationView', id });
    expect(view.ok && view.data.agents.map((a) => [a.roleId, a.status])).toEqual([
      ['coordinator', 'awaiting_user'],
      ['writer', 'awaiting_user'],
    ]);
    expect(view.ok && view.data.leases.map((l) => [l.resource, l.holder, l.fence])).toEqual([[`tab:${tabId}`, helperId, 1]]);
    // Resuming the helper does not repeat the click: it asks the user first (M5 uncertain step).
    const resumed = await send<TaskRecord>({ type: 'resumeTask', id: helperId });
    expect(resumed.ok && resumed.data.status).toBe('awaiting_user');
    expect(resumed.ok && resumed.data.pending?.kind).toBe('uncertain_resume');
    // The panel (reopened, as after a restart) shows the decision on the helper task, with the delegation tree.
    await panel.reload();
    const decision = panel.getByTestId('uncertain-resume');
    await expect(decision).toBeVisible({ timeout: 15_000 });
    await expect(decision).toContainText('may or may not have happened');
    const writer = panel.locator('[data-testid="delegation-agent"][data-role="writer"]');
    await expect(writer.getByTestId('delegation-leases')).toContainText(`tab:${tabId} (fence 1`);
    return { id, helperId, decision, writer };
  }

  test('Continue: the user checks the page and continues; the click is not repeated and the coordinator completes', async ({ send, context, panel, openFixture }) => {
    const { page, tabId } = await openFixture('/slow-save.html');
    const { id, helperId, decision } = await interruptedWrite(send as never, context, panel, page, tabId);
    await decision.getByRole('button', { name: 'Continue' }).click();
    await expect.poll(async () => {
      const t = await send<TaskRecord>({ type: 'getTask', id });
      return t.ok && t.data.status;
    }, { timeout: 30_000 }).toBe('completed');
    const helper = await send<TaskRecord>({ type: 'getTask', id: helperId });
    expect(helper.ok && helper.data.status).toBe('completed');
    expect(helper.ok && helper.data.log.some((e) => e.text.startsWith('Confirmed: continue after'))).toBe(true);
    // Pressed exactly once: nothing retried the interrupted write.
    await expect(page.locator('#saved')).toHaveText('1');
    const view = await send<TreeView>({ type: 'delegationView', id });
    expect(view.ok && view.data.agents.map((a) => [a.roleId, a.status])).toEqual([
      ['coordinator', 'completed'],
      ['writer', 'completed'],
    ]);
    expect(view.ok && view.data.leases).toEqual([]);
    expect(view.ok && view.data.uncertain).toEqual([]);
    const audit = await send<AuditEntry[]>({ type: 'getAuditLog', limit: 200 });
    expect(audit.ok && audit.data.some((e) => e.errorCode === 'DELEGATION_INVARIANT')).toBe(false);
  });

  test('Stop: the user stops the helper; it is cancelled in the tree, its lease is released and the coordinator asks how to go on', async ({ send, context, panel, openFixture }) => {
    const { page, tabId } = await openFixture('/slow-save.html');
    const { id, helperId, decision, writer } = await interruptedWrite(send as never, context, panel, page, tabId);
    await decision.getByRole('button', { name: 'Stop task' }).click();
    await expect(writer).toHaveAttribute('data-status', 'cancelled', { timeout: 15_000 });
    await expect(writer.getByTestId('delegation-leases')).toHaveText('none held');
    const helper = await send<TaskRecord>({ type: 'getTask', id: helperId });
    expect(helper.ok && helper.data.status).toBe('stopped');
    await expect.poll(async () => {
      const t = await send<TaskRecord>({ type: 'getTask', id });
      return t.ok && t.data.status;
    }, { timeout: 15_000 }).toBe('awaiting_user');
    const root = await send<TaskRecord>({ type: 'getTask', id });
    expect(root.ok && root.data.pending?.kind === 'question' && root.data.pending.question).toContain('was stopped');
    await expect(page.locator('#saved')).toHaveText('1');
    const view = await send<TreeView>({ type: 'delegationView', id });
    expect(view.ok && view.data.leases).toEqual([]);
    expect(view.ok && view.data.uncertain).toEqual([]);
  });
});
