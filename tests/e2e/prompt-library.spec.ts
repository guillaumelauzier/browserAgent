import type { Page } from '@playwright/test';
import { expect, FIXTURE, test } from './fixtures';
import type { PromptLibraryView } from '../../src/research/orchestration/promptLibrary';

// Versioned master prompt library (#30) in the real extension side panel.
// Synthetic templates only; nothing is sent to any chat: versions are local.

const TPL_1 = 'Synthetic coordinator brief, version one.\n{{roster}}\n{{protocol.example}}';
const TPL_2 = 'Synthetic coordinator brief, version two, for {{project.name}}.\n{{roster}}\n{{protocol.example}}';
const OVERRIDE = 'Synthetic project override.\n{{roster}}\n{{protocol.example}}';

type Send = <T>(msg: Record<string, unknown>) => Promise<{ ok: true; data: T } | { ok: false; error: { message: string } }>;

async function library(send: Send, projectId?: string): Promise<PromptLibraryView> {
  const r = await send<PromptLibraryView>({ type: 'orchPromptList', ...(projectId && { projectId }) });
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
}

async function openPrompts(panel: Page) {
  await panel.getByRole('tab', { name: 'Loop' }).click();
  await panel.getByRole('button', { name: 'Master prompts' }).click();
  await expect(panel.getByRole('heading', { name: 'Master prompts' })).toBeVisible();
}

const versionRow = (panel: Page, n: number) => panel.locator(`[data-testid="prompt-version-row"][data-version-id$="#${n}"]`);

test.describe('master prompt library (#30)', () => {
  test('create, validate, activate and roll back versions; history stays immutable', async ({ panel, send }) => {
    await openPrompts(panel);
    const template = panel.getByLabel('Template', { exact: true });
    const save = panel.getByRole('button', { name: 'Save as new version' });
    // Empty library: the editor starts from the built-in default.
    await expect(panel.getByText('No versions yet')).toBeVisible();
    await expect(template).toHaveValue(/\{\{protocol\.example\}\}/);

    // Validation errors are shown and block saving.
    await template.fill('Synthetic brief without the required placeholders {{unknown.thing}}');
    const problems = panel.getByTestId('prompt-problems');
    await expect(problems).toContainText('Unknown placeholder {{unknown.thing}}');
    await expect(problems).toContainText('must include {{roster}}');
    await expect(save).toBeDisabled();
    await template.fill(`${TPL_1}\nSee ${FIXTURE}/mock-chat/chatgpt/c/prompt-tpl-0001`);
    await expect(problems).toContainText('must not contain conversation or Google Drive links');
    await expect(save).toBeDisabled();
    expect((await library(send)).global.versions).toEqual([]);

    // v1
    await template.fill(TPL_1);
    await expect(problems).toHaveCount(0);
    await panel.getByLabel('Version note').fill('first synthetic version');
    await save.click();
    await expect(versionRow(panel, 1)).toBeVisible();
    await expect(versionRow(panel, 1)).toContainText('first synthetic version');
    // Saving does not activate.
    await expect(versionRow(panel, 1)).not.toContainText('Active');
    await versionRow(panel, 1).getByRole('button', { name: 'Activate' }).click();
    await expect(versionRow(panel, 1)).toContainText('Active');
    const v1 = (await library(send)).global.versions[0]!;
    await expect(versionRow(panel, 1).locator('code')).toHaveText(v1.digest.slice(0, 12));

    // v2, edited from v1 (the editor starts from the active version).
    await expect(template).toHaveValue(TPL_1);
    await expect(save).toBeDisabled(); // unchanged text is not a new version
    await template.fill(TPL_2);
    await expect(save).toBeEnabled();
    await save.click();
    await expect(versionRow(panel, 2)).toBeVisible();
    await versionRow(panel, 2).getByRole('button', { name: 'Activate' }).click();
    await expect(versionRow(panel, 2)).toContainText('Active');
    await expect(versionRow(panel, 1)).not.toContainText('Active');

    // Roll back by activating the older version.
    await versionRow(panel, 1).getByRole('button', { name: 'Roll back to this' }).click();
    await expect(versionRow(panel, 1)).toContainText('Active');
    let lib = await library(send);
    expect(lib.global.activeVersionId).toBe(v1.id);
    expect(lib.global.activationHistory.map((h) => [h.versionId, h.reason])).toEqual([
      [v1.id, 'activate'],
      ['global#2', 'activate'],
      [v1.id, 'rollback'],
    ]);

    // "Roll back to previous" returns to v2.
    await panel.getByRole('button', { name: 'Roll back to previous' }).click();
    await expect(versionRow(panel, 2)).toContainText('Active');

    // History is read-only and unchanged by edits, activations and rollbacks.
    await versionRow(panel, 1).getByRole('button', { name: 'View' }).click();
    const detail = panel.getByTestId('prompt-version-detail');
    await expect(detail).toContainText(v1.digest);
    const old = detail.getByLabel('Template of v1');
    await expect(old).toHaveValue(TPL_1);
    await expect(old).toHaveAttribute('readonly', '');
    await panel.getByTestId('prompt-activation-history').locator('..').locator('summary').click();
    await expect(panel.getByTestId('prompt-activation-history').locator('li')).toHaveCount(4);

    lib = await library(send);
    expect(lib.global.versions.map((v) => [v.id, v.template, v.digest])).toEqual([
      [v1.id, TPL_1, v1.digest],
      ['global#2', TPL_2, lib.global.versions[1]!.digest],
    ]);
    expect(lib.global.versions[1]!.parentId).toBe(v1.id);
  });

  test('a project override is separate from the global prompt', async ({ panel, send }) => {
    // A synthetic researcher pool to scope the override to.
    const saved = await send<{ id: string }>({
      type: 'orchSave',
      draft: {
        baseRevision: null,
        name: 'Synthetic prompt pool',
        description: '',
        coordinatorUrl: `${FIXTURE}/mock-chat/chatgpt/c/prompt-coord-0001`,
        driveFolder: 'syntheticFolder0002',
        registerSpreadsheetId: '',
        registerRange: '',
        rows: [{ provider: 'perplexity', label: 'Perplexity 1', conversationUrl: `${FIXTURE}/mock-chat/perplexity/c/prompt-px-0001`, role: '', priority: 50, enabled: true, required: true }],
      },
    });
    if (!saved.ok) throw new Error(saved.error.message);
    const projectId = saved.data.id;

    await openPrompts(panel);
    await panel.getByLabel('Prompt scope').selectOption(`project:${projectId}`);
    await expect(panel.getByText('No override: this project uses the global prompt.')).toBeVisible();
    await panel.getByLabel('Template', { exact: true }).fill(OVERRIDE);
    await panel.getByRole('button', { name: 'Save as new version' }).click();
    await versionRow(panel, 1).getByRole('button', { name: 'Activate' }).click();
    await expect(versionRow(panel, 1)).toContainText('Active');

    const lib = await library(send, projectId);
    expect(lib.project!.versions.map((v) => [v.id, v.template])).toEqual([[`project:${projectId}#1`, OVERRIDE]]);
    expect(lib.project!.activeVersionId).toBe(`project:${projectId}#1`);
    expect(lib.global.versions).toEqual([]);

    await panel.getByLabel('Prompt scope').selectOption('global');
    await expect(panel.getByText('No versions yet')).toBeVisible();
  });
});
