import { expect, FIXTURE, test } from './fixtures';

const SHEET_ID = 'SYNTHETICcrmEXAMPLEsheet0000000001';

test('owner records route to two assessment tabs through an approved manual preview', async ({ panel, send, request, context }) => {
  const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`;
  const header = ['Source row', 'URL', 'ICP fit', 'Reviewed', 'Email Address', 'Phone'];
  const profile = 'https://www.linkedin.com/in/synthetic-manual-overlap';
  await request.post(`${FIXTURE}/mock-google/reset`, { data: {
    [SHEET_ID]: { title: 'Synthetic CRM', sheets: [
      { sheetId: 5, title: 'Contacts', values: [['CRM ID', 'LinkedIn', 'Role', 'Industry', 'Business email', 'Business phone'], ['EX-1', profile, 'Engineer', 'Software', '', '']] },
      { sheetId: 6, title: 'Technical', values: [header] },
      { sheetId: 7, title: 'Software', values: [header] },
    ] },
  } });
  expect((await send({ type: 'googleConnect' })).ok).toBe(true);
  expect((await send({
    type: 'crmConfigure',
    sheet: { url, sheetId: 5 },
    schema: { headerRow: 1, columns: { crmId: 'CRM ID', profileUrl: 'LinkedIn', role: 'Role', industry: 'Industry', email: 'Business email', phone: 'Business phone' } },
    taxonomy: { version: 2, segments: [], projects: [
      { id: 'technical', label: 'Technical', include: [{ attribute: 'role', match: { anyOf: ['Engineer'] } }] },
      { id: 'software', label: 'Software', include: [{ attribute: 'industry', match: { anyOf: ['Software'] } }] },
    ] },
  })).ok).toBe(true);
  expect((await send({ type: 'crmImport' })).ok).toBe(true);
  const captured = await send<{ ok: boolean }>({ type: 'crmCapture', input: {
    contactId: 'crm:ex-1', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: 'overlap@example.test' },
  } });
  expect(captured.ok && captured.data.ok).toBe(true);
  const pages: string[] = [];
  context.on('page', (page) => pages.push(page.url()));
  await panel.getByRole('tab', { name: 'CRM' }).click();
  await panel.getByLabel('Assessment worksheets').fill('Technical, Software');
  await panel.getByRole('button', { name: 'Save project destinations' }).click();
  await expect(panel.getByRole('button', { name: 'Save project destinations' })).toBeDisabled();
  await panel.getByRole('button', { name: 'Preview changes' }).click();
  await expect(panel.getByTestId('crm-distribution-state')).toContainText('preview');
  const read = async () => (await (await request.get(`${FIXTURE}/mock-google/state`)).json())[SHEET_ID].sheets;
  expect((await read()).slice(1).map((s: { values: string[][] }) => s.values)).toEqual([[header], [header]]);
  await expect(panel.getByTestId('crm-sync')).toContainText('worksheet ID 6');
  await expect(panel.getByTestId('crm-sync')).toContainText('worksheet ID 7');
  for (const box of await panel.getByTestId('crm-sync').getByRole('checkbox').all()) {
    if (!(await box.isChecked())) await box.evaluate((el) => (el as HTMLInputElement).click());
  }
  await panel.getByRole('button', { name: 'Approve & write', exact: true }).click();
  await expect(panel.getByTestId('crm-sync-status')).toHaveText('completed');
  expect((await read()).slice(1).map((s: { values: string[][]; formats?: object }) => [s.values[1]?.slice(0, 5), s.values[1]?.[5] ?? '', s.formats ?? {}])).toEqual([
    [['2', profile, 'Strong candidate', '', 'overlap@example.test'], '', {}],
    [['2', profile, 'Strong candidate', '', 'overlap@example.test'], '', {}],
  ]);
  expect(pages).toEqual([]);
});
