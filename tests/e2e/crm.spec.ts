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
    // The header row is read and a mapping proposed for the owner to check; columns this sheet lacks stay unmapped.
    await expect(panel.getByTestId('crm-mapping-ok')).toBeVisible();
    await expect(panel.getByLabel('Column for LinkedIn profile')).toHaveValue('LinkedIn');
    await expect(panel.getByLabel('Column for Industry (ICP input)')).toHaveValue('');
    await panel.getByRole('button', { name: 'Use this worksheet' }).click();
    await expect(panel.getByText('Synthetic CRM')).toBeVisible();
    const configured = await send({ type: 'crmView' });
    expect(configured.ok && (configured.data as { config: { schema: unknown } }).config.schema).toEqual({ headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', email: 'Business email', phone: 'Business phone', website: 'Website', reviewStatus: 'Review status', lastVerified: 'Last verified', source: 'Source' } });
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
    // No outcome is preselected.
    await expect(review.getByRole('button', { name: 'Record outcome' })).toBeDisabled();
    await review.getByLabel('Review outcome').selectOption('contact_info_found');
    await review.getByRole('button', { name: 'Record outcome' }).click();
    await review.getByLabel('Business email').fill('ada@example.test');
    await review.getByRole('button', { name: 'Save details' }).click();
    await expect(review).toContainText('Record the processing basis');
    await review.getByLabel('Processing basis').selectOption('legitimate_interest');
    await review.getByRole('checkbox').evaluate((el) => (el as HTMLInputElement).click());
    await review.getByRole('button', { name: 'Save details' }).click();
    await expect(panel.getByTestId('crm-queue')).toContainText('details captured');
    // Reopening the contact shows the saved details, so a second save keeps them.
    await panel.getByRole('button', { name: /Bo Sample/ }).click();
    await panel.getByRole('button', { name: /Ada Example/ }).click();
    await expect(panel.getByTestId('crm-capture-prefilled')).toBeVisible();
    await expect(panel.getByTestId('crm-review').getByLabel('Business email')).toHaveValue('ada@example.test');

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

  test('mapping is checked when the worksheet is chosen, and "unavailable" needs a confirmation step', async ({ panel, send, request }) => {
    await request.post(`${FIXTURE}/mock-google/reset`, {
      data: {
        [SHEET_ID]: {
          title: 'Synthetic CRM',
          sheets: [
            { sheetId: 5, title: 'Notes', values: [['Anything'], ['x']] },
            {
              sheetId: 9,
              title: 'Contacts',
              values: [
                ['Synthetic export, do not edit'],
                ['CRM ID', 'Name', 'LinkedIn', 'Sector', 'Review status'],
                ['C-9', 'Cy Placeholder', 'https://www.linkedin.com/in/cy-placeholder-example', 'Fintech', ''],
              ],
            },
          ],
        },
      },
    });
    expect((await send({ type: 'googleConnect' })).ok).toBe(true);
    await panel.getByRole('tab', { name: 'CRM' }).click();
    // The worksheet in the link (#gid=9) is preselected.
    await panel.getByLabel('Spreadsheet link').fill(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=9`);
    await panel.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(panel.getByLabel('Worksheet', { exact: true })).toHaveValue('9');
    // Row 1 is not the header row here: no identity column can be mapped, so the worksheet cannot be used.
    await expect(panel.getByTestId('crm-mapping-problems')).toContainText('Map a CRM ID column or a LinkedIn profile column.');
    await expect(panel.getByRole('button', { name: 'Use this worksheet' })).toBeDisabled();
    // The owner edits the header row; the ICP input column is recognized and mapped.
    await panel.getByLabel('Header row').fill('2');
    await panel.getByRole('button', { name: 'Read headers' }).click();
    await expect(panel.getByTestId('crm-mapping-ok')).toBeVisible();
    await expect(panel.getByLabel('Column for Industry (ICP input)')).toHaveValue('Sector');
    await panel.getByRole('button', { name: 'Use this worksheet' }).click();
    await expect(panel.getByText('Synthetic CRM')).toBeVisible();
    await panel.getByRole('button', { name: 'Import from sheet' }).click();
    await expect(panel.getByTestId('crm-queue')).toContainText('Cy Placeholder');

    await panel.getByRole('button', { name: /Cy Placeholder/ }).click();
    const review = panel.getByTestId('crm-review');
    await review.getByLabel('Review outcome').selectOption('profile_unavailable');
    await review.getByRole('button', { name: 'Record outcome' }).click();
    const confirm = panel.getByTestId('crm-confirm-unavailable');
    await expect(confirm).toContainText('A login wall, rate limit, permission error or temporary error is not');
    // Cancelling records nothing.
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(panel.getByTestId('crm-queue')).toContainText('pending');
    // The request alone is refused without the confirmation.
    const direct = await send({ type: 'crmReview', contactId: 'crm:c-9', action: 'profile_unavailable' });
    expect(direct.ok).toBe(false);
    await review.getByLabel('Review outcome').selectOption('profile_unavailable');
    await review.getByRole('button', { name: 'Record outcome' }).click();
    await panel.getByTestId('crm-confirm-unavailable').getByRole('button', { name: 'Confirm: profile unavailable' }).click();
    await expect(panel.getByTestId('crm-queue')).toContainText('Profile unavailable (confirmed)');

    // A later login wall is only a note: the confirmed result and its text stay.
    await review.getByLabel('Review outcome').selectOption('login_wall');
    await review.getByRole('button', { name: 'Record outcome' }).click();
    await expect(panel.getByTestId('crm-last-attempt')).toContainText('Login wall');
    await expect(panel.getByTestId('crm-queue')).toContainText('Profile unavailable (confirmed)');
    await expect(panel.getByTestId('crm-queue')).not.toContainText('Not verified');
  });
});
