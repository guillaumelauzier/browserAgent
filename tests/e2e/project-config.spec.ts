import type { Page } from '@playwright/test';
import { expect, FIXTURE, test } from './fixtures';
import type { RegistryProject } from '../../src/research/orchestration/registry';

// Researcher-pool project editor (#29) in the real extension side panel.
// Synthetic local mock conversation links only (accepted by the e2e build);
// nothing is opened or sent: the editor only stores local configuration.

const chat = (platform: 'chatgpt' | 'perplexity' | 'gemini', id: string) => `${FIXTURE}/mock-chat/${platform}/c/${id}`;
const COORD = chat('chatgpt', 'cfg-coord-0001');

type Send = <T>(msg: Record<string, unknown>) => Promise<{ ok: true; data: T } | { ok: false; error: { message: string } }>;

async function stored(send: Send): Promise<RegistryProject[]> {
  const r = await send<RegistryProject[]>({ type: 'orchList' });
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
}

const rows = (panel: Page) => panel.getByTestId('researcher-row');
const saveButton = (panel: Page) => panel.getByRole('button', { name: 'Save', exact: true });

async function openPools(panel: Page) {
  await panel.getByRole('tab', { name: 'Loop' }).click();
  await panel.getByRole('button', { name: 'Researcher pools' }).click();
}

/** Creates a project with two Perplexity researchers and one Gemini researcher through the editor. */
async function createProject(panel: Page, send: Send): Promise<RegistryProject> {
  await openPools(panel);
  await panel.getByRole('button', { name: 'New project' }).click();
  await panel.getByLabel('Project name').fill('Synthetic pool');
  await panel.getByLabel('ChatGPT coordinator conversation').fill(COORD);
  await panel.getByLabel('Google Drive folder').fill('syntheticFolder0001');
  await panel.getByLabel('Register spreadsheet ID').fill('syntheticSheet0001');
  await panel.getByLabel('Register range').fill('Register!A1:H');

  // The default roster (four Perplexity and four Gemini rows) is only a starting point: clear it.
  await expect(rows(panel)).toHaveCount(8);
  while ((await rows(panel).count()) > 0) await rows(panel).first().getByRole('button', { name: 'Remove' }).click();

  // Add three rows, remove one before saving, disable another.
  await panel.getByRole('button', { name: 'Add Perplexity' }).click();
  await panel.getByRole('button', { name: 'Add Perplexity' }).click();
  await panel.getByRole('button', { name: 'Add Gemini' }).click();
  await panel.getByRole('button', { name: 'Add Perplexity' }).click();
  await expect(rows(panel)).toHaveCount(4);
  await rows(panel).nth(2).getByRole('button', { name: 'Remove' }).click();
  await expect(rows(panel)).toHaveCount(3);
  await expect(rows(panel).nth(2).getByLabel('Provider')).toHaveValue('perplexity');

  await rows(panel).nth(0).getByLabel('Conversation link').fill(chat('perplexity', 'cfg-px-0001'));
  await rows(panel).nth(0).getByLabel('Role').fill('Synthetic market scan');
  await rows(panel).nth(1).getByLabel('Conversation link').fill(chat('perplexity', 'cfg-px-0002'));
  await rows(panel).nth(2).getByLabel('Conversation link').fill(chat('perplexity', 'cfg-px-0003'));
  await rows(panel).nth(2).getByLabel('Enabled').uncheck();
  await expect(rows(panel).nth(2).getByLabel('Required')).not.toBeChecked();
  await expect(rows(panel).nth(2).getByLabel('Required')).toBeDisabled();

  await expect(saveButton(panel)).toBeDisabled();
  await panel.getByRole('button', { name: 'Preview' }).click();
  await expect(panel.getByTestId('roster-preview')).toContainText('3 researchers · 3 added · 0 removed · 0 changed');
  await saveButton(panel).click();
  await expect(panel.getByRole('heading', { name: 'Edit Synthetic pool' })).toBeVisible();

  const [p] = await stored(send);
  expect(p!.name).toBe('Synthetic pool');
  expect(p!.researchers.map((r) => [r.provider, r.conversationUrl, r.enabled, r.required])).toEqual([
    ['perplexity', chat('perplexity', 'cfg-px-0001'), true, true],
    ['perplexity', chat('perplexity', 'cfg-px-0002'), true, true],
    ['perplexity', chat('perplexity', 'cfg-px-0003'), false, false],
  ]);
  expect(p!.researchers[0]!.role).toBe('Synthetic market scan');
  expect(new Set(p!.researchers.map((r) => r.id)).size).toBe(3);
  return p!;
}

/** Back to the project list, then open the project again from storage. */
async function reopen(panel: Page) {
  await panel.getByRole('button', { name: 'Back' }).click();
  await panel.getByRole('button', { name: /Synthetic pool/ }).click();
  await expect(panel.getByRole('heading', { name: 'Edit Synthetic pool' })).toBeVisible();
}

test.describe('researcher pool project editor (#29)', () => {
  test('a new project starts with one coordinator, four Perplexity and four Gemini rows to fill in, and stays expandable', async ({ panel, send }) => {
    await openPools(panel);
    await panel.getByRole('button', { name: 'New project' }).click();
    await expect(panel.getByTestId('roster-hint')).toBeVisible();
    await expect(panel.getByLabel('ChatGPT coordinator conversation')).toHaveValue('');
    await expect(panel.getByLabel('ChatGPT coordinator conversation')).toHaveAttribute('placeholder', 'https://chatgpt.com/c/…');
    await expect(rows(panel)).toHaveCount(8);
    for (let i = 0; i < 8; i++) {
      const provider = i < 4 ? 'perplexity' : 'gemini';
      await expect(rows(panel).nth(i).getByLabel('Provider')).toHaveValue(provider);
      await expect(rows(panel).nth(i).getByLabel('Label')).toHaveValue(`${i < 4 ? 'Perplexity' : 'Gemini'} ${(i % 4) + 1}`);
      await expect(rows(panel).nth(i).getByLabel('Conversation link')).toHaveValue('');
      await expect(rows(panel).nth(i).getByLabel('Conversation link')).toHaveAttribute('placeholder', provider === 'perplexity' ? 'https://www.perplexity.ai/search/…' : 'https://gemini.google.com/app/…');
    }

    await panel.getByLabel('Project name').fill('Default roster');
    await panel.getByLabel('ChatGPT coordinator conversation').fill(chat('chatgpt', 'def-coord-0001'));
    await panel.getByLabel('Google Drive folder').fill('syntheticFolder0002');
    // Unfilled default rows are placeholders: the preview names them and nothing can be saved.
    await panel.getByRole('button', { name: 'Preview' }).click();
    await expect(panel.getByText('Researcher "Perplexity 1" is enabled but has no conversation link.')).toBeVisible();
    await expect(panel.getByTestId('roster-preview')).toHaveCount(0);
    await expect(saveButton(panel)).toBeDisabled();
    expect(await stored(send)).toEqual([]);

    // Fill in all eight, add a fifth Gemini researcher (no fixed limit) and remove one Perplexity row.
    for (let i = 0; i < 8; i++) await rows(panel).nth(i).getByLabel('Conversation link').fill(chat(i < 4 ? 'perplexity' : 'gemini', `def-${i < 4 ? 'px' : 'gm'}-000${i}`));
    await panel.getByRole('button', { name: 'Add Gemini' }).click();
    await expect(rows(panel).nth(8).getByLabel('Label')).toHaveValue('Gemini 5');
    await rows(panel).nth(8).getByLabel('Conversation link').fill(chat('gemini', 'def-gm-0008'));
    await rows(panel).nth(3).getByRole('button', { name: 'Remove' }).click();
    await expect(rows(panel)).toHaveCount(8);
    await panel.getByRole('button', { name: 'Preview' }).click();
    await expect(panel.getByTestId('roster-preview')).toContainText('8 researchers · 8 added · 0 removed · 0 changed');
    await saveButton(panel).click();
    await expect(panel.getByRole('heading', { name: 'Edit Default roster' })).toBeVisible();
    await expect(panel.getByTestId('roster-hint')).toHaveCount(0);

    const [p] = await stored(send);
    expect(p!.coordinator.active).toMatchObject({ generation: 1, conversationUrl: chat('chatgpt', 'def-coord-0001'), state: 'active' });
    expect(p!.researchers.map((r) => r.provider)).toEqual(['perplexity', 'perplexity', 'perplexity', 'gemini', 'gemini', 'gemini', 'gemini', 'gemini']);
    expect(p!.researchers.every((r) => r.enabled && r.required)).toBe(true);
    expect(new Set(p!.researchers.map((r) => r.id)).size).toBe(8);
  });

  test('adds, removes and disables researcher rows and saves them', async ({ panel, send }) => {
    const p = await createProject(panel, send);
    await reopen(panel);
    await expect(rows(panel)).toHaveCount(3);
    for (const [i, r] of p.researchers.entries()) await expect(rows(panel).nth(i).locator('td').first()).toHaveText(r.id);
    await expect(rows(panel).nth(2).getByLabel('Enabled')).not.toBeChecked();

    // Re-enable the disabled researcher and add a Gemini one: not destructive.
    await rows(panel).nth(2).getByLabel('Enabled').check();
    await panel.getByRole('button', { name: 'Add Gemini' }).click();
    await rows(panel).nth(3).getByLabel('Conversation link').fill(chat('gemini', 'cfg-gm-0001'));
    await panel.getByRole('button', { name: 'Preview' }).click();
    await expect(panel.getByTestId('roster-preview')).toContainText('4 researchers · 1 added · 0 removed · 1 changed');
    await saveButton(panel).click();
    await expect.poll(async () => (await stored(send))[0]!.researchers.map((r) => [r.provider, r.enabled])).toEqual([
      ['perplexity', true],
      ['perplexity', true],
      ['perplexity', true],
      ['gemini', true],
    ]);
    // Existing IDs are stable across edits.
    expect((await stored(send))[0]!.researchers.slice(0, 3).map((r) => r.id)).toEqual(p.researchers.map((r) => r.id));
  });

  test('JSON export and import round-trip through the draft', async ({ panel, send }) => {
    const before = await createProject(panel, send);
    await panel.getByRole('button', { name: 'Export JSON' }).click();
    await expect(panel.locator('p.warning-text', { hasText: 'contains your private conversation links' })).toBeVisible();
    const exported = await panel.getByLabel('Bulk JSON').inputValue();
    const body = JSON.parse(exported) as { schema: string; researchers: { id?: string; role: string; conversation_url: string }[] };
    expect(body.schema).toBe('bia.project-config/v1');
    expect(body.researchers.map((r) => r.id)).toEqual(before.researchers.map((r) => r.id));

    // Importing the export unchanged is a no-op draft.
    await panel.getByLabel('Bulk JSON').fill(exported);
    await panel.getByRole('button', { name: 'Apply to draft' }).click();
    await expect(panel.getByLabel('Bulk JSON')).toBeHidden();
    await panel.getByRole('button', { name: 'Preview' }).click();
    await expect(panel.getByTestId('roster-preview')).toContainText('3 researchers · 0 added · 0 removed · 0 changed');

    // An edited export changes exactly the edited field.
    body.researchers[1]!.role = 'Synthetic regulatory review';
    await panel.getByRole('button', { name: 'Import JSON' }).click();
    await panel.getByLabel('Bulk JSON').fill(JSON.stringify(body));
    await panel.getByRole('button', { name: 'Apply to draft' }).click();
    await expect(rows(panel).nth(1).getByLabel('Role')).toHaveValue('Synthetic regulatory review');
    await panel.getByRole('button', { name: 'Preview' }).click();
    await expect(panel.getByTestId('roster-preview')).toContainText('0 added · 0 removed · 1 changed');
    await saveButton(panel).click();
    await expect.poll(async () => (await stored(send))[0]!.researchers[1]!.role).toBe('Synthetic regulatory review');

    // Invalid JSON is refused and leaves the draft untouched.
    await panel.getByRole('button', { name: 'Import JSON' }).click();
    await panel.getByLabel('Bulk JSON').fill('{ not json');
    await panel.getByRole('button', { name: 'Apply to draft' }).click();
    await expect(panel.getByText('The file is not valid JSON.')).toBeVisible();
    await expect(rows(panel)).toHaveCount(3);
  });

  test('an invalid conversation URL and a duplicate agent ID are rejected; the saved config is unchanged', async ({ panel, send }) => {
    await createProject(panel, send);
    const saved = await stored(send);

    await rows(panel).nth(0).getByLabel('Conversation link').fill('https://example.com/not-a-conversation');
    await panel.getByRole('button', { name: 'Preview' }).click();
    await expect(panel.locator('.error-text').first()).toBeVisible();
    await expect(panel.getByTestId('roster-preview')).toHaveCount(0);
    await expect(saveButton(panel)).toBeDisabled();
    expect(await stored(send)).toEqual(saved);

    // Duplicate agent ID through bulk JSON: the second row claims the first row's ID.
    await reopen(panel);
    await panel.getByRole('button', { name: 'Export JSON' }).click();
    const body = JSON.parse(await panel.getByLabel('Bulk JSON').inputValue()) as { researchers: { id?: string }[] };
    body.researchers[1]!.id = body.researchers[0]!.id;
    await panel.getByLabel('Bulk JSON').fill(JSON.stringify(body));
    await panel.getByRole('button', { name: 'Apply to draft' }).click();
    await expect(rows(panel)).toHaveCount(3);
    await panel.getByRole('button', { name: 'Preview' }).click();
    await expect(panel.getByText(/appears twice/)).toBeVisible();
    await expect(panel.getByTestId('roster-preview')).toHaveCount(0);
    await expect(saveButton(panel)).toBeDisabled();
    expect(await stored(send)).toEqual(saved);
  });

  test('removing an agent is destructive: save stays disabled until confirmed', async ({ panel, send }) => {
    const before = await createProject(panel, send);
    await rows(panel).nth(1).getByRole('button', { name: 'Remove' }).click();
    await panel.getByRole('button', { name: 'Preview' }).click();
    const preview = panel.getByTestId('roster-preview');
    await expect(preview).toContainText('2 researchers · 0 added · 1 removed · 0 changed');
    const confirm = preview.getByRole('checkbox');
    await expect(confirm).not.toBeChecked();
    await expect(preview).toContainText(`Remove researcher "${before.researchers[1]!.label}" (${before.researchers[1]!.id})`);
    await expect(saveButton(panel)).toBeDisabled();
    expect(await stored(send)).toEqual([before]);

    await confirm.check();
    await expect(saveButton(panel)).toBeEnabled();
    await confirm.uncheck();
    await expect(saveButton(panel)).toBeDisabled();
    await confirm.check();
    await saveButton(panel).click();
    await expect.poll(async () => (await stored(send))[0]!.researchers.map((r) => r.id)).toEqual([before.researchers[0]!.id, before.researchers[2]!.id]);
    expect((await stored(send))[0]!.retiredAgentIds).toEqual([before.researchers[1]!.id]);
  });

  test('cancel and back discard the draft and leave the stored config unchanged', async ({ panel, send }) => {
    const before = await createProject(panel, send);
    await panel.getByLabel('Project name').fill('Renamed but cancelled');
    await rows(panel).nth(0).getByRole('button', { name: 'Remove' }).click();
    await rows(panel).nth(0).getByLabel('Enabled').uncheck();
    await panel.getByRole('button', { name: 'Preview' }).click();
    await panel.getByTestId('roster-preview').getByRole('checkbox').check();
    await panel.getByRole('button', { name: 'Cancel' }).click();
    expect(await stored(send)).toEqual([before]);

    await panel.getByRole('button', { name: /Synthetic pool/ }).click();
    await expect(panel.getByLabel('Project name')).toHaveValue('Synthetic pool');
    await expect(rows(panel)).toHaveCount(3);
    await expect(rows(panel).nth(0).getByLabel('Enabled')).toBeChecked();

    // A new project abandoned with "Back" is never stored.
    await panel.getByRole('button', { name: 'Back' }).click();
    await panel.getByRole('button', { name: 'New project' }).click();
    await panel.getByLabel('Project name').fill('Never saved');
    await panel.getByRole('button', { name: 'Back' }).click();
    expect(await stored(send)).toEqual([before]);
  });
});
