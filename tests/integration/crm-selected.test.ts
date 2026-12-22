import { describe, expect, it, vi } from 'vitest';
import { COLORS } from '../../src/crm/formatting';
import { suggestMapping } from '../../src/crm/schema';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import type { ProfileEvidence, Selection } from '../../src/crm/selectedReview';
import { FakeSheet } from './crmFakes';

async function setup(n = 1) {
  const headers = ['First Name','Last Name','URL','Email Address','Phone','Website'];
  const urls = Array.from({ length: n }, (_, i) => 'https://www.linkedin.com/in/synthetic-' + i);
  const sheet = new FakeSheet([headers, ...urls.map(url => ['Test','Example',url,'','',''])]);
  const store = new CrmStore(memoryArea());
  let serial = 0;
  const service = new CrmService({ store, transport: () => sheet, newId: () => 'job-' + ++serial });
  await service.configure({
    sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' },
    schema: { headerRow: 1, columns: suggestMapping({}, headers) },
    taxonomy: { segments: ['designer','engineer'].map(label => ({ id: label, label,
      criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: [label] } }] })) },
  });
  const { view } = await service.importQueue();
  const input: Selection = { sheetKey: view.selectionKey!, confirmed: true, basis: 'consent', rows: view.queue.map(q => ({ id: q.id, url: q.profileUrl!, row: q.rowHint })) };
  const cards: ProfileEvidence[] = urls.map((url, i) => ({
    url, complete: true, professional: 'Designer synthetic private paragraph',
    email: i < 14 ? 'test' + i + '@example.test' : undefined, phone: [0, 2, 14].includes(i) ? '+1 202 555 0100' : undefined,
  }));
  return { service, sheet, input, cards };
}

describe('Selected-row CRM review', () => {
  it('checks all 34 cells, including independent grey fills, project rules and a write-free repeat', async () => {
    const { service, sheet, input, cards } = await setup(17);
    const reader = vi.fn(async (url: string) => cards.find(c => c.url === url)!);
    const { job, reports } = await service.previewSelected(input, reader);
    expect(reader).toHaveBeenCalledTimes(17);
    expect(reports[0]?.projects).toEqual(['designer — match (contains "designer")', 'engineer — no match']);
    expect(JSON.stringify(job)).not.toContain('private paragraph');
    expect(sheet.log.filter(s => /write|format/.test(s))).toEqual([]);
    const approvals = job.plans.flatMap(p => p.changes.map(c => ({ contactId: p.contactId, key: c.key, approved: true })));
    await service.approve(job.id, approvals, true);
    const done = await service.run(job.id);
    expect(done.results.filter(r => r.result === 'verified')).toHaveLength(17);
    cards.forEach((card, i) => {
      for (const [column, value] of [[4, card.email], [5, card.phone]] as const) {
        const cell = sheet.cell(i + 2, column);
        expect(cell.value).toBe(value ?? '');
        expect(cell.backgroundStyle).toEqual(value ? undefined : COLORS.grey);
        expect(cell.background).toEqual(value ? undefined : COLORS.grey);
      }
      expect(sheet.cell(i + 2, 6)).toEqual({ value: '' });
    });
    expect((await service.previewSelected(input, reader)).job.plans).toEqual([]);
    expect(sheet.log.filter(s => /write|format/.test(s))).toEqual(['write 17', 'format 17']);
  });

  it('refuses unconfirmed, stale, duplicate and substituted identities before opening anything', async () => {
    const { service, sheet, input } = await setup();
    const reader = vi.fn(async () => null);
    await expect(service.previewSelected({ ...input, sheetKey: 'other' }, reader)).rejects.toThrow();
    await expect(service.previewSelected({ ...input, confirmed: false }, reader)).rejects.toThrow();
    await expect(service.previewSelected({ ...input, rows: [] }, reader)).rejects.toThrow();
    await expect(service.previewSelected({ ...input, rows: [...input.rows, ...input.rows] }, reader)).rejects.toThrow();
    sheet.cell(2, 3).value += '-other';
    await expect(service.previewSelected(input, reader)).rejects.toThrow();
    expect(reader).not.toHaveBeenCalled();
  });

  it('never interprets an unreadable page, invalid field or identity mismatch as absence', async () => {
    const { service, input, cards, sheet } = await setup();
    for (const card of [null, { ...cards[0]!, email: '' }, { ...cards[0]!, phone: 'unknown' }, { ...cards[0]!, url: cards[0]!.url + 'other' }]) {
      await expect(service.previewSelected(input, async () => card)).rejects.toThrow();
    }
    expect(sheet.log.every(s => s.startsWith('read'))).toBe(true);
  });

  it('protects formulas, links and owner backgrounds, and refuses a mid-read edit', async () => {
    const { service, input, cards, sheet } = await setup(3);
    sheet.cell(2, 4).formula = true;
    sheet.cell(3, 4).link = 'https://example.test';
    sheet.cell(4, 4).background = COLORS.red;
    const reader = async (url: string) => ({ ...cards[0]!, url, email: undefined, phone: undefined });
    const { job } = await service.previewSelected(input, reader);
    expect(job.plans.flatMap(p => p.formatPreview.map(f => f.key))).toEqual(['phone', 'phone', 'phone']);
    await expect(service.previewSelected(input, async url => {
      sheet.cell(2, 3).value = 'https://www.linkedin.com/in/different-example';
      return reader(url);
    })).rejects.toThrow();
  });
});
