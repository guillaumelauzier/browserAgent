import { test, expect } from '@playwright/test';
import { DIALOG_LABELS, readContactDialog } from '../../src/browser/selectedProfile';
import { suggestMapping } from '../../src/crm/schema';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { CrmService } from '../../src/crm/service';
import { FakeSheet } from '../integration/crmFakes';
import { COLORS } from '../../src/crm/formatting';
import { MATRIX_PAGES, MATRIX_READS, matrixUrl, summary } from '../fixtures/contactCards';

// The isolated-world function is serialized into the browser. All requests
// are fulfilled locally, including the initial document. No live accounts.
test.use({ serviceWorkers: 'block' });
test('selected profiles • browser DOM to verified values and independent backgrounds', async ({ context }) => {
  const cases = Array.from({ length: 17 }, (_, i) => ({
    url: 'https://www.linkedin.com/in/synthetic-' + i,
    email: i % 4 === 0 ? '' : 'person' + i + '@example.test',
    phone: i % 3 === 0 ? '+1 202 555 0100' : '',
  }));
  await context.route('**/*', route => {
    const entry = cases.find(c => c.url === route.request().url());
    if (!entry) return route.abort();
    return route.fulfill({ contentType: 'text/html', body: `
      <main><section><h1>Example</h1><p>Designer</p>
      <a href="${entry.url}/overlay/contact-info/" onclick="event.preventDefault(); document.querySelector('dialog').showModal()">Contact info</a></section>
      <section><h2>About</h2><p>Stage designer</p></section></main>
      <dialog><h2>Contact info</h2><a href="${entry.url}/">Profile</a>
      ${entry.email ? '<h3>Email</h3><p>' + entry.email + '</p>' : ''}
      ${entry.phone ? '<h3>Phone</h3><p>' + entry.phone + ' (Mobile)</p>' : ''}
      <h3>Connected since</h3><p>Jan 1, 2020</p></dialog>` });
  });
  const header = ['URL', 'First Name', 'Last Name', 'Email Address', 'Phone'];
  const sheet = new FakeSheet([header, ...cases.map(c => [c.url, 'Test', 'Example', '', ''])]);
  let serial = 0;
  const service = new CrmService({ store: new CrmStore(memoryArea()), transport: () => sheet, newId: () => 'job-' + ++serial });
  await service.configure({ sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' },
    schema: { headerRow: 1, columns: suggestMapping({}, header) } });
  const { view } = await service.importQueue();
  const rows = view.queue.map(q => ({ id: q.id, url: q.profileUrl!, row: q.rowHint }));
  const { job } = await service.previewSelected({ sheetKey: view.selectionKey!, confirmed: true, basis: 'consent', rows }, async url => {
    const page = await context.newPage();
    try {
      await page.goto(url);
      const evidence = await page.evaluate(readContactDialog, { slug: url.split('/').pop()!, labels: DIALOG_LABELS });
      expect(evidence).toMatchObject({ status: 'complete', professional: expect.stringContaining('Stage designer') });
      return evidence;
    } finally { await page.close(); }
  });
  await service.approve(job.id, job.plans.flatMap(p => p.changes.map(c => ({ contactId: p.contactId, key: c.key, approved: true }))), true);
  const done = await service.run(job.id);
  expect(done.results.filter(r => r.result === 'verified')).toHaveLength(cases.length);
  cases.forEach((c, i) => {
    for (const [column, expected] of [[4, c.email], [5, c.phone]] as const) {
      expect(sheet.cell(i + 2, column).value).toBe(expected);
      expect(sheet.cell(i + 2, column).backgroundStyle).toEqual(expected ? undefined : COLORS.grey);
    }
  });
});

test('a mismatched contact card or challenge is inconclusive', async ({ page }) => {
  const url = 'https://www.linkedin.com/in/synthetic-example';
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `
    <main><a href="${url}/overlay/contact-info/" onclick="event.preventDefault()">Contact info</a></main>
    <dialog open><h2>Contact info</h2><a href="${url}-other">Profile</a><p>Connected since</p></dialog>` }));
  await page.goto(url);
  const request = { slug: 'synthetic-example', labels: DIALOG_LABELS };
  expect(await page.evaluate(readContactDialog, request)).toEqual({ status: 'inconclusive', reason: 'wrong_profile' });
  await page.setContent('<form action="/checkpoint"></form>');
  expect(await page.evaluate(readContactDialog, request)).toEqual({ status: 'inconclusive', reason: 'challenge' });
});

test('the 17-profile matrix reads the same in a real browser', async ({ context }) => {
  await context.route('**/*', route => {
    const i = MATRIX_PAGES.findIndex((_, n) => matrixUrl(n) === route.request().url());
    return i < 0 ? route.abort() : route.fulfill({ contentType: 'text/html; charset=utf-8', body: MATRIX_PAGES[i]! });
  });
  for (const [i, expected] of MATRIX_READS.entries()) {
    const page = await context.newPage();
    await page.goto(matrixUrl(i));
    expect(summary(await page.evaluate(readContactDialog, { slug: 'matrix-example-' + i, labels: DIALOG_LABELS })), 'profile ' + i).toEqual(expected);
    await page.close();
  }
});
