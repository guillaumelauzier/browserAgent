import { expect, FIXTURE, test } from './fixtures';

// Research control centre (workstream H): every loop on one page, pause all and
// the page-level emergency stop, on the real extension against the local mock
// chat pages and mock Drive (tests/e2e/mockChat.mjs). Synthetic data only; no
// real chat site or Google account is touched.

const COORD = `${FIXTURE}/mock-chat/chatgpt/c/coord-e2e-0001`;
const SECOND = `${FIXTURE}/mock-chat/chatgpt/c/coord-e2e-cc02`;

const reset = (scenario: Record<string, unknown> = {}) => fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(scenario) });
/** Messages typed into this test's three conversations (the mock server may be shared with other runs). */
const MINE = new Set(['chatgpt/coord-e2e-0001', 'chatgpt/coord-e2e-cc02', 'perplexity/pplx-e2e-0001', 'gemini/gem-e2e-0001']);
const mockLog = async () => ((await (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json()) as { log: { platform: string; id: string }[] }).log.filter((m) => MINE.has(`${m.platform}/${m.id}`)).length;

test.describe('research control centre (real extension, mock chat sites)', () => {
  test.setTimeout(150_000);

  test('lists two loops, pauses all, resumes one, then stops everything from the page', async ({ panel }) => {
    await reset({ rounds: 5, replyMs: 3_000 });
    const dialogs: string[] = [];
    panel.on('dialog', (d) => {
      dialogs.push(d.message());
      void d.accept();
    });
    await panel.getByRole('tab', { name: 'Loop' }).click();

    // Loop 1: initialised and running against the mock pages.
    await panel.getByRole('button', { name: 'New loop' }).click();
    await panel.getByLabel('Project name').fill('E2E Control A');
    await panel.getByLabel('Coordinator URL').fill(COORD);
    // This spec covers the structured protocol (exact mode is the default for new projects).
    await panel.getByLabel('Coordinator protocol').selectOption('structured');
    await panel.getByRole('button', { name: 'Create' }).click();
    const dash = panel.getByTestId('loop-dashboard');
    await expect(dash).toBeVisible();
    await dash.getByRole('button', { name: 'Connect Google Drive' }).click();
    await expect(panel.getByTestId('loop-drive')).toContainText('Connected');
    await dash.getByRole('button', { name: 'Initialize project' }).click();
    const proposed = panel.getByTestId('loop-proposed');
    await expect(proposed).toBeVisible({ timeout: 30_000 });
    await proposed.getByRole('button', { name: 'Use this configuration' }).click();
    const start = dash.getByRole('button', { name: 'Start research loop' });
    if (await start.isVisible().catch(() => false)) await start.click();

    // Loop 2: configured only (draft).
    await panel.getByRole('button', { name: 'New loop' }).click();
    await panel.getByLabel('Project name').fill('E2E Control B');
    await panel.getByLabel('Coordinator URL').fill(SECOND);
    // This spec covers the structured protocol (exact mode is the default for new projects).
    await panel.getByLabel('Coordinator protocol').selectOption('structured');
    await panel.getByRole('button', { name: 'Create' }).click();

    const centre = panel.getByTestId('control-centre');
    await expect(centre).toBeVisible();
    const rows = centre.locator('[data-testid^="control-centre-row-"]');
    await expect(rows).toHaveCount(2);
    const rowA = rows.filter({ hasText: 'E2E Control A' });
    const rowB = rows.filter({ hasText: 'E2E Control B' });
    await expect(rowA).toContainText('Running', { timeout: 30_000 });
    await expect(rowB).toContainText('Draft');
    await expect(rowA).toContainText('Perplexity');
    // Never a conversation link in the overview.
    await expect(centre).not.toContainText('/mock-chat/');

    // Pause all: the running loop pauses; the draft is untouched.
    await panel.getByTestId('control-centre-pause-all').click();
    await expect(panel.getByTestId('control-centre-notice')).toContainText('Paused 1 loop(s)');
    await expect(rowA).toContainText('Paused');
    await expect(rowB).toContainText('Draft');

    // Resume from the row.
    await rowA.getByRole('button', { name: 'Resume' }).click();
    await expect(rowA).toContainText('Running');

    // Emergency stop from the page, after the confirm dialog.
    await panel.getByTestId('control-centre-emergency-stop').click();
    await expect(panel.getByTestId('control-centre-notice')).toContainText('2 loop(s) stopped');
    expect(dialogs.some((m) => m.startsWith('Emergency stop: stop EVERY research loop'))).toBe(true);
    await expect(rowA).toContainText('Stopped');
    await expect(rowB).toContainText('Stopped');
    // Nothing more is typed into any conversation after the stop.
    const sent = await mockLog();
    await panel.waitForTimeout(5_000);
    expect(await mockLog()).toBe(sent);
  });
});
