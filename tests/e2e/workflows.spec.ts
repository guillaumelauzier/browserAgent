import { expect, FIXTURE, test } from './fixtures';
import type { AuditEntry } from '../../src/shared/types/messages';
import type { WorkflowRun } from '../../src/workflows/types';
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
});
