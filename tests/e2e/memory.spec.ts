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

  // #135 follow-up.

  test('an explicit per-task project is offered when memory is on and files the outcome there', async ({ send, openFixture, panel }) => {
    await send({ type: 'updateSettings', patch: { memory: { enabled: true } } });
    await panel.reload();
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const picker = panel.getByLabel('Task memory project');
    await expect(picker).toHaveValue('');
    await picker.selectOption('__custom');
    await expect(panel.getByLabel('Memory project name')).toBeVisible();

    const { tabId } = await openFixture('/index.html');
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times', tabId, memoryProjectId: 'project:synthetic-e2e' });
    expect(started.ok && started.data.memoryProjectId).toBe('project:synthetic-e2e');
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
    const projects = await send<string[]>({ type: 'memoryProjects' });
    expect(projects.ok && projects.data).toEqual(['project:synthetic-e2e']);
    const bad = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times', tabId, memoryProjectId: 'bad project/id' });
    expect(bad.ok).toBe(false);
  });

  test('the user writes, edits and verifies a record in Settings → Memory', async ({ send, panel }) => {
    await panel.getByRole('tab', { name: 'Settings' }).click();
    await panel.getByRole('button', { name: 'New record…' }).click();
    const form = panel.getByTestId('memory-new-record');
    await form.getByLabel('Record project').fill('project:synthetic-notes');
    await form.getByLabel('Record kind').selectOption('fact');
    await form.getByLabel('Record title').fill('Synthetic preference');
    await form.getByLabel('Record text').fill('Prefer the CSV export on the synthetic site.');
    await form.getByLabel('Record tags').fill('Export, csv');
    await form.getByRole('button', { name: 'Save record' }).click();

    const record = panel.getByTestId('memory-record');
    await expect(record).toContainText('Synthetic preference');
    await expect(record).not.toContainText('Id in the file');
    await expect(record).toContainText('Hypothesis');
    await record.getByRole('button', { name: 'Verify…' }).click();
    await record.getByLabel('Verification note').fill('Checked on the synthetic page');
    await record.getByRole('button', { name: 'Confirm' }).click();
    await expect(record).toContainText('Verified');

    await record.getByRole('button', { name: 'Edit' }).click();
    const editor = record.getByTestId('memory-editor');
    await editor.getByLabel('Record kind').selectOption('procedure');
    await editor.getByLabel('Record text').fill('Open Synthetic menu, choose Export, pick CSV.');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(record).toContainText('Hypothesis');
    await expect(record).toContainText('procedure');

    const list = await send<MemoryRecordView[]>({ type: 'memoryList', projectId: 'project:synthetic-notes' });
    expect(list.ok && list.data.map((r) => [r.kind, r.status, r.trusted, r.revision, r.tags, r.provenance.source])).toEqual([['procedure', 'hypothesis', false, 2, ['export', 'csv'], 'user']]);
  });

  test('an exported file is imported only after the preview is approved, as unverified records', async ({ send, panel }) => {
    const record = (title: string) => ({
      schemaVersion: 1,
      id: title.toLowerCase().replaceAll(' ', '-'),
      projectId: 'site:synthetic-import.example',
      kind: 'fact',
      title,
      content: `${title} on the synthetic site.`,
      tags: [],
      status: 'verified',
      provenance: { source: 'user', actor: 'user', capturedAt: 1 },
      evidence: [{ kind: 'user_confirmation', ref: 'side-panel', summary: 'checked', observedAt: 2, revision: 1 }],
      verifiedAt: 2,
      retention: { kind: 'pinned' },
      revision: 1,
      createdAt: 1,
      updatedAt: 2,
      trusted: true,
    });
    const json = JSON.stringify({ format: 'browser-agent-memory', schemaVersion: 1, exportedAt: '2026-01-01T00:00:00.000Z', records: [record('Synthetic fact one'), record('Synthetic fact one'), record('Synthetic fact two'), { id: 'broken' }] });

    await panel.getByRole('tab', { name: 'Settings' }).click();
    await panel.getByLabel('Memory file to import').setInputFiles({ name: 'memory-synthetic.json', mimeType: 'application/json', buffer: Buffer.from(json) });
    const preview = panel.getByTestId('memory-import-preview');
    await expect(preview).toContainText('2 to import, 1 duplicate, 1 invalid, 0 expired.');
    await expect(preview.getByTestId('memory-import-item')).toHaveCount(4);
    // Nothing is written before approval.
    const before = await send<string[]>({ type: 'memoryProjects' });
    expect(before.ok && before.data).toEqual([]);

    await preview.getByRole('button', { name: 'Import 2 record(s)' }).click();
    await expect(panel.getByText('Imported 2 record(s) as hypotheses; skipped 2.')).toBeVisible();
    await expect(panel.getByTestId('memory-record')).toHaveCount(2);
    // Each imported record shows the id it had in the file.
    for (const n of ['one', 'two']) {
      await expect(panel.getByTestId('memory-record').filter({ hasText: `Synthetic fact ${n}` })).toContainText(`Imported. Id in the file: synthetic-fact-${n}`);
    }
    const list = await send<MemoryRecordView[]>({ type: 'memoryList', projectId: 'site:synthetic-import.example' });
    expect(list.ok && list.data.map((r) => [r.status, r.trusted, r.evidence.length, r.tags])).toEqual([
      ['hypothesis', false, 0, ['imported']],
      ['hypothesis', false, 0, ['imported']],
    ]);
  });
});
