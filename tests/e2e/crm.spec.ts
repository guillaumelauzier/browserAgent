import { expect, FIXTURE, test } from './fixtures';

// Synthetic IDs and profiles only.
const SHEET_ID = 'SYNTHETICcrmEXAMPLEsheet0000000001';
const GREY = { red: 0xe0 / 255, green: 0xe0 / 255, blue: 0xe0 / 255 };
const RED = { red: 0xf4 / 255, green: 0xcc / 255, blue: 0xcc / 255 };

type Captures = { captures: { contactId: string; fields: Record<string, string> }[] };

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

    // A saved field the owner empties is removed on the next save (#76 P7); the others are kept.
    const savedFields = async () => {
      const v = await send<Captures>({ type: 'crmView' });
      return v.ok ? v.data.captures.find((c) => c.contactId === 'crm:c-1')?.fields : undefined;
    };
    const again = panel.getByTestId('crm-review');
    await again.getByLabel('Website').fill('https://www.example.test');
    await again.getByRole('checkbox').evaluate((el) => (el as HTMLInputElement).click());
    await again.getByRole('button', { name: 'Save details' }).click();
    await expect.poll(savedFields).toEqual({ email: 'ada@example.test', website: expect.stringContaining('example.test') });
    await expect(panel.getByTestId('crm-capture-prefilled')).toContainText('a box you empty is removed');
    await again.getByLabel('Website').fill('');
    await again.getByRole('button', { name: 'Save details' }).click();
    await expect.poll(savedFields).toEqual({ email: 'ada@example.test' });
    await again.getByText('Capture history', { exact: true }).click();
    const history = again.locator('details').filter({ hasText: 'Capture history' });
    await expect(history.getByText(/Removed Website/)).toBeVisible();
    await expect(history.getByText(/Saved Website/)).toBeVisible();
    await expect(history).not.toContainText('www.example.test');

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

    // An approved sync with review colours writes red on the profile and status cells, in both colour fields.
    await panel.getByRole('button', { name: 'Preview changes' }).click();
    await expect(panel.getByTestId('crm-sync-status')).toHaveText('awaiting approval');
    for (const box of await panel.getByTestId('crm-sync').getByRole('checkbox').all()) if (!(await box.isChecked())) await box.evaluate((el) => (el as HTMLInputElement).click());
    await panel.getByRole('button', { name: 'Approve & write' }).click();
    await expect(panel.getByTestId('crm-sync-status')).toHaveText('completed', { timeout: 15_000 });
    const state = await (await request.get(`${FIXTURE}/mock-google/state`)).json();
    const contacts = state[SHEET_ID].sheets[1];
    expect(contacts.formats).toEqual({ '3,3': RED, '3,5': RED });
    const sent = (await (await request.get(`${FIXTURE}/mock-google/format-requests`)).json()) as { range: { sheetId: number; startRowIndex: number; startColumnIndex: number }; cell: { userEnteredFormat: { backgroundColor?: unknown; backgroundColorStyle?: { rgbColor?: unknown } } }; fields: string }[];
    expect(sent).toHaveLength(2);
    for (const rc of sent) {
      expect(rc.range).toMatchObject({ sheetId: 9, startRowIndex: 2 });
      expect(rc.fields).toBe('userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle');
      expect(rc.cell.userEnteredFormat.backgroundColor).toEqual(RED);
      expect(rc.cell.userEnteredFormat.backgroundColorStyle?.rgbColor).toEqual(RED);
    }
    expect(sent.map((rc) => rc.range.startColumnIndex).sort()).toEqual([2, 4]);
  });

  test('a sync keeps running when the panel is reopened: polling resumes, Pause works, a paused sync can be discarded', async ({ panel, send, request }) => {
    const rows = [1, 2, 3, 4].map((n) => [`C-${n}`, `Synthetic Person ${n}`, `https://www.linkedin.com/in/synthetic-person-${n}-example`, '']);
    await request.post(`${FIXTURE}/mock-google/reset`, {
      data: { [SHEET_ID]: { title: 'Synthetic CRM', sheets: [{ sheetId: 5, title: 'Contacts', values: [['CRM ID', 'Name', 'LinkedIn', 'Review status'], ...rows] }] } },
    });
    expect((await send({ type: 'googleConnect' })).ok).toBe(true);
    await panel.getByRole('tab', { name: 'CRM' }).click();
    await panel.getByLabel('Spreadsheet link').fill(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`);
    await panel.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(panel.getByTestId('crm-mapping-ok')).toBeVisible();
    // Editing the link drops the worksheet chosen for the previous one.
    await panel.getByLabel('Spreadsheet link').fill(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=5`);
    await expect(panel.getByLabel('Worksheet', { exact: true })).toHaveCount(0);
    await expect(panel.getByTestId('crm-mapping')).toHaveCount(0);
    await panel.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(panel.getByLabel('Worksheet', { exact: true })).toHaveValue('5');
    await panel.getByRole('button', { name: 'Use this worksheet' }).click();
    await expect(panel.getByText('Synthetic CRM')).toBeVisible();
    // One row per batch, and each write takes a while, so the run can be paused between batches.
    expect((await send({ type: 'crmConfigure', batchRows: 1 })).ok).toBe(true);
    expect((await send({ type: 'crmImport' })).ok).toBe(true);
    for (const n of [1, 2, 3, 4]) expect((await send({ type: 'crmReview', contactId: `crm:c-${n}`, action: 'no_contact_info' })).ok).toBe(true);
    await request.post(`${FIXTURE}/mock-google/write-delay`, { data: { ms: 2500 } });

    await panel.reload();
    await panel.getByRole('tab', { name: 'CRM' }).click();
    await panel.getByRole('button', { name: 'Preview changes' }).click();
    await expect(panel.getByTestId('crm-sync-status')).toHaveText('awaiting approval');
    for (const box of await panel.getByTestId('crm-sync').getByRole('checkbox').all()) if (!(await box.isChecked())) await box.evaluate((el) => (el as HTMLInputElement).click());
    await panel.getByRole('button', { name: 'Approve & write' }).click();
    await expect(panel.getByTestId('crm-sync-status')).toHaveText('running');
    await expect(panel.getByRole('button', { name: 'Preview changes' })).toBeDisabled();
    await expect(panel.getByRole('button', { name: 'Delete all CRM data' })).toBeDisabled();

    // The owner closes and reopens the panel mid-run: the running sync is followed again.
    await panel.reload();
    await panel.getByRole('tab', { name: 'CRM' }).click();
    await expect(panel.getByTestId('crm-sync-status')).toHaveText('running');
    await expect(panel.getByRole('button', { name: 'Preview changes' })).toBeDisabled();
    await panel.getByRole('button', { name: 'Pause', exact: true }).click();
    // Only polling can show this: the pause takes effect in the background, after the current batch.
    await expect(panel.getByTestId('crm-sync-status')).toHaveText('paused', { timeout: 15_000 });
    await expect(panel.getByRole('button', { name: 'Preview changes' })).toBeEnabled();
    await expect(panel.getByRole('button', { name: 'Delete all CRM data' })).toBeEnabled();
    const written = async () => {
      const st = await (await request.get(`${FIXTURE}/mock-google/state`)).json();
      return (st[SHEET_ID].sheets[0].values as string[][]).slice(1).filter((r) => r[3]).length;
    };
    const before = await written();
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(4);

    // A paused sync can be discarded: rows already written stay, nothing else is written.
    await panel.getByTestId('crm-sync').getByRole('button', { name: 'Discard' }).click();
    await expect(panel.getByTestId('crm-sync-status')).toHaveText('cancelled');
    await expect(panel.getByRole('button', { name: 'Resume' })).toHaveCount(0);
    expect(await written()).toBe(before);
  });
});

// Exercise the installed extension in a disposable context. Never contact
// the provider. Only the existing loopback test permission is needed.
test.describe('Selected CRM rows through the extension', () => {
  test('the owner can preview and approve a bounded synthetic review', async ({ panel, send, request }) => {
    const profiles = Array.from({ length: 17 }, (_, i) => ({
      url: 'https://www.linkedin.com/in/synthetic-review-' + i,
      email: [4, 7, 12].includes(i) ? '' : 'example' + i + '@example.test',
      phone: [3, 7, 15].includes(i) ? '+1 202 555 0100' : '',
    }));
    await request.post(FIXTURE + '/mock-crm/reset');
    const visits = async (): Promise<number[]> => (await request.get(FIXTURE + '/mock-crm/visits')).json();
    const projects = [0, 1].map(offset => {
      const prefix = offset ? [''] : [];
      return { sheetId: 6 + offset, title: 'Project ' + offset, values: [
        [...prefix, 'Source row', 'First Name', 'Last Name', 'URL', 'Company', 'Position', 'ICP fit', 'Evidence', 'Follow-up', 'Reviewed'],
        ...profiles.map((p, i) => [...prefix, String(i + 2), '', '', p.url, '', '',
          [6, 12, offset].includes(i) ? 'Strong candidate' : 'Review', '', '', 'Yes']),
      ] };
    });
    const values = [['URL', 'Email Address', 'Phone'], ...profiles.map(p => [p.url, '', ''])];
    await request.post(`${FIXTURE}/mock-google/reset`, {
      data: { [SHEET_ID]: { title: 'Synthetic CRM', sheets: [{ sheetId: 5, title: 'Contacts', values }, ...projects] } },
    });
    expect((await send({ type: 'googleConnect' })).ok).toBe(true);
    expect((await send({ type: 'crmConfigure', sheet: { url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`, sheetId: 5 },
      schema: { headerRow: 1, columns: { profileUrl: 'URL', email: 'Email Address', phone: 'Phone' } } })).ok).toBe(true);
    await panel.getByRole('tab', { name: 'CRM' }).click();
    await panel.getByRole('button', { name: 'Import from sheet' }).click();
    await panel.getByLabel('Worksheet rows', { exact: true }).fill('2-18');
    await panel.getByLabel('Project worksheets (optional)', { exact: true }).fill('Project 0, Project 1');
    await panel.getByLabel('Processing basis for this review').selectOption('consent');
    const preview = panel.getByRole('button', { name: 'Read and preview' });
    await expect(preview).toBeDisabled();
    expect(await visits()).toEqual([]);
    await panel.getByLabel(/I authorize reading Contact info/).evaluate(el => (el as HTMLInputElement).click());
    const started = Date.now();
    await preview.click();
    // Fail immediately on a rejected preview. Emit only bounded diagnostics
    // from this intercepted synthetic run, never card contents or URLs.
    const status = panel.getByTestId('crm-sync-status');
    const alert = panel.getByTestId('crm-page').getByRole('alert');
    try {
      await expect(status.or(alert).first()).toBeVisible({ timeout: 35_000 });
      await expect(status).toHaveText('awaiting approval', { timeout: 1000 });
    } catch (error) {
      const message = await alert.first().textContent({ timeout: 500 }).catch(() => '') ?? '';
      const reason = ['Site access', 'authorization', 'Contact info', 'invalid contact', 'Selected rows',
        'conflicting values', 'project names', 'permission', 'Background'].find(s => message.includes(s));
      console.log('Synthetic CRM preview stopped', { visits: (await visits()).length, reason: reason ?? (message ? 'other' : 'timeout') });
      throw error;
    }
    expect((await visits()).sort((a, b) => a - b)).toEqual(profiles.map((_, i) => i));
    const read = async () => (await (await request.get(`${FIXTURE}/mock-google/state`)).json())[SHEET_ID].sheets[0];
    expect((await read()).values).toEqual(values);
    await panel.getByRole('button', { name: 'Select all empty field fills' }).click();
    await panel.getByRole('button', { name: 'Approve & write' }).click();
    await expect(panel.getByTestId('crm-sync-status')).toHaveText('completed', { timeout: 15_000 });
    const sheet = await read();
    const formats: Record<string, typeof GREY> = {};
    profiles.forEach((p, i) => {
      expect(sheet.values[i + 1]).toEqual([p.url, p.email, p.phone]);
      if (!p.email) formats[`${i + 2},2`] = GREY;
      if (!p.phone) formats[`${i + 2},3`] = GREY;
    });
    expect(sheet.formats).toEqual(formats);
    const result = (await (await request.get(`${FIXTURE}/mock-google/state`)).json())[SHEET_ID].sheets;
    for (const [offset, project] of projects.entries()) {
      const out = result[offset + 1];
      expect(out.values[0]).toEqual([...project.values[0]!, 'Email Address', 'Phone']);
      expect(out.values).toHaveLength(18);
      const grey: Record<string, typeof GREY> = {};
      profiles.forEach((p, i) => {
        const prior = project.values[i + 1]!;
        const routed = [6, 12, offset].includes(i);
        expect(out.values[i + 1]).toEqual(routed && p.email ? [...prior, p.email] : prior);
        if (routed && !p.email) grey[`${i + 2},${11 + offset}`] = GREY;
        if (routed && !p.phone) grey[`${i + 2},${12 + offset}`] = GREY;
      });
      expect(out.formats).toEqual(grey);
    }
    console.log('Synthetic CRM panel run, 17 profiles, source and project readback (ms)', Date.now() - started);
  });

  test('per-project ICP: refused wording, explained fit and an owner assessment that stays (#339)', async ({ panel, send, request }) => {
    await request.post(`${FIXTURE}/mock-google/reset`, {
      data: { [SHEET_ID]: { title: 'Synthetic CRM', sheets: [{ sheetId: 5, title: 'Contacts', values: [['CRM ID', 'Name', 'Role', 'Needs'], ['C-1', 'Ada Example', 'CFO', 'Payroll']] }] } },
    });
    expect((await send({ type: 'googleConnect' })).ok).toBe(true);
    await panel.getByRole('tab', { name: 'CRM' }).click();
    await panel.getByLabel('Spreadsheet link').fill(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`);
    await panel.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(panel.getByLabel('Column for Professional needs (ICP input)')).toHaveValue('Needs');
    await panel.getByRole('button', { name: 'Use this worksheet' }).click();
    await panel.getByText('Mapping, ICP segments and retention').click();
    const rules = (keyword: string) => JSON.stringify({ version: 2, segments: [], projects: [{ id: 'invoices', label: 'Invoices', include: [{ attribute: 'role', match: { anyOf: ['cfo'] } }, { attribute: 'needs', match: { anyOf: [keyword] } }] }] });
    const box = panel.getByLabel('ICP segments and projects (JSON)');
    await box.fill(rules('class of 1998'));
    await panel.getByRole('button', { name: 'Save settings' }).click();
    await expect(panel.getByText(/stand-in for a sensitive trait/)).toBeVisible();
    await box.fill(rules('invoice automation'));
    await panel.getByRole('button', { name: 'Save settings' }).click();
    await expect(panel.getByText(/stand-in for a sensitive trait/)).toHaveCount(0);

    await panel.getByRole('button', { name: 'Import from sheet' }).click();
    await panel.getByRole('button', { name: /Ada Example/ }).click();
    const fits = panel.getByTestId('crm-fits');
    await fits.getByText('ICP fit').click();
    await expect(fits).toContainText('Invoices: weak (50%) — matched role contains "cfo" — not matched needs');
    await expect(fits).toContainText('Evidence: sheet:role, sheet:needs.');
    await fits.getByLabel('Your assessment for Invoices').selectOption('match');
    await expect(fits).toContainText('Invoices: match — reviewed by owner, rules say weak');
    await panel.getByRole('button', { name: 'Import from sheet' }).click();
    await expect(fits).toContainText('Invoices: match — reviewed by owner, rules say weak');
  });
});

test('marketing panel aggregates owner-reviewed professional records locally', async ({ panel, send, request, context }) => {
  const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`;
  await request.post(`${FIXTURE}/mock-google/reset`, { data: {
    [SHEET_ID]: { title: 'Synthetic market evidence', sheets: [{ sheetId: 5, title: 'Contacts', values: [
      ['CRM ID', 'Role'],
      ...Array.from({ length: 40 }, (_, i) => [`SYN-${i}`, i < 20 ? 'Platform Engineer' : 'Stage Designer']),
    ] }] },
  } });
  expect((await send({ type: 'googleConnect' })).ok).toBe(true);
  expect((await send({
    type: 'crmConfigure', sheet: { url, sheetId: 5 }, schema: { headerRow: 1, columns: { crmId: 'CRM ID', role: 'Role' } },
    taxonomy: { version: 2, segments: [], projects: [
      { id: 'technical', label: 'Technical', include: [{ attribute: 'role', match: { anyOf: ['Engineer'] } }] },
      { id: 'design', label: 'Design', include: [{ attribute: 'role', match: { anyOf: ['Designer'] } }] },
    ] },
  })).ok).toBe(true);
  expect((await send({ type: 'crmImport' })).ok).toBe(true);
  for (let i = 0; i < 40; i++) expect((await send({ type: 'crmReview', contactId: `crm:syn-${i}`, action: 'contact_info_found' })).ok).toBe(true);
  const external: string[] = [];
  context.on('request', (r) => { if (!r.url().startsWith('chrome-extension://')) external.push(r.url()); });
  await panel.getByRole('tab', { name: 'CRM' }).click();
  await panel.getByRole('button', { name: 'Build marketing report' }).click();
  await expect(panel.getByText('Engineer · high confidence')).toBeVisible();
  await expect(panel.getByText('Designer · high confidence')).toBeVisible();
  expect(external).toEqual([]);
});
