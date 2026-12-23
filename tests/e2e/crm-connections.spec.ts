import { expect, FIXTURE, test } from './fixtures';

// Synthetic IDs, people and links only. Mock Google API: not a live certification.
const SHEET_ID = 'SYNTHETICconnectionsEXAMPLE0000001';
const CSV = [
  'Notes:',
  '"Synthetic export. Some addresses are ""missing""."',
  '',
  'First Name,Last Name,URL,Email Address,Company,Position,Connected On',
  'Ada,Example,https://www.linkedin.com/in/ada-example-synthetic,ada@example.test,Other Company,Partner,01 Dec 2026',
  'Zoé,Sample,https://www.linkedin.com/in/zoe-sample-synthetic,,"Quoted, Inc",Engineer,01 Dec 2026',
  'Zoé,Sample,https://www.linkedin.com/in/zoe-sample-synthetic,,"Quoted, Inc",Engineer,01 Dec 2026',
  'No,Link,,,,,01 Dec 2026',
].join('\r\n');

test('connections export: preview, approve, verified write, then the same file again writes nothing and opens no page (#358)', async ({ panel, send, request, context }) => {
  const values = [
    ['Name', 'LinkedIn', 'Company', 'Role', 'Business email', 'Business phone', 'Source'],
    ['Ada Example', 'https://www.linkedin.com/in/ada-example-synthetic', 'Example Analytics', '', '', '', ''],
  ];
  await request.post(`${FIXTURE}/mock-google/reset`, { data: { [SHEET_ID]: { title: 'Synthetic CRM', sheets: [{ sheetId: 5, title: 'Contacts', values }] } } });
  const stored = async () => (await (await request.get(`${FIXTURE}/mock-google/state`)).json())[SHEET_ID].sheets[0] as { values: string[][]; formats?: Record<string, unknown> };
  expect((await send({ type: 'googleConnect' })).ok).toBe(true);
  await panel.getByRole('tab', { name: 'CRM' }).click();
  await panel.getByLabel('Spreadsheet link').fill(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`);
  await panel.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(panel.getByTestId('crm-mapping-ok')).toBeVisible();
  await panel.getByRole('button', { name: 'Use this worksheet' }).click();
  await expect(panel.getByText('Synthetic CRM')).toBeVisible();

  // From here on: no new page, and no request to anything but the mock server.
  const opened: string[] = [];
  const outside: string[] = [];
  context.on('page', (p) => opened.push(p.url()));
  context.on('request', (r) => {
    if (!r.url().startsWith(FIXTURE) && !/^(chrome-extension|blob|data):/.test(r.url())) outside.push(r.url());
  });

  const card = panel.getByTestId('crm-connections');
  const check = async () => {
    await card.getByLabel('Connections file', { exact: true }).setInputFiles({ name: 'Connections.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV) });
    await expect(card.getByLabel('Export column for Profile link')).toHaveValue('2');
    await card.getByLabel('Processing basis for the import').selectOption('legitimate_interest');
    await card.getByTestId('crm-connections-mapping').getByRole('checkbox').evaluate((el) => (el as HTMLInputElement).click());
    await card.getByRole('button', { name: 'Check against the worksheet' }).click();
    await expect(card.getByTestId('crm-connections-counts')).toBeVisible();
    return Object.fromEntries(await card.locator('[data-disposition]').evaluateAll((els) => els.map((e) => [e.getAttribute('data-disposition'), Number(e.getAttribute('data-count'))])));
  };

  expect(await check()).toEqual({ new: 1, update: 1, unchanged: 0, duplicate: 1, ambiguous: 0, excluded: 0, rejected: 1 });
  expect((await stored()).values).toEqual(values);
  for (const box of await card.getByTestId('crm-connections-preview').getByRole('checkbox').all()) await box.evaluate((el) => (el as HTMLInputElement).click());
  await card.getByRole('button', { name: 'Approve & write' }).click();
  await expect(card.getByTestId('crm-connections-status')).toHaveText('completed', { timeout: 15_000 });
  await expect(card.getByTestId('crm-connections-progress')).toContainText('2 written');

  const after = await stored();
  // Blank cells filled; the owner's company is kept.
  expect(after.values[1]!.slice(0, 5)).toEqual(['Ada Example', 'https://www.linkedin.com/in/ada-example-synthetic', 'Example Analytics', 'Partner', 'ada@example.test']);
  expect(after.values[2]!.slice(0, 5)).toEqual(['Zoé Sample', 'https://www.linkedin.com/in/zoe-sample-synthetic', 'Quoted, Inc', 'Engineer', '']);
  expect(after.values).toHaveLength(3);
  expect(after.formats ?? {}).toEqual({});

  expect(await check()).toEqual({ new: 0, update: 0, unchanged: 2, duplicate: 1, ambiguous: 0, excluded: 0, rejected: 1 });
  await expect(card.getByText('Nothing to write.')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Keep the questions' })).toBeDisabled();
  expect(await stored()).toEqual(after);
  expect(opened).toEqual([]);
  expect(outside).toEqual([]);
});
