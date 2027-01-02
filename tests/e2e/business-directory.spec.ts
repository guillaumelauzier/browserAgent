import { FIXTURE, expect, test } from './fixtures';
import type { BusinessResponseMap } from '../../src/shared/types/businessMessages';
import { headersOf, MANAGED, MANUAL_HEADERS } from '../../src/business/sheets/views';

const SHEET = 'synthetic-business-book-00001';
const PUBLIC = '/business-synthetic/orbit-example.test/';

test('approved business evidence produces one read-back row on each reviewed worksheet', async ({ panel, send, openFixture, request }) => {
  const views = ['partners', 'competitors'] as const;
  const setup = views.map((view, index) => ({ sheetId: index + 5, title: view, values: [[...MANAGED.map((column) => headersOf(view)[column]), ...MANUAL_HEADERS]] }));
  await request.post(`${FIXTURE}/mock-google/reset`, { data: { [SHEET]: { title: 'Synthetic directory book', sheets: setup } } });
  expect((await send({ type: 'googleConnect' })).ok).toBe(true);
  const venture = await send<string>({ type: 'businessCreateVenture', name: 'Synthetic directory' });
  if (!venture.ok) throw new Error(venture.error.message);
  const company = await send<string>({ type: 'businessAddCompany', ventureId: venture.data, input: { name: 'Orbit Example Systems SAS', address: 'https://orbit-example.test/', country: 'FR', approved: true } });
  if (!company.ok) throw new Error(company.error.message);
  const legal = await openFixture(`${PUBLIC}mentions-legales.html`);
  const products = await openFixture(`${PUBLIC}produits.html`);
  for (const { page, tabId } of [legal, products]) {
    const result = await send<BusinessResponseMap['businessCapture']>({ type: 'businessCapture', ventureId: venture.data, companyId: company.data, input: { tabId, url: page.url() } });
    expect(result).toMatchObject({ ok: true, data: { added: expect.any(Number) } });
  }
  await panel.getByRole('tab', { name: 'Business', exact: true }).click();
  await panel.getByLabel('Venture', { exact: true }).selectOption(venture.data);
  await panel.getByLabel('Venture products').fill('Warehouse Scheduling');
  await panel.getByLabel('Partner capabilities sought').fill('Freight Visibility');
  await panel.getByLabel('Relevant industries').fill('Logiciels de planification');
  await panel.getByLabel('Relevant business models').fill('subscription');
  await panel.getByRole('button', { name: 'Build market map' }).click();
  await panel.getByText('Orbit Example Systems SAS · 2 classifications', { exact: true }).click();
  for (const kind of ['adjacent competitor', 'complementary partner']) {
    const proposal = panel.locator('section').filter({ has: panel.getByRole('heading', { name: kind, exact: true }) }).filter({ hasNot: panel.getByRole('heading', { name: 'Market map' }) });
    await expect(proposal.getByText(/Venture fit 100\/100.*Business models 1\/1/)).toBeVisible();
    await proposal.getByRole('button', { name: 'Confirm classification' }).click();
    await expect(proposal.getByText(/confidence · confirmed/)).toBeVisible();
  }
  for (const [index, view] of views.entries()) {
    await panel.getByLabel('Directory view').selectOption(view);
    await panel.getByLabel('Directory worksheet link').fill(`https://docs.google.com/spreadsheets/d/${SHEET}/edit#gid=${index + 5}`);
    await panel.getByRole('button', { name: 'Link worksheet' }).click();
    await panel.getByRole('button', { name: 'Preview worksheet changes' }).click();
    const preview = panel.getByTestId('directory-preview');
    await expect(preview).toContainText('1 proposed rows');
    await expect(preview.getByRole('button', { name: 'Write and verify directory' })).toBeDisabled();
    await preview.getByText('Send these exact changes to this worksheet.', { exact: true }).click();
    await preview.getByRole('button', { name: 'Write and verify directory' }).click();
    await expect(panel.getByText('1 verified', { exact: true })).toBeVisible();
  }
  const book = (await (await request.get(`${FIXTURE}/mock-google/state`)).json())[SHEET];
  for (const sheet of book.sheets) {
    expect(sheet.values).toHaveLength(2);
    expect(sheet.values[1]).toEqual(expect.arrayContaining(['reg:FR|fr-sirene|552100554', 'Orbit Example Systems SAS', 'Unknown: company statement only']));
  }
  await products.page.getByRole('heading', { name: 'Warehouse Scheduling' }).evaluate((heading) => { heading.textContent = 'Route Optimizer'; });
  const reread = await send<BusinessResponseMap['businessCapture']>({ type: 'businessCapture', ventureId: venture.data, companyId: company.data, input: { tabId: products.tabId, url: products.page.url(), refresh: true } });
  expect(reread).toMatchObject({ ok: true, data: { changed: true } });
  const next = await send<BusinessResponseMap['businessMarket']>({ type: 'businessMarket', ventureId: venture.data });
  if (!next.ok) throw new Error(next.error.message);
  expect(next.data.companies[0]?.proposals.map(({ view }) => view)).toEqual(['partners']);
  expect(next.data.companies[0]?.changes).toContainEqual(expect.objectContaining({ field: 'products' }));
  const currentBook = (await (await request.get(`${FIXTURE}/mock-google/state`)).json())[SHEET];
  expect(currentBook).toEqual(book);
});
