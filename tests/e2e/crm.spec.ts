import { expect, FIXTURE, test } from './fixtures';

// Synthetic IDs and profiles only.
const SHEET_ID = 'SYNTHETICcrmEXAMPLEsheet0000000001';
const GREY = { red: 0xe0 / 255, green: 0xe0 / 255, blue: 0xe0 / 255 };

test.describe('CRM enrichment (real extension, mock Google API)', () => {
  test('import with hyperlink cells, manual review and capture, preview, approve, verified write and formatting', async ({ panel, send, request }) => {
    await request.post(`${FIXTURE}/mock-google/reset`, {
      data: {
        [SHEET_ID]: {
          title: 'Synthetic CRM',
          sheets: [
            {
              sheetId: 5,
              title: 'Contacts',
              values: [
                ['CRM ID', 'Name', 'LinkedIn', 'Business email', 'Business phone', 'Website', 'Review status', 'Last verified', 'Source'],
                ['C-1', 'Ada Example', 'Ada Example', '', '', '', '', '', ''],
                ['C-2', 'Bo Sample', 'https://www.linkedin.com/in/bo-sample-example?trk=x', '', '', '', '', '', ''],
              ],
              links: { '2,3': 'https://linkedin.com/in/Ada-Example-SYNTHETIC/' },
            },
          ],
        },
      },
    });
    const connected = await send({ type: 'googleConnect' });
    expect(connected.ok).toBe(true);

    await panel.getByRole('tab', { name: 'CRM' }).click();
    await panel.getByLabel('Spreadsheet link').fill(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`);
    await panel.getByRole('button', { name: 'Open', exact: true }).click();
    await panel.getByRole('button', { name: 'Use this worksheet' }).click();
    await expect(panel.getByText('Synthetic CRM')).toBeVisible();
    await send({ type: 'crmConfigure', schema: { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', email: 'Business email', phone: 'Business phone', website: 'Website', reviewStatus: 'Review status', lastVerified: 'Last verified', source: 'Source' } } });
    await panel.getByRole('button', { name: 'Import from sheet' }).click();
    await expect(panel.getByTestId('crm-queue')).toContainText('Ada Example');

    // "Open profile" is a plain owner-clicked link to the normalized profile (not clicked here: no network).
    const links = panel.getByRole('link', { name: 'Open profile' });
    await expect(links.first()).toHaveAttribute('href', 'https://www.linkedin.com/in/ada-example-synthetic');
    await expect(links.first()).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(links.first()).toHaveAttribute('target', '_blank');

    // Ada: contact info found, typed by the owner.
    await panel.getByRole('button', { name: /Ada Example/ }).click();
    const review = panel.getByTestId('crm-review');
    await review.getByLabel('Review outcome').selectOption('contact_info_found');
    await review.getByRole('button', { name: 'Record outcome' }).click();
    await review.getByLabel('Business email').fill('ada@example.test');
    await review.getByRole('button', { name: 'Save details' }).click();
    await expect(review).toContainText('Record the processing basis');
    await review.getByLabel('Processing basis').selectOption('legitimate_interest');
    await review.getByRole('checkbox').evaluate((el) => (el as HTMLInputElement).click());
    await review.getByRole('button', { name: 'Save details' }).click();
    await expect(panel.getByTestId('crm-queue')).toContainText('details captured');

    // Bo: owner confirmed no contact info is available.
    await panel.getByRole('button', { name: /Bo Sample/ }).click();
    await panel.getByTestId('crm-review').getByLabel('Review outcome').selectOption('no_contact_info');
    await panel.getByTestId('crm-review').getByRole('button', { name: 'Record outcome' }).click();

    // Dry run: nothing written yet.
    await panel.getByRole('button', { name: 'Preview changes' }).click();
    await expect(panel.getByTestId('crm-sync-status')).toHaveText('awaiting approval');
    let state = await (await request.get(`${FIXTURE}/mock-google/state`)).json();
    expect(state[SHEET_ID].sheets[0].values[1]).toEqual(['C-1', 'Ada Example', 'Ada Example', '', '', '', '', '', '']);

    for (const box of await panel.getByTestId('crm-sync').getByRole('checkbox').all()) if (!(await box.isChecked())) await box.evaluate((el) => (el as HTMLInputElement).click());
    await panel.getByRole('button', { name: 'Approve & write' }).click();
    await expect(panel.getByTestId('crm-sync-status')).toHaveText('completed', { timeout: 15_000 });
    await expect(panel.getByTestId('crm-sync')).toContainText('2 verified');

    state = await (await request.get(`${FIXTURE}/mock-google/state`)).json();
    const sheet = state[SHEET_ID].sheets[0];
    expect(sheet.values[1].slice(3, 7)).toEqual(['ada@example.test', '', '', 'Reviewed: contact info recorded']);
    expect(sheet.values[2][6]).toBe('Reviewed: no contact info available');
    // Grey only on Bo's empty contact-info cells; nothing coloured for Ada.
    expect(sheet.formats).toEqual({ '3,4': GREY, '3,5': GREY, '3,6': GREY });
  });
});
