import { expect, FIXTURE, test } from './fixtures';

// Synthetic spreadsheet only; the mock Google API in tests/e2e/server.mjs. Not live certification.
const SHEET_ID = 'SYNTHETICwizardEXAMPLEsheet000000001';
const SHEETS = 'https://www.googleapis.com/auth/spreadsheets';
const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
const BOOK = {
  [SHEET_ID]: {
    title: 'Synthetic wizard test',
    sheets: [
      { sheetId: 1, title: 'Contacts', values: [['CRM ID', 'Name'], ['C-1', 'Ada Example']] },
      { sheetId: 2, title: 'Archive', values: [] },
    ],
  },
};

test.describe('Google setup wizard and diagnostics (real extension, mock Google API)', () => {
  test('happy path: explain, connect, verify scopes, read-only test sheet, disconnect with revoke outcome', async ({ panel, request }) => {
    await request.post(`${FIXTURE}/mock-google/reset`, { data: BOOK });
    await request.post(`${FIXTURE}/mock-google/tokeninfo-scopes`, { data: { scopes: [SHEETS] } });

    // The CRM tab shows the Google status and links to the wizard.
    await panel.getByRole('tab', { name: 'CRM' }).click();
    const status = panel.getByTestId('crm-google-status');
    await expect(status).toHaveAttribute('data-readiness', 'not_connected');
    await status.getByRole('button', { name: 'Set up Google' }).click();

    const wizard = panel.getByTestId('google-wizard');
    await expect(wizard.getByTestId('wizard-explain')).toContainText('never written to disk');
    await wizard.getByRole('button', { name: 'Continue' }).click();
    // Test build: sign-in is configured and the permission is held, so the wizard resumes at Connect.
    await wizard.getByTestId('wizard-connect').getByRole('button', { name: 'Connect Google' }).click();
    await wizard.getByTestId('wizard-verify').getByRole('button', { name: 'Check access' }).click();
    // Verification moved on to the optional test; the scope check passed.
    const test_ = wizard.getByTestId('wizard-test');
    await expect(test_).toBeVisible();
    await test_.getByLabel('Test spreadsheet link').fill(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`);
    await test_.getByRole('button', { name: 'Open read-only' }).click();
    const done = wizard.getByTestId('wizard-done');
    await expect(done).toContainText('spreadsheet access is verified');
    await expect(done.getByTestId('wizard-test-result')).toContainText('2 worksheet(s): Contacts, Archive');
    // Nothing was written.
    expect(await (await request.get(`${FIXTURE}/mock-google/state`)).json()).toEqual(BOOK);

    // Leaving the wizard keeps its progress.
    await panel.getByRole('tab', { name: 'CRM' }).click();
    await expect(panel.getByTestId('crm-google-status')).toHaveAttribute('data-readiness', 'connected');
    await expect(panel.getByTestId('crm-google-status').getByRole('button', { name: 'Set up Google' })).toHaveCount(0);

    await panel.getByRole('tab', { name: 'Settings' }).click();
    await panel.getByRole('button', { name: 'Connect Google (step by step)' }).click();
    // Explanation already acknowledged and the test spreadsheet done: resume at verification of this session.
    await panel.getByTestId('wizard-verify').getByRole('button', { name: 'Check access' }).click();
    await expect(panel.getByTestId('wizard-done')).toBeVisible();
    await panel.getByTestId('wizard-done').getByRole('button', { name: 'Disconnect' }).click();
    await expect(panel.getByTestId('wizard-revoke')).toHaveAttribute('data-outcome', 'revoked');
    await expect(panel.getByTestId('wizard-connect')).toBeVisible();
  });

  test('missing scope: verification names the missing access with a fixed message', async ({ panel, send, request }) => {
    await request.post(`${FIXTURE}/mock-google/tokeninfo-scopes`, { data: { scopes: [DRIVE_FILE] } });
    try {
      expect((await send({ type: 'googleConnect' })).ok).toBe(true);
      await panel.getByRole('tab', { name: 'Settings' }).click();
      await panel.getByRole('button', { name: 'Connect Google (step by step)' }).click();
      await panel.getByRole('button', { name: 'Continue' }).click();
      await panel.getByTestId('wizard-verify').getByRole('button', { name: 'Check access' }).click();
      const err = panel.getByTestId('wizard-error');
      await expect(err).toHaveAttribute('data-kind', 'scope_insufficient');
      await expect(err).toContainText('Missing scope');
      await expect(panel.getByTestId('wizard-scopes').locator('tr[data-scope-missing="true"]')).toContainText('Google Sheets');
      await expect(panel.getByTestId('wizard-verify')).toBeVisible();
      // The background drops e-mail, audience and user ID from Google's reply.
      const v = await send<Record<string, unknown>>({ type: 'googleVerify' });
      expect(v.ok && JSON.stringify(v.data)).not.toMatch(/example\.test|Synthetic0000|e2e-token/);
    } finally {
      await request.post(`${FIXTURE}/mock-google/tokeninfo-scopes`, { data: { scopes: [SHEETS] } });
    }
  });

  test('diagnostics: read-only checklist, run checks and a redacted report', async ({ panel, send, request, context }) => {
    await request.post(`${FIXTURE}/mock-google/tokeninfo-scopes`, { data: { scopes: [SHEETS] } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await panel.getByRole('tab', { name: 'Settings' }).click();
    await panel.getByRole('button', { name: 'Open diagnostics' }).click();
    const list = panel.getByTestId('diagnostics-list');
    await expect(list.locator('li')).toHaveCount(9);
    // The build-info module (#159) compiles the commit and date in, so build identity is Ready.
    await expect(panel.getByTestId('diag-build')).toHaveAttribute('data-status', 'ready');
    await expect(panel.getByTestId('diag-build')).toContainText(/commit [0-9a-f]{12}/);
    await expect(panel.getByTestId('diag-google')).toHaveAttribute('data-status', 'needs_action');
    await expect(panel.getByTestId('diag-crmSheet')).toHaveAttribute('data-status', 'not_configured');
    await expect(panel.getByTestId('diag-guards')).toHaveAttribute('data-status', 'ready');
    await expect(panel.getByTestId('diag-storage')).toHaveAttribute('data-status', 'ready');

    expect((await send({ type: 'googleConnect' })).ok).toBe(true);
    await panel.getByRole('button', { name: 'Run checks' }).click();
    await expect(panel.getByTestId('diag-google')).toHaveAttribute('data-status', 'ready');
    await expect(panel.getByTestId('diag-scopes')).toHaveAttribute('data-status', 'ready');

    await panel.getByRole('button', { name: 'Copy redacted report' }).click();
    await expect(panel.getByText('Redacted report copied.')).toBeVisible();
    const text = await panel.evaluate(() => navigator.clipboard.readText());
    expect(text).toContain('Browser Agent integration diagnostics (redacted)');
    expect(text).toContain('- Google access scopes: Ready (required scopes granted; no excess scope)');
    expect(text).not.toMatch(/https?:|@|e2e-token|chrome-extension|127\.0\.0\.1/);
  });
});
