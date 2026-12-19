import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import type { MemoryRecordView } from '../../src/shared/types/memoryMessages';

/** Project memory (M9, #10): opt-in, hypotheses from tasks, user verification and deletion in Settings → Memory. */
test.describe('Project memory (real extension, mock model)', () => {
  test.beforeEach(async ({ send }) => {
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    expect(p.ok).toBe(true);
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' } });
  });

  test('off by default: a completed task stores nothing', async ({ send, openFixture, panel }) => {
    const { tabId } = await openFixture('/index.html');
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times', tabId });
    expect(started.ok).toBe(true);
    await panel.getByRole('tab', { name: 'Agent' }).click();
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
    const projects = await send<string[]>({ type: 'memoryProjects' });
    expect(projects.ok && projects.data).toEqual([]);
  });

  test('when enabled, a task becomes a hypothesis the user can verify and delete', async ({ send, openFixture, panel }) => {
    await panel.getByRole('tab', { name: 'Settings' }).click();
    await panel.getByText('Remember tasks per site').click();
    await expect.poll(async () => {
      const s = await send<{ memory: { enabled: boolean } }>({ type: 'getSettings' });
      return s.ok && s.data.memory.enabled;
    }).toBe(true);

    const { tabId } = await openFixture('/index.html');
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times', tabId });
    expect(started.ok).toBe(true);
    await panel.getByRole('tab', { name: 'Agent' }).click();
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });

    const list = await send<MemoryRecordView[]>({ type: 'memoryList', projectId: 'site:127.0.0.1' });
    expect(list.ok && list.data.map((r) => [r.status, r.trusted, r.provenance.ref])).toEqual([['hypothesis', false, started.ok && started.data.id]]);

    await panel.getByRole('tab', { name: 'Settings' }).click();
    const record = panel.getByTestId('memory-record');
    await expect(record).toContainText('Hypothesis');
    await record.getByRole('button', { name: 'Verify…' }).click();
    await record.getByLabel('Verification note').fill('Counter showed 3 on the synthetic page');
    await record.getByRole('button', { name: 'Confirm' }).click();
    await expect(record).toContainText('Verified');

    panel.once('dialog', (d) => void d.accept());
    await record.getByRole('button', { name: 'Delete' }).click();
    await expect(panel.getByTestId('memory-record')).toHaveCount(0);
    const after = await send<MemoryRecordView[]>({ type: 'memoryList', projectId: 'site:127.0.0.1' });
    expect(after.ok && after.data).toEqual([]);
  });
});
