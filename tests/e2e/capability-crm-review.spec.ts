import { expect, FIXTURE, test } from './fixtures';

const SHEET_ID = 'SYNTHETICcrmEXAMPLEsheet0000000001';
const PROFILE = 'https://www.linkedin.com/in/synthetic-run-panel';

/** CRM review started from the run panel (#370): real Chromium, a synthetic worksheet, no live Google account. */
test('a CRM review from the run panel prepares changes, opens no page, and writes only after approval in the CRM', async ({ panel, send, request, context }) => {
  const saved = await send({
    type: 'projectSave', active: true,
    config: {
      name: 'Synthetic site', roles: [], icp: [], worksheets: [], limits: { maxPages: 6, maxActions: 20, maxMinutes: 5, maxModelCalls: 0 },
      environments: [{ id: 'test', label: 'Test', kind: 'test', sites: [{ origin: FIXTURE }], excludedPaths: [], allow: ['observe', 'navigate'] }],
    },
  });
  expect(saved.ok).toBe(true);
  const values = [['CRM ID', 'LinkedIn', 'Business email'], ['EX-1', PROFILE, '']];
  await request.post(`${FIXTURE}/mock-google/reset`, { data: { [SHEET_ID]: { title: 'Synthetic CRM', sheets: [{ sheetId: 5, title: 'Contacts', values }] } } });
  const sheet = async (): Promise<string[][]> => (await (await request.get(`${FIXTURE}/mock-google/state`)).json())[SHEET_ID].sheets[0].values;
  await panel.setViewportSize({ width: 320, height: 800 });

  await panel.getByRole('tab', { name: 'Workflows' }).click();
  await panel.getByLabel('Goal').fill('Review my CRM contacts');
  await panel.getByRole('button', { name: 'Fill in the form' }).click();
  await expect(panel.getByTestId('goal-notes')).toContainText('Choose the CRM spreadsheet and worksheet in the CRM panel first');
  await expect(panel.getByRole('button', { name: 'Review the plan' })).toBeDisabled();

  expect((await send({ type: 'googleConnect' })).ok).toBe(true);
  expect((await send({
    type: 'crmConfigure', sheet: { url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`, sheetId: 5 },
    schema: { headerRow: 1, columns: { crmId: 'CRM ID', profileUrl: 'LinkedIn', email: 'Business email' } },
  })).ok).toBe(true);
  expect((await send({ type: 'crmImport' })).ok).toBe(true);
  expect((await send({ type: 'crmCapture', input: { contactId: 'crm:ex-1', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: 'run-panel@example.test' } } })).ok).toBe(true);
  const pages: string[] = [];
  context.on('page', (page) => pages.push(page.url()));

  await panel.reload();
  await panel.getByRole('tab', { name: 'Workflows' }).click();
  await panel.getByLabel('Kind of run').selectOption('crm_review');
  await panel.getByRole('button', { name: 'Review the plan' }).click();
  const plan = panel.getByTestId('capability-review');
  await expect(plan).toContainText('Works on: worksheet “Contacts” of “Synthetic CRM”');
  await expect(plan).toContainText('Sent or published: nothing');
  await panel.getByRole('button', { name: 'Approve and start' }).click();

  const run = panel.getByTestId('capability-run').first();
  await expect(run).toContainText('Finished', { timeout: 20_000 });
  await expect(panel.getByTestId('run-prepared')).toContainText('Empty cells to fill: 1');
  await expect(run).not.toContainText('run-panel@example.test');
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await sheet()).toEqual(values);
  expect(pages).toEqual([]);

  await panel.getByRole('button', { name: 'Open the CRM review' }).click();
  const sync = panel.getByTestId('crm-sync');
  await expect(sync).toContainText('run-panel@example.test');
  expect(await sheet()).toEqual(values);
  for (const box of await sync.getByRole('checkbox').all()) if (!(await box.isChecked())) await box.evaluate((el) => (el as HTMLInputElement).click());
  await panel.getByRole('button', { name: 'Approve & write', exact: true }).click();
  await expect(panel.getByTestId('crm-sync-status')).toHaveText('completed');
  expect((await sheet())[1]?.[2]).toBe('run-panel@example.test');
});
