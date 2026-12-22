import { expect, FIXTURE, test } from './fixtures';

test.describe('Research page (real extension, mock model API)', () => {
  test('create, approve an edited round, relay a manual answer, read and publish the report', async ({ panel, send, request }) => {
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
    await expect(panel.getByTestId('research-destinations')).toContainText(`sent to ${new URL(FIXTURE).host}`);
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
    // #44 G7: the private-data warning comes first; the download starts only on Download.
    await panel.getByRole('button', { name: 'Download research log' }).click();
    const exportWarning = panel.getByTestId('export-warning');
    await expect(exportWarning).toContainText('Anyone with the file can read it.');
    const [log] = await Promise.all([panel.waitForEvent('download'), exportWarning.getByRole('button', { name: 'Download', exact: true }).click()]);
    expect(log.suggestedFilename()).toMatch(/research-log\.md$/);
    await expect(panel.locator('.card').filter({ has: panel.getByTestId('research-project') })).toContainText('Completed');
    await expect(panel.getByTestId('research-usage')).toContainText('API requests: 2');
    await expect(panel.getByRole('button', { name: 'Download .md' })).toBeVisible();
    await expect(panel.getByTestId('research-round')).toHaveCount(2);

    // Publish to (mock) Google Drive: nothing is uploaded before the confirmation.
    await request.post(`${FIXTURE}/mock-google/drive-reset`, { data: {} });
    const publish = panel.getByTestId('publish-panel');
    await publish.getByRole('button', { name: 'Publish to Google Drive…' }).click();
    const confirmBox = panel.getByRole('dialog', { name: 'Publish to Google Drive' });
    await expect(confirmBox).toContainText('tester@example.com');
    await expect(confirmBox).toContainText('Page research.md');
    await expect(confirmBox.getByLabel('Folder')).toHaveValue('app');
    expect(await (await request.get(`${FIXTURE}/mock-google/drive-state`)).json()).toEqual([]);
    await confirmBox.getByRole('button', { name: 'Publish', exact: true }).click();
    const first = publish.getByTestId('publication').first();
    await expect(first).toContainText('Published', { timeout: 10_000 });
    await expect(first.getByRole('link', { name: 'Open in Google Drive' })).toHaveAttribute('href', /^https:\/\/drive\.google\.com\/file\/d\/file2\/view$/);
    type DriveFile = { id: string; name: string; mimeType: string; parents?: string[]; content?: string; appProperties?: Record<string, string> };
    let files = (await (await request.get(`${FIXTURE}/mock-google/drive-state`)).json()) as DriveFile[];
    expect(files.map((f) => [f.name, f.mimeType])).toEqual([
      ['Browser Agent research', 'application/vnd.google-apps.folder'],
      ['Page research.md', 'text/markdown'],
    ]);
    expect(files[1]!.parents).toEqual([files[0]!.id]);
    expect(files[1]!.content).toContain('> The researcher said: MOCKTOPIC is a placeholder topic.');

    // An upload whose reply is lost is never repeated: it waits for a check.
    await request.post(`${FIXTURE}/mock-google/drive-drop-next`, { data: {} });
    await publish.getByRole('button', { name: 'Publish to Google Drive…' }).click();
    await expect(confirmBox).toContainText('published 1 time(s) before');
    await confirmBox.getByLabel('Format').selectOption('doc');
    await expect(confirmBox).toContainText('Page research');
    await confirmBox.getByRole('button', { name: 'Publish', exact: true }).click();
    const second = publish.getByTestId('publication').nth(1);
    await expect(second).toContainText('Result unknown', { timeout: 40_000 });
    await expect(publish.getByRole('button', { name: 'Publish to Google Drive…' })).toBeDisabled();
    await second.getByRole('button', { name: 'Check Google Drive' }).click();
    await expect(second).toContainText('Published');
    files = (await (await request.get(`${FIXTURE}/mock-google/drive-state`)).json()) as DriveFile[];
    expect(files.filter((f) => f.mimeType === 'application/vnd.google-apps.document')).toHaveLength(1);
    const audit = await call<{ actionType: string; outcome: string; targetSummary?: string }[]>({ type: 'getAuditLog', limit: 20 });
    expect(audit.filter((e) => e.actionType === 'publish').map((e) => e.outcome).sort()).toEqual(['failure', 'success', 'success']);

    await panel.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(panel.getByText('No projects yet.')).toBeVisible();
  });
});
