import { expect, FIXTURE, test } from './fixtures';
import type { AuditEntry } from '../../src/shared/types/messages';
import type { WorkflowRun } from '../../src/workflows/types';
import type { TaskRecord } from '../../src/agent/types';
import type { RunView } from '../../src/workflows/WorkflowRunner';

const counterFlow = {
  id: 'e2e-counter',
  name: 'Count up',
  description: 'Opens the page and presses Increment once per line.',
  version: 1,
  parameters: [
    { name: 'page', type: 'url', required: true },
    { name: 'presses', type: 'string', required: true },
  ],
  steps: [
    { id: 'open', type: 'action', action: { type: 'navigate', url: '{{page}}' }, idempotent: true },
    { id: 'each', type: 'forEach', items: 'presses', as: 'press', body: [{ id: 'inc', type: 'action', action: { type: 'click', target: { role: 'button', name: 'Increment' } }, idempotent: false }] },
    { id: 'read', type: 'action', action: { type: 'extractText', target: { selector: '#count' } }, idempotent: true },
  ],
  completionCriteria: ['The count matches the number of presses.'],
  allowedDomains: ['127.0.0.1'],
};

test.describe('Workflows (real extension, no model)', () => {
  test.beforeEach(async ({ send }) => {
    await send({ type: 'updateSettings', patch: { executionMode: 'autonomous' } });
  });

  test('publishes a versioned workflow and runs it step by step through the controller', async ({ send, openFixture }) => {
    const { page, tabId } = await openFixture('/results.html');
    const pub = await send<{ workflowId: string; version: number; unchanged: boolean }>({ type: 'wfPublish', definition: counterFlow });
    expect(pub).toEqual({ ok: true, data: { workflowId: 'e2e-counter', version: 1, unchanged: false } });
    // Same content again: no new version. Different content under version 1: refused.
    expect((await send({ type: 'wfPublish', definition: counterFlow })).ok).toBe(true);
    const clash = await send({ type: 'wfPublish', definition: { ...counterFlow, name: 'Changed' } });
    expect(clash).toMatchObject({ ok: false, error: { code: 'INVALID_STATE' } });
    // Point clicks can never be stored.
    const bad = await send({ type: 'wfPublish', definition: { ...counterFlow, id: 'bad', steps: [{ id: 'p', type: 'action', action: { type: 'clickAt', x: 1, y: 1, description: 'x' }, idempotent: false }] } });
    expect(bad).toMatchObject({ ok: false, error: { code: 'INVALID_ACTION', message: expect.stringContaining('clickAt cannot be stored') } });
    const list = await send<{ workflowId: string; versions: number[] }[]>({ type: 'wfList' });
    expect(list.ok && list.data.find((w) => w.workflowId === 'e2e-counter')?.versions).toEqual([1]);

    const started = await send<WorkflowRun>({ type: 'wfRunStart', workflowId: 'e2e-counter', inputs: { page: `${FIXTURE}/index.html`, presses: 'one\ntwo\nthree' }, tabId });
    expect(started.ok).toBe(true);
    const runId = started.ok ? started.data.id : '';
    let view: RunView | undefined;
    await expect
      .poll(async () => {
        const r = await send<RunView>({ type: 'wfRunGet', runId });
        view = r.ok ? r.data : undefined;
        return view?.run.status;
      }, { timeout: 20_000 })
      .toBe('completed');
    await expect(page.locator('#count')).toHaveText('3');
    expect(view!.run.stats).toEqual({ steps: 5, actions: 5, agentTasks: 0 });
    expect(view!.checkpoints.filter((c) => c.state === 'completed').map((c) => `${c.stepPath.join('/')}#${c.iterations.join('.')}`)).toEqual(['open#', 'each/inc#0', 'each/inc#1', 'each/inc#2', 'read#']);
    expect(view!.checkpoints.find((c) => c.stepPath[0] === 'read' && c.state === 'completed')?.output).toBe('3');

    // Each action went through the controller and the audit log as a workflow action.
    const audit = await send<AuditEntry[]>({ type: 'getAuditLog' });
    const clicks = audit.ok ? audit.data.filter((e) => e.initiator === 'workflow' && e.actionType === 'click') : [];
    expect(clicks).toHaveLength(3);
    expect(clicks.every((c) => c.outcome === 'success' && c.verification === 'verified')).toBe(true);

    const exported = await send<{ format: string; definition: { version: number } }>({ type: 'wfRunExport', runId });
    expect(exported).toMatchObject({ ok: true, data: { format: 'browser-agent-workflow-run', definition: { version: 1 } } });
  });

  test('a click whose effect cannot be confirmed pauses the run until you decide; it is never repeated on its own', async ({ send, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    await page.evaluate(() => {
      (window as unknown as { noops: number }).noops = 0;
      document.getElementById('noop')!.addEventListener('click', () => (window as unknown as { noops: number }).noops++);
    });
    const flow = {
      ...counterFlow,
      id: 'e2e-noop',
      parameters: [],
      steps: [
        { id: 'press', type: 'action', action: { type: 'click', target: { role: 'button', name: 'Does nothing' } }, idempotent: false },
        { id: 'inc', type: 'action', action: { type: 'click', target: { role: 'button', name: 'Increment' } }, idempotent: false },
      ],
    };
    expect((await send({ type: 'wfPublish', definition: flow })).ok).toBe(true);
    const started = await send<WorkflowRun>({ type: 'wfRunStart', workflowId: 'e2e-noop', inputs: {}, tabId });
    const runId = started.ok ? started.data.id : '';
    let run: WorkflowRun | undefined;
    await expect
      .poll(async () => {
        const r = await send<RunView>({ type: 'wfRunGet', runId });
        run = r.ok ? r.data.run : undefined;
        return run?.pending?.kind;
      }, { timeout: 20_000 })
      .toBe('uncertain_step');
    expect(run!.status).toBe('paused');
    expect(run!.pending!.message).toContain('Step "press" may or may not have happened');
    expect(await page.evaluate(() => (window as unknown as { noops: number }).noops)).toBe(1);
    // Resume alone is refused.
    expect(await send({ type: 'wfRunResume', runId })).toMatchObject({ ok: false, error: { code: 'INVALID_STATE' } });

    await send({ type: 'wfRunResolve', runId, decision: 'mark_done' });
    await expect
      .poll(async () => {
        const r = await send<RunView>({ type: 'wfRunGet', runId });
        return r.ok ? r.data.run.status : 'error';
      }, { timeout: 20_000 })
      .toBe('completed');
    expect(await page.evaluate(() => (window as unknown as { noops: number }).noops)).toBe(1);
    await expect(page.locator('#count')).toHaveText('1');
  });

  test('stopping an action awaiting approval leaves the page unchanged', async ({ send, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    await send({ type: 'updateSettings', patch: { executionMode: 'assisted' } });
    const flow = {
      ...counterFlow, id: 'e2e-stop-approval', parameters: [],
      steps: [{ id: 'inc', type: 'action', action: { type: 'click', target: { role: 'button', name: 'Increment' } }, idempotent: false }],
    };
    expect((await send({ type: 'wfPublish', definition: flow })).ok).toBe(true);
    const started = await send<WorkflowRun>({ type: 'wfRunStart', workflowId: flow.id, inputs: {}, tabId });
    if (!started.ok) throw new Error(started.error.message);
    let approvalId: string | undefined;
    await expect.poll(async () => {
      const current = await send<{ id: string }[]>({ type: 'getPendingApprovals' });
      approvalId = current.ok ? current.data[0]?.id : undefined;
      return approvalId;
    }).toBeTruthy();
    const stopped = await send<WorkflowRun>({ type: 'wfRunStop', runId: started.data.id });
    expect(stopped).toMatchObject({ ok: true, data: { status: 'stopped' } });
    expect(await send({ type: 'resolveApproval', id: approvalId!, approved: true })).toEqual({ ok: true, data: false });
    await expect(page.locator('#count')).toHaveText('0');
  });

  test('a read-only permission profile blocks changes and a budget stops the run before the step past it (M5 phase 5.4)', async ({ send, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    const inc = { id: 'inc', type: 'action', action: { type: 'click', target: { role: 'button', name: 'Increment' } }, idempotent: false };
    const readOnly = { ...counterFlow, id: 'e2e-readonly', parameters: [], steps: [{ ...inc, id: 'inc1' }], domainProfiles: [{ domain: '127.0.0.1', mode: 'read_only' }] };
    expect((await send({ type: 'wfPublish', definition: readOnly })).ok).toBe(true);
    const r1 = await send<WorkflowRun>({ type: 'wfRunStart', workflowId: 'e2e-readonly', inputs: {}, tabId });
    const run1 = r1.ok ? r1.data.id : '';
    let view: RunView | undefined;
    await expect
      .poll(async () => {
        const r = await send<RunView>({ type: 'wfRunGet', runId: run1 });
        view = r.ok ? r.data : undefined;
        return view?.run.status;
      }, { timeout: 20_000 })
      .toBe('paused');
    // Refused by the policy before the page was touched: not uncertain, nothing clicked.
    expect(view!.run.pending).toBeUndefined();
    expect(view!.run.error).toContain('POLICY_BLOCKED');
    await expect(page.locator('#count')).toHaveText('0');
    const audit = await send<AuditEntry[]>({ type: 'getAuditLog' });
    expect(audit.ok && audit.data.some((e) => e.initiator === 'workflow' && e.actionType === 'click' && e.outcome === 'blocked')).toBe(true);
    await send({ type: 'wfRunStop', runId: run1 });

    const budgeted = { ...counterFlow, id: 'e2e-budget', parameters: [], steps: [{ ...inc, id: 'a' }, { ...inc, id: 'b' }, { ...inc, id: 'c' }], budget: { maxActions: 2 } };
    expect((await send({ type: 'wfPublish', definition: budgeted })).ok).toBe(true);
    const r2 = await send<WorkflowRun>({ type: 'wfRunStart', workflowId: 'e2e-budget', inputs: {}, tabId });
    const run2 = r2.ok ? r2.data.id : '';
    await expect
      .poll(async () => {
        const r = await send<RunView>({ type: 'wfRunGet', runId: run2 });
        view = r.ok ? r.data : undefined;
        return view?.run.status;
      }, { timeout: 20_000 })
      .toBe('failed');
    expect(view!.run.error).toContain('Step "c" was not started');
    expect(view!.checkpoints.some((c) => c.stepPath[0] === 'c')).toBe(false);
    await expect(page.locator('#count')).toHaveText('2');
  });

  test('the Workflows page publishes with errors shown, lists runs and settles an uncertain step (M5 phase 5.2)', async ({ panel, send, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    await panel.getByRole('tab', { name: 'Workflows' }).click();
    // The editor opens on its form; this test pastes JSON instead.
    await expect(panel.getByTestId('wf-form')).toBeVisible();
    await panel.getByRole('tab', { name: 'JSON', exact: true }).click();
    const editor = panel.getByLabel('Workflow definition (JSON)');

    // Invalid JSON, then an invalid definition: each problem is listed with its path.
    await editor.fill('{ not json');
    await panel.getByRole('button', { name: 'Publish' }).click();
    await expect(panel.getByTestId('wf-publish-error')).toContainText('Not valid JSON');
    await editor.fill(JSON.stringify({ ...counterFlow, id: 'ui-bad', budget: {}, domainProfiles: [{ domain: '127.0.0.1', mode: 'anything' }] }));
    await panel.getByRole('button', { name: 'Publish' }).click();
    await expect(panel.getByTestId('wf-publish-problems')).toContainText('budget');
    await expect(panel.getByTestId('wf-publish-problems')).toContainText('domainProfiles[0].mode');

    const flow = {
      ...counterFlow,
      id: 'ui-noop',
      name: 'UI noop',
      parameters: [],
      steps: [
        { id: 'press', type: 'action', action: { type: 'click', target: { role: 'button', name: 'Does nothing' } }, idempotent: false },
        { id: 'inc', type: 'action', action: { type: 'click', target: { role: 'button', name: 'Increment' } }, idempotent: false },
      ],
      budget: { maxActions: 5 },
      domainProfiles: [{ domain: '127.0.0.1', mode: 'approve_changes' }],
    };
    await editor.fill(JSON.stringify(flow));
    await panel.getByRole('button', { name: 'Publish' }).click();
    await expect(panel.getByTestId('wf-library')).toContainText('UI noop');
    await expect(panel.getByTestId('wf-budget')).toContainText('5 actions');
    await expect(panel.getByTestId('wf-profiles')).toContainText('127.0.0.1: approve every change');

    // approve_changes: every click waits for a person even in autonomous mode; approve each one.
    const started = await send<WorkflowRun>({ type: 'wfRunStart', workflowId: 'ui-noop', inputs: {}, tabId });
    const runId = started.ok ? started.data.id : '';
    await expect.poll(async () => {
      const a = await send<{ id: string }[]>({ type: 'getPendingApprovals' });
      return a.ok ? a.data.length : 0;
    }, { timeout: 20_000 }).toBe(1);
    const first = await send<{ id: string }[]>({ type: 'getPendingApprovals' });
    await send({ type: 'resolveApproval', id: first.ok ? first.data[0]!.id : '', approved: true });

    // The click had no visible effect: the run waits for the person in the panel.
    await panel.getByTestId('wf-runs').getByRole('button', { name: /UI noop/ }).click();
    await expect(panel.getByTestId('wf-pending')).toContainText('Step "press" may or may not have happened', { timeout: 20_000 });
    await expect(panel.getByTestId('wf-usage-actions')).toContainText('1 / 5');
    // The Workflows tab shows a dot while a run needs the person.
    await expect(panel.getByTestId('wf-nav-dot')).toBeVisible();
    await panel.getByRole('button', { name: 'Mark done' }).click();
    await expect(panel.getByTestId('wf-nav-dot')).toBeHidden();
    await expect.poll(async () => {
      const a = await send<{ id: string }[]>({ type: 'getPendingApprovals' });
      return a.ok ? a.data.length : 0;
    }, { timeout: 20_000 }).toBe(1);
    const second = await send<{ id: string }[]>({ type: 'getPendingApprovals' });
    await send({ type: 'resolveApproval', id: second.ok ? second.data[0]!.id : '', approved: true });
    await expect(panel.getByTestId('wf-run')).toBeVisible();
    await expect.poll(async () => {
      const r = await send<RunView>({ type: 'wfRunGet', runId });
      return r.ok ? r.data.run.status : 'error';
    }, { timeout: 20_000 }).toBe('completed');
    await expect(page.locator('#count')).toHaveText('1');
    await expect(panel.getByTestId('wf-checkpoints')).toContainText('completed');
  });

  test('saves a finished agent task as a draft workflow, publishes it by hand and runs it without the model (M5 phase 5.3)', async ({ panel, send, openFixture }) => {
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    expect(p.ok).toBe(true);
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true } } });
    const { page, tabId } = await openFixture('/index.html');
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times', tabId });
    const taskId = started.ok ? started.data.id : '';
    await expect.poll(async () => {
      const t = await send<TaskRecord>({ type: 'getTask', id: taskId });
      return t.ok ? t.data.status : 'error';
    }, { timeout: 20_000 }).toBe('completed');
    await expect(page.locator('#count')).toHaveText('3');

    await panel.getByRole('tab', { name: 'Workflows' }).click();
    await panel.getByLabel('Save a finished task as a workflow').selectOption(taskId);
    await expect(panel.getByTestId('wf-draft-notes')).toContainText('Draft, not published');
    // The draft opens in the form, with no problems; its JSON is one tab away.
    await expect(panel.getByTestId('wf-form').getByTestId('wf-step')).toHaveCount(3);
    await expect(panel.getByTestId('wf-form-status')).toContainText('No problems found');
    await panel.getByRole('tab', { name: 'JSON', exact: true }).click();
    const editor = panel.getByLabel('Workflow definition (JSON)');
    await expect(editor).toHaveValue(/"name": "Increment"/);
    const draft = JSON.parse(await editor.inputValue()) as { id: string; steps: { action: { type: string; target?: Record<string, unknown> } }[]; allowedDomains: string[] };
    // Described targets, never snapshot refs; the hosts it ran on.
    expect(draft.steps.map((st) => st.action)).toEqual([0, 1, 2].map(() => ({ type: 'click', target: { role: 'button', name: 'Increment' } })));
    expect(draft.allowedDomains).toEqual(['127.0.0.1']);
    // Nothing is published until the person presses Publish.
    const before = await send<{ workflowId: string }[]>({ type: 'wfList' });
    expect(before.ok && before.data.some((w) => w.workflowId === draft.id)).toBe(false);
    await panel.getByRole('button', { name: 'Publish' }).click();
    await expect(panel.getByTestId('wf-library')).toContainText('Draft: COUNTER');

    // The published draft repeats the clicks through the controller, with no model involved.
    const run = await send<WorkflowRun>({ type: 'wfRunStart', workflowId: draft.id, inputs: {}, tabId });
    const runId = run.ok ? run.data.id : '';
    await expect.poll(async () => {
      const r = await send<RunView>({ type: 'wfRunGet', runId });
      return r.ok ? r.data.run.status : 'error';
    }, { timeout: 20_000 }).toBe('completed');
    await expect(page.locator('#count')).toHaveText('6');
  });

  test('builds a workflow in the form, publishes it and runs it without the model (M5 phase 5.3 form editor)', async ({ panel, send, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    await panel.getByRole('tab', { name: 'Workflows' }).click();
    const form = panel.getByTestId('wf-form');
    await expect(form).toBeVisible();
    // A blank form lists what is missing, from the same validator Publish uses.
    await expect(panel.getByTestId('wf-form-status')).toContainText('to fix before publishing');

    await form.getByLabel('Workflow id').fill('ui-form-counter');
    await form.getByLabel('Name', { exact: true }).first().fill('Form counter');
    await form.getByRole('button', { name: 'Add site' }).click();
    await form.getByRole('textbox', { name: 'Site 1', exact: true }).fill('127.0.0.1');
    await form.getByLabel('Max actions').fill('10');

    // Step 1: open the fixture page.
    await form.getByRole('button', { name: 'Add step to Steps' }).click();
    const step = (i: number) => form.getByTestId('wf-step').nth(i);
    await step(0).getByLabel('Address').fill(`${FIXTURE}/index.html`);
    // Step 2: click Increment (it changes the page, so not safe to repeat).
    await form.getByRole('button', { name: 'Add step to Steps' }).click();
    await step(1).getByLabel('Action', { exact: true }).selectOption('click');
    await step(1).getByLabel('Role', { exact: true }).fill('button');
    await step(1).getByLabel('Accessible name').fill('Increment');
    await step(1).getByLabel('Safe to repeat (idempotent)').uncheck();
    // Step 3: read the count; added first, then moved below the click with the keyboard.
    await form.getByRole('button', { name: 'Add step to Steps' }).click();
    await step(2).getByLabel('Action', { exact: true }).selectOption('extractText');
    await step(2).getByRole('button', { name: 'Describe an element' }).click();
    await step(2).getByLabel('CSS selector').fill('#count');
    const up = form.getByRole('button', { name: 'Move step action3 up' });
    await up.focus();
    await up.press('Enter');
    await expect(step(1).getByLabel('Step id')).toHaveValue('action3');
    await form.getByRole('button', { name: 'Move step action3 down' }).press('Enter');
    await expect(step(2).getByLabel('Step id')).toHaveValue('action3');
    await form.getByRole('button', { name: 'Add criterion' }).click();
    await form.getByRole('textbox', { name: 'Criterion 1', exact: true }).fill('The count was read.');
    await expect(panel.getByTestId('wf-form-status')).toContainText('No problems found');

    // The JSON tab shows the same definition.
    await panel.getByRole('tab', { name: 'JSON', exact: true }).click();
    const json = JSON.parse(await panel.getByLabel('Workflow definition (JSON)').inputValue()) as Record<string, unknown>;
    expect(json).toEqual({
      id: 'ui-form-counter',
      name: 'Form counter',
      description: '',
      version: 1,
      parameters: [],
      steps: [
        { id: 'action1', type: 'action', action: { type: 'navigate', url: `${FIXTURE}/index.html` }, idempotent: true },
        { id: 'action2', type: 'action', action: { type: 'click', target: { role: 'button', name: 'Increment' } }, idempotent: false },
        { id: 'action3', type: 'action', action: { type: 'extractText', target: { selector: '#count' } }, idempotent: true },
      ],
      completionCriteria: ['The count was read.'],
      allowedDomains: ['127.0.0.1'],
      budget: { maxActions: 10 },
    });
    await panel.getByRole('tab', { name: 'Form', exact: true }).click();

    // Nothing is published until Publish.
    const before = await send<{ workflowId: string }[]>({ type: 'wfList' });
    expect(before.ok && before.data.some((w) => w.workflowId === 'ui-form-counter')).toBe(false);
    await panel.getByRole('button', { name: 'Publish' }).click();
    await expect(panel.getByTestId('wf-library')).toContainText('Form counter');

    const run = await send<WorkflowRun>({ type: 'wfRunStart', workflowId: 'ui-form-counter', inputs: {}, tabId });
    const runId = run.ok ? run.data.id : '';
    let view: RunView | undefined;
    await expect.poll(async () => {
      const r = await send<RunView>({ type: 'wfRunGet', runId });
      view = r.ok ? r.data : undefined;
      return view?.run.status;
    }, { timeout: 20_000 }).toBe('completed');
    await expect(page.locator('#count')).toHaveText('1');
    expect(view!.run.stats).toMatchObject({ actions: 3, agentTasks: 0 });
    expect(view!.checkpoints.find((c) => c.stepPath[0] === 'action3' && c.state === 'completed')?.output).toBe('1');
  });
});
