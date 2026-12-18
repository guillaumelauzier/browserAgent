import { expect, FIXTURE, test } from './fixtures';

const SHEET_ID = 'e2eSheet00000000000000000001';

test.describe('tables and Google Sheets (real extension, mock Google API)', () => {
  test('CSV import, manual review with duplicate skipping, export', async ({ panel, send, openFixture }) => {
    const { page } = await openFixture('/index.html');
    await page.bringToFront();
    await panel.getByRole('tab', { name: 'Data' }).click();
    await panel.getByRole('tab', { name: 'CSV file' }).click();
    const csv = `Company,URL,Contact\nAcme,${FIXTURE}/contact.html,\nBeta,${FIXTURE}/results.html,\nAcme again,${FIXTURE}/contact.html/,\n`;
    await panel.getByLabel('CSV file').setInputFiles({ name: 'leads.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });

    await expect(panel.getByText('leads (local)')).toBeVisible();
    await panel.getByLabel('Role of Contact').selectOption('output');
    await panel.getByLabel('Duplicate column').selectOption({ label: 'B · URL' });
    await panel.getByText('Manual review', { exact: true }).click();
    await panel.getByRole('button', { name: 'Preview' }).click();
    await expect(panel.getByTestId('job-preview')).toContainText('2 row(s) to process');
    await expect(panel.getByTestId('job-preview')).toContainText('1 duplicate(s) skipped');
    await panel.getByRole('button', { name: 'Start job' }).click();

    // Row 2: the page is opened in the working tab; the user types the value.
    await expect(panel.getByTestId('manual-entry')).toContainText('Row 2');
    await expect(page).toHaveURL(`${FIXTURE}/contact.html`);
    await panel.getByTestId('manual-entry').getByLabel('Contact').fill('Ada Lovelace');
    await panel.getByRole('button', { name: 'Save & next' }).click();
    // Row 3: skipped.
    await expect(panel.getByTestId('manual-entry')).toContainText('Row 3');
    await expect(page).toHaveURL(`${FIXTURE}/results.html`);
    await panel.getByRole('button', { name: 'Skip row' }).click();
    await expect(panel.getByTestId('job-status')).toHaveText('Completed');

    const tables = await send<{ id: string }[]>({ type: 'tablesList' });
    if (!tables.ok) throw new Error('tablesList failed');
    const exported = await send<{ csv: string }>({ type: 'tableExport', id: tables.data[0]!.id });
    if (!exported.ok) throw new Error('export failed');
    expect(exported.data.csv.split('\r\n')).toEqual([
      'Company,URL,Contact,Agent status',
      `Acme,${FIXTURE}/contact.html,Ada Lovelace,done (manual)`,
      `Beta,${FIXTURE}/results.html,,skipped: by user`,
      `Acme again,${FIXTURE}/contact.html/,,skipped: duplicate of row 2`,
    ]);
  });

  test('Google Sheets: agent fills a column row by row after plan approval, keeping existing values', async ({ panel, send, openFixture, request }) => {
    await request.post(`${FIXTURE}/mock-google/reset`, {
      data: {
        [SHEET_ID]: {
          title: 'Leads Book',
          sheets: [
            { sheetId: 11, title: 'Notes', values: [['x']] },
            {
              sheetId: 22,
              title: 'Leads',
              values: [
                ['Name', 'url', 'Page title'],
                ['Contact page', `${FIXTURE}/contact.html`, ''],
                ['Results page', `${FIXTURE}/results.html`, 'Existing title'],
              ],
            },
          ],
        },
      },
    });
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model' } });
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'supervised' } });
    const { page } = await openFixture('/index.html');
    await page.bringToFront();

    await panel.getByRole('tab', { name: 'Data' }).click();
    await panel.getByRole('button', { name: 'Connect Google' }).click();
    await panel.getByLabel('Spreadsheet link').fill(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=22`);
    await panel.getByRole('button', { name: 'Open', exact: true }).click();
    await panel.getByLabel('Worksheet').selectOption({ label: 'Leads (1000 rows)' });

    await expect(panel.getByText('Leads Book › Leads')).toBeVisible();
    await panel.getByLabel('Role of Page title').selectOption('output');
    await panel.getByLabel('Variable for Page title').fill('title');
    await panel.getByLabel('Row instruction').fill('SHEETROW: open {{url}} and remember its page title as title');
    await panel.getByRole('button', { name: 'Start job' }).click();

    await expect(panel.getByTestId('job-plan-approval')).toBeVisible({ timeout: 15_000 });
    await panel.getByRole('button', { name: 'Approve & run rows' }).click();
    await expect(panel.getByTestId('job-status')).toHaveText('Completed', { timeout: 30_000 });
    await expect(panel.getByTestId('job-rows')).toContainText('done; kept existing Page title');

    const state = await (await request.get(`${FIXTURE}/mock-google/state`)).json();
    expect(state[SHEET_ID].sheets[1].values).toEqual([
      ['Name', 'url', 'Page title', 'Agent status'],
      ['Contact page', `${FIXTURE}/contact.html`, 'Fixture: Contact', 'done'],
      ['Results page', `${FIXTURE}/results.html`, 'Existing title', 'done; kept existing Page title'],
    ]);
    // Nothing was written to the other worksheet.
    expect(state[SHEET_ID].sheets[0].values).toEqual([['x']]);
  });
});
