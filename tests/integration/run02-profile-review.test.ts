/**
 * RUN-02 (#373): the 17 rows read from synthetic Contact info pages in three
 * languages, two of them missing profiles (#359). Page → reader → preview →
 * approved write → readback on a fake worksheet. Expected cells come from the
 * hand-written tables in `fixtures/run02/crm.ts`.
 */
import { expect, it } from 'vitest';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { cardPage, missingPage, type CardLanguage } from '../fixtures/contactCards';
import { readInDom } from '../fixtures/contactCardDom';
import { CONTACTS, EXPECTED_MISSING, EXPECTED_SOURCE, GREY, MISSING_PROFILES, profileUrl } from '../fixtures/run02/crm';
import { FakeSheet, type FakeCell } from './crmFakes';

const HEADERS = ['URL', 'Name', 'Email Address', 'Phone', 'Notes', 'Review status'];
const LANGUAGES: readonly CardLanguage[] = ['en', 'fr', 'de'];
/** The colours named in docs/CRM.md. */
const COLOURS: Record<string, string> = { e0e0e0: GREY, f4cccc: 'RED' };

function pageFor(url: string): string {
  const c = CONTACTS.find((x) => profileUrl(x.row) === url)!;
  const language = LANGUAGES[c.row % 3]!;
  if (c.row === MISSING_PROFILES.confirmed || c.row === MISSING_PROFILES.unconfirmed) return missingPage(language);
  // Rows 6 to 8 are slow, one per language: the link or the card's content comes late.
  return cardPage(url, { language, email: c.email, phone: c.phone, ...(c.row === 6 && { linkAfterMs: 300 }), ...((c.row === 7 || c.row === 8) && { fillAfterMs: 300 }) });
}

/** A cell as [text, colour]. */
function shown(c: FakeCell): [string, string] {
  const bg = c.backgroundStyle ?? c.background;
  if (!bg) return [c.value, ''];
  const hex = [bg.red, bg.green, bg.blue].map((v) => Math.round((v ?? 0) * 255).toString(16).padStart(2, '0')).join('');
  return [c.value, COLOURS[hex] ?? hex];
}
const cell = (v: string): [string, string] => (v === GREY ? ['', GREY] : [v, '']);

it('RUN-02 profile review: 17 localized pages end as expected, the confirmed missing profile is red, and a repeat writes nothing', async () => {
  const sheet = new FakeSheet([HEADERS, ...CONTACTS.map((c) => [profileUrl(c.row), `Example ${c.row}`, '', '', `note ${c.row}`, ''])]);
  let serial = 0;
  const service = new CrmService({ store: new CrmStore(memoryArea()), transport: () => sheet, newId: () => `id-${++serial}` });
  await service.configure({
    sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' },
    schema: { headerRow: 1, columns: { profileUrl: 'URL', email: 'Email Address', phone: 'Phone', reviewStatus: 'Review status' } },
  });
  const { view } = await service.importQueue();
  await service.review(view.queue.find((q) => q.rowHint === MISSING_PROFILES.confirmed)!.id, 'profile_unavailable');
  const preview = () => service.previewSelected(
    { sheetKey: view.selectionKey!, confirmed: true, basis: 'consent', rows: view.queue.map((q) => ({ id: q.id, url: q.profileUrl!, row: q.rowHint })) },
    (url) => readInDom(url, pageFor(url)),
  );
  const writes = () => sheet.log.filter((l) => /^(write|format)/.test(l)).length;

  const { job, reports } = await preview();
  expect(writes()).toBe(0);
  expect(reports.filter((r) => r.profile).map((r) => [r.row, r.profile])).toEqual([[9, 'unavailable'], [14, 'possibly_missing']]);

  await service.approve(job.id, job.plans.flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true }))), true);
  expect((await service.run(job.id)).status).toBe('completed');

  const expected = EXPECTED_SOURCE.map(([row, email, phone]) => {
    const missing = EXPECTED_MISSING.find(([r]) => r === row);
    const status: [string, string] = missing ? [missing[3], missing[4]] : ['', ''];
    return [[profileUrl(row), ''], [`Example ${row}`, ''], cell(missing ? missing[1] : email), cell(missing ? missing[2] : phone), [`note ${row}`, ''], status];
  });
  expect(sheet.cells.slice(1).map((r) => HEADERS.map((_, i) => shown(r[i] ?? { value: '' })))).toEqual(expected);
  expect(sheet.cells[0]!.map((c) => c.value)).toEqual(HEADERS);

  const before = writes();
  expect((await preview()).job.plans).toEqual([]);
  expect(writes()).toBe(before);
  // 34 pages are read with the reader's real waits: about 4 s alone, more in a full parallel run.
}, 30_000);
