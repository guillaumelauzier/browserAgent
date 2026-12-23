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

  test('job sources: the card names the manual path and checks a pasted vacancy', async ({ panel }) => {
    await panel.getByRole('tab', { name: 'Data' }).click();
    await panel.getByText('What each job site allows').click();
    await panel.getByLabel('Source', { exact: true }).selectOption({ label: 'UAE · Bayt' });
    await expect(panel.locator('[data-action="submit_application"]')).toContainText('submit the application yourself');
    await panel.getByLabel('Paste a vacancy').fill('Cook\nEmployer: Example Co');
    await panel.getByRole('button', { name: 'Check text' }).click();
    await expect(panel.getByText('1 vacancy read. Not saved.')).toBeVisible();
  });

  test('LinkedIn rows are manual-only: the job shows a link and never opens LinkedIn', async ({ panel, send, openFixture, context }) => {
    // Any request to LinkedIn (navigation, tab, fetch) is recorded and aborted: nothing may reach it.
    const linkedInRequests: string[] = [];
    await context.route(/linkedin\.com/i, (route) => {
      linkedInRequests.push(route.request().url());
      return route.abort();
    });
    const PROFILE = 'https://www.linkedin.com/in/synthetic-example-0000';
    const { page } = await openFixture('/index.html');
    await page.bringToFront();
    const pagesBefore = context.pages().length;
    await panel.getByRole('tab', { name: 'Data' }).click();
    await panel.getByRole('tab', { name: 'CSV file' }).click();
    const csv = `Company,URL,Contact\nSynthetic Co,${PROFILE},\nExample Co,${FIXTURE}/contact.html,\n`;
    await panel.getByLabel('CSV file').setInputFiles({ name: 'li-leads.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });

    await expect(panel.getByText('li-leads (local)')).toBeVisible();
    await panel.getByLabel('Role of Contact').selectOption('output');
    await panel.getByText('Manual review', { exact: true }).click();
    await panel.getByRole('button', { name: 'Preview' }).click();
    await expect(panel.getByTestId('job-preview')).toContainText('1 LinkedIn row(s) for manual entry');
    await panel.getByRole('button', { name: 'Start job' }).click();

    // Row 2 (LinkedIn): the job waits with a plain link; the working tab stays where it was.
    const entry = panel.getByTestId('manual-entry');
    await expect(entry).toContainText('Row 2');
    await expect(entry).toContainText('LinkedIn is manual-only');
    const link = entry.getByTestId('manual-profile-link');
    await expect(link).toHaveAttribute('href', PROFILE);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await panel.waitForTimeout(500);
    await expect(page).toHaveURL(`${FIXTURE}/index.html`);
    expect(context.pages().length).toBe(pagesBefore);
    expect(linkedInRequests).toEqual([]);
    await entry.getByLabel('Contact').fill('Synthetic Person');
    await panel.getByRole('button', { name: 'Save & next' }).click();

    // Row 3 (not LinkedIn): today's behaviour, the page is opened in the working tab.
    await expect(entry).toContainText('Row 3');
    await expect(entry.getByTestId('manual-profile-link')).toHaveCount(0);
    await expect(page).toHaveURL(`${FIXTURE}/contact.html`);
    await panel.getByRole('button', { name: 'Skip row' }).click();
    await expect(panel.getByTestId('job-status')).toHaveText('Completed');
    expect(linkedInRequests).toEqual([]);

    const tables = await send<{ id: string; name: string }[]>({ type: 'tablesList' });
    if (!tables.ok) throw new Error('tablesList failed');
    const id = tables.data.find((t) => t.name === 'li-leads')?.id ?? tables.data[0]!.id;
    const exported = await send<{ csv: string }>({ type: 'tableExport', id });
    if (!exported.ok) throw new Error('export failed');
    expect(exported.data.csv.split('\r\n')).toEqual([
      'Company,URL,Contact,Agent status',
      `Synthetic Co,${PROFILE},Synthetic Person,done (manual)`,
      `Example Co,${FIXTURE}/contact.html,,skipped: by user`,
    ]);
  });

  test('PERF-12: rows after the first repeat its steps without the model, each with its own value', async ({ panel, send, openFixture }) => {
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model' } });
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'supervised' } });
    const { page } = await openFixture('/index.html');
    const searched: string[] = [];
    page.on('framenavigated', (f) => {
      const u = new URL(f.url());
      if (f === page.mainFrame() && u.pathname === '/results.html') searched.push(u.searchParams.get('q') ?? '');
    });
    await page.bringToFront();
    await panel.getByRole('tab', { name: 'Data' }).click();
    await panel.getByRole('tab', { name: 'CSV file' }).click();
    await panel.getByLabel('CSV file').setInputFiles({ name: 'topics.csv', mimeType: 'text/csv', buffer: Buffer.from('Topic\nalpha topic\nbeta topic\ngamma topic\n') });
    await expect(panel.getByText('topics (local)')).toBeVisible();
    await panel.getByLabel('Variable for Topic').fill('q');
    await panel.getByLabel('Row instruction').fill('REPEATROW: search this page for {{q}}');
    const toggle = panel.getByLabel(/Repeat the first row’s steps without AI/);
    await expect(toggle).not.toBeChecked();
    await panel.getByText('Repeat the first row’s steps without AI').click();
    await expect(toggle).toBeChecked();
    await panel.getByRole('button', { name: 'Start job' }).click();
    await expect(panel.getByTestId('job-plan-approval')).toBeVisible({ timeout: 15_000 });
    await panel.getByRole('button', { name: 'Approve & run rows' }).click();
    // Submitting a form asks each time, also when the steps are repeated.
    for (const n of [1, 2, 3]) {
      await panel.getByRole('button', { name: 'Approve', exact: true }).click({ timeout: 20_000 });
      await expect.poll(() => searched.length, { timeout: 15_000 }).toBe(n);
    }
    await expect(panel.getByTestId('job-status')).toHaveText('Completed', { timeout: 20_000 });
    expect(searched).toEqual(['alpha topic', 'beta topic', 'gamma topic']);
    const tasks = await send<{ id: string }[]>({ type: 'listTasks' });
    if (!tasks.ok) throw new Error('listTasks failed');
    expect(tasks.data).toHaveLength(1); // one agent task: the first row
  });

  test('PERF-12: rows that open an address from the table repeat the steps on their own page', async ({ panel, send, openFixture }) => {
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model' } });
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'supervised' } });
    const { page } = await openFixture('/index.html');
    const searched: string[] = [];
    const opened: string[] = [];
    page.on('framenavigated', (f) => {
      const u = new URL(f.url());
      if (f === page.mainFrame() && u.pathname === '/index.html') opened.push(u.search);
      if (f === page.mainFrame() && u.pathname === '/results.html') searched.push(u.searchParams.get('q') ?? '');
    });
    await page.bringToFront();
    await panel.getByRole('tab', { name: 'Data' }).click();
    await panel.getByRole('tab', { name: 'CSV file' }).click();
    await panel.getByLabel('CSV file').setInputFiles({ name: 'topics.csv', mimeType: 'text/csv', buffer: Buffer.from(`Page,Topic\n${['alpha', 'beta', 'gamma'].map((t) => `${FIXTURE}/index.html?row=${t},${t} topic\n`).join('')}`) });
    await expect(panel.getByText('topics (local)')).toBeVisible();
    await panel.getByLabel('Variable for Page').fill('page');
    await panel.getByLabel('Variable for Topic').fill('q');
    await panel.getByLabel('Row instruction').fill('REPEATROW: open {{page}} and search it for {{q}}');
    await panel.getByText('Repeat the first row’s steps without AI').click();
    await panel.getByRole('button', { name: 'Start job' }).click();
    await expect(panel.getByTestId('job-plan-approval')).toBeVisible({ timeout: 15_000 });
    await panel.getByRole('button', { name: 'Approve & run rows' }).click();
    // Submitting a form asks each time, also when the steps are repeated.
    for (const n of [1, 2, 3]) {
      await panel.getByRole('button', { name: 'Approve', exact: true }).click({ timeout: 20_000 });
      await expect.poll(() => searched.length, { timeout: 15_000 }).toBe(n);
    }
    await expect(panel.getByTestId('job-status')).toHaveText('Completed', { timeout: 20_000 });
    expect(searched).toEqual(['alpha topic', 'beta topic', 'gamma topic']);
    expect(opened).toEqual(['?row=alpha', '?row=beta', '?row=gamma']);
    const tasks = await send<{ id: string }[]>({ type: 'listTasks' });
    if (!tasks.ok) throw new Error('listTasks failed');
    expect(tasks.data).toHaveLength(1); // one agent task: the first row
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
