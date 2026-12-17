import { expect, FIXTURE, test } from './fixtures';

test.describe('Research page (real extension, mock model API)', () => {
  test('create, approve an edited round, relay a manual answer, read the report', async ({ panel, send }) => {
    panel.on('dialog', (d) => void d.accept());
    const call = async <T,>(msg: Record<string, unknown>) => {
      const r = await send<T>(msg);
      if (!r.ok) throw new Error(r.error.message);
      return r.data;
    };
    // The manual researcher is listed first, so the mock coordinator assigns to it.
    await call({ type: 'researchSessionCreate', input: { name: 'Gemini web', platform: 'gemini', role: 'researcher', transport: 'manual', conversationUrl: 'https://gemini.google.com/app/e2e' } });
    await call({ type: 'researchSessionCreate', input: { name: 'Page coordinator', platform: 'custom', role: 'coordinator', transport: 'api', api: { baseUrl: `${FIXTURE}/v1`, model: 'mock' }, consent: true } });

    await panel.getByRole('tab', { name: 'Research' }).click();
    await panel.getByRole('button', { name: 'New project' }).click();
    await panel.getByLabel('Project title').fill('Page research');
    await panel.getByLabel('Research question').fill('What is MOCKTOPIC?');
    await panel.getByLabel('Research rounds').selectOption('1');
    await expect(panel.getByTestId('research-destinations')).toContainText('sent to 127.0.0.1:4173');
    await expect(panel.getByTestId('research-destinations')).toContainText('You relay messages for Gemini web yourself');
    await panel.getByRole('button', { name: 'Start research' }).click();

    // The coordinator proposes a request; nothing is sent before approval.
    const approval = panel.getByTestId('round-approval');
    await expect(approval).toBeVisible();
    await expect(panel.getByRole('tab', { name: 'Research' }).locator('.nav-dot')).toBeVisible();
    await approval.getByLabel('Prompt for Gemini web').fill('Summarise MOCKTOPIC for a newcomer.');
    await approval.getByRole('button', { name: 'Approve & send 1' }).click();

    // Manual relay: the request waits for the user's pasted answer.
    const card = panel.getByTestId('assignment').filter({ hasText: 'Summarise MOCKTOPIC for a newcomer.' });
    await expect(card).toContainText('Needs you');
    await expect(card.getByRole('button', { name: 'Open conversation' })).toBeVisible();
    await card.getByRole('button', { name: 'Paste answer' }).click();
    await card.getByLabel('Answer from Gemini web').fill('MOCKTOPIC is a placeholder topic.');
    await card.getByRole('button', { name: 'Save answer' }).click();

    // Hand-off, final turn, report.
    const report = panel.getByTestId('research-report');
    await expect(report.getByRole('heading', { name: 'Mock report' })).toBeVisible({ timeout: 15_000 });
    await expect(report.locator('blockquote').filter({ has: panel.getByRole('heading', { name: 'Mock report' }) })).toContainText('The researcher said: MOCKTOPIC is a placeholder topic.');
    await expect(report.getByRole('heading', { name: 'Research log' })).toBeVisible();
    await panel.getByRole('button', { name: 'Plain text' }).click();
    await expect(panel.getByTestId('research-report')).toContainText('> # Mock report\n>\n> The researcher said: MOCKTOPIC is a placeholder topic.');
    await panel.getByRole('button', { name: 'Formatted' }).click();
    const [log] = await Promise.all([panel.waitForEvent('download'), panel.getByRole('button', { name: 'Download research log' }).click()]);
    expect(log.suggestedFilename()).toMatch(/research-log\.md$/);
    await expect(panel.locator('.card').filter({ has: panel.getByTestId('research-project') })).toContainText('Completed');
    await expect(panel.getByTestId('research-usage')).toContainText('API requests: 2');
    await expect(panel.getByRole('button', { name: 'Download .md' })).toBeVisible();
    await expect(panel.getByTestId('research-round')).toHaveCount(2);

    await panel.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(panel.getByText('No projects yet.')).toBeVisible();
  });
});
