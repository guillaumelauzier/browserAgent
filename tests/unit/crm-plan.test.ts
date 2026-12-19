import { describe, expect, it } from 'vitest';
import { approvedChanges, diffRow, findRow, indexRows, rowFingerprint, rowHash, rowIdentityKeys, sheetBindingKey, type RowPlan } from '../../src/crm/plan';
import { DEFAULT_SCHEMA, detectHeaderDrift, resolveSchema, validateSchema } from '../../src/crm/schema';
import type { SheetCell } from '../../src/crm/types';

const c = (value: string, link?: string): SheetCell => (link ? { value, link } : { value });
const schema = { headerRow: 1, columns: { crmId: 'CRM ID', profileUrl: 'LinkedIn', name: 'Name', email: 'Email', reviewStatus: 'Status' } };
const headers = ['CRM ID', 'Name', 'LinkedIn', 'Email', 'Status'];

describe('schema mapping (#73)', () => {
  it('resolves headers case- and whitespace-insensitively', () => {
    const r = resolveSchema(schema, ['crm id', ' Name ', 'LINKEDIN', 'Email', 'Status', 'Other']);
    expect(r.ok && r.indexes).toEqual({ crmId: 1, profileUrl: 3, name: 2, email: 4, reviewStatus: 5 });
  });

  it('reports missing, duplicate and doubly mapped headers and a missing identity column', () => {
    const r = resolveSchema(schema, ['CRM ID', 'Name', 'Email', 'Email', 'Status']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.map((p) => p.kind)).toEqual(['missing_header', 'duplicate_header']);
    expect(validateSchema({ headerRow: 1, columns: { name: 'Name' } }).map((p) => p.kind)).toEqual(['no_identity_column']);
    expect(validateSchema({ headerRow: 1, columns: { crmId: 'X', name: 'x' } }).map((p) => p.kind)).toEqual(['header_mapped_twice']);
    expect(validateSchema({ ...DEFAULT_SCHEMA, headerRow: 0 }).map((p) => p.kind)).toEqual(['invalid_header_row']);
  });

  it('detects moved, renamed and missing columns (#14 drift)', () => {
    const r = resolveSchema(schema, headers);
    if (!r.ok) throw new Error('resolve');
    expect(detectHeaderDrift(r.indexes, headers, headers)).toBeUndefined();
    expect(detectHeaderDrift(r.indexes, headers, [...headers, 'New column'])).toBeUndefined();
    const moved = detectHeaderDrift(r.indexes, headers, ['CRM ID', 'Email', 'Name', 'LinkedIn', 'Status']);
    expect(moved?.entries.map((e) => [e.key, e.kind])).toEqual([
      ['crm:profileUrl', 'moved'],
      ['crm:name', 'moved'],
      ['crm:email', 'moved'],
    ]);
    expect(detectHeaderDrift(r.indexes, headers, ['CRM ID', 'Name', 'LinkedIn', 'Mail', 'Status'])?.entries[0]?.kind).toBe('renamed');
    expect(detectHeaderDrift(r.indexes, headers, ['CRM ID', 'Name', 'LinkedIn', 'Email'])?.entries[0]?.kind).toBe('missing');
  });
});

describe('dedup and diffs (#73)', () => {
  const idx = { crmId: 1, name: 2, profileUrl: 3, email: 4, reviewStatus: 5 };
  const rows: SheetCell[][] = [
    [c('C-1'), c('Ada'), c('Ada', 'https://www.linkedin.com/in/ada'), c(''), c('')],
    [c(''), c('Bo'), c('https://linkedin.com/in/bo?trk=1'), c('bo@kept.example'), c('')],
    [c('C-9'), c('Bo again'), c('linkedin.com/in/BO'), c(''), c('')],
    [c('C-3'), c('Cy'), c(''), c(''), c('')],
  ];

  it('indexes rows by every identity key and isolates duplicates', () => {
    const ix = indexRows(rows, idx, 2);
    expect(ix.duplicates).toEqual([[3, 4]]);
    expect((findRow(ix, ['crm:c-1', 'li:ada']) as { row: number }).row).toBe(2);
    expect(findRow(ix, ['li:bo'])).toBe('duplicate');
    expect(findRow(ix, ['crm:c-9', 'li:bo'])).toBe('duplicate');
    expect((findRow(ix, ['crm:c-3']) as { row: number }).row).toBe(5);
    expect(findRow(ix, ['crm:c-404'])).toBeUndefined();
    // Two keys pointing at two different rows are ambiguous too.
    expect(findRow(ix, ['crm:c-1', 'crm:c-3'])).toBe('duplicate');
    expect(ix.lastDataRow).toBe(5);
  });

  it('diffs fields: fill, overwrite, unchanged; blanks never clear', () => {
    const d = diffRow(['C-1', 'Ada', 'x', 'old@example.test', ''], idx, { email: 'new@example.test', name: ' Ada ', reviewStatus: 'Reviewed', crmId: '' });
    expect(d).toEqual([
      { key: 'email', column: 4, before: 'old@example.test', after: 'new@example.test', kind: 'overwrite' },
      { key: 'name', column: 2, before: 'Ada', after: 'Ada', kind: 'unchanged' },
      { key: 'reviewStatus', column: 5, before: '', after: 'Reviewed', kind: 'fill' },
    ]);
  });

  it('field-level approvals; overwrites of owner values need explicit approval', () => {
    const plan: RowPlan = {
      contactId: 'crm:c-1',
      row: 2,
      rowHash: 'x',
      changes: [
        { key: 'email', column: 4, before: 'old@example.test', after: 'new@example.test', kind: 'overwrite' },
        { key: 'name', column: 2, before: '', after: 'Ada', kind: 'fill' },
        { key: 'reviewStatus', column: 5, before: 'Pending review', after: 'Reviewed', kind: 'overwrite' },
      ],
    };
    expect(approvedChanges(plan, [])).toEqual([]);
    const all = ['email', 'name', 'reviewStatus'].map((key) => ({ contactId: 'crm:c-1', key: key as 'email', approved: true }));
    expect(approvedChanges(plan, all).map((c) => c.key)).toEqual(['name', 'reviewStatus']);
    expect(approvedChanges(plan, [{ ...all[0]!, allowOverwrite: true }]).map((c) => c.key)).toEqual(['email']);
    expect(approvedChanges(plan, all.map((a) => ({ ...a, contactId: 'crm:other' })))).toEqual([]);
  });

  it('row hashes ignore trailing blanks and change with any edit', () => {
    expect(rowHash(['a', 'b', '', ''])).toBe(rowHash(['a', 'b']));
    expect(rowHash(['a', 'b'])).not.toBe(rowHash(['a', 'c']));
  });

  it('row fingerprints change when a link target is re-pointed, even with the same label', () => {
    const a = [c('C-1'), c('Ada'), c('Ada', 'https://www.linkedin.com/in/ada')];
    const b = [c('C-1'), c('Ada'), c('Ada', 'https://www.linkedin.com/in/someone-else')];
    expect(rowHash(a.map((x) => x.value))).toBe(rowHash(b.map((x) => x.value))); // values alone can't tell
    expect(rowFingerprint(a)).not.toBe(rowFingerprint(b));
    expect(rowFingerprint([...a, c(''), c('')])).toBe(rowFingerprint(a));
    expect(rowFingerprint([c('x'), c('')])).not.toBe(rowFingerprint([c('x'), { value: '', formula: true }]));
    expect(rowIdentityKeys(a, idx)).toEqual(['crm:c-1', 'li:ada']);
    expect(rowIdentityKeys(b, idx)).toEqual(['crm:c-1', 'li:someone-else']);
  });

  it('a formula cell is never empty: replacing it is an overwrite that needs explicit approval, in any column', () => {
    const row: SheetCell[] = [c('C-1'), c('Ada'), c('x'), { value: '', formula: true }, { value: '', formula: true }];
    const d = diffRow(row, idx, { email: 'new@example.test', reviewStatus: 'Reviewed' });
    expect(d).toEqual([
      { key: 'email', column: 4, before: '', after: 'new@example.test', kind: 'overwrite', formula: true },
      { key: 'reviewStatus', column: 5, before: '', after: 'Reviewed', kind: 'overwrite', formula: true },
    ]);
    const plan: RowPlan = { contactId: 'crm:c-1', row: 2, rowHash: 'x', changes: d };
    const approved = d.map((x) => ({ contactId: 'crm:c-1', key: x.key, approved: true }));
    expect(approvedChanges(plan, approved)).toEqual([]); // not even the extension-owned status column
    expect(approvedChanges(plan, approved.map((a) => ({ ...a, allowOverwrite: true }))).map((x) => x.key)).toEqual(['email', 'reviewStatus']);
    // A blank formula row still counts as data (never appended over).
    expect(indexRows([[c(''), c(''), c(''), { value: '', formula: true }]], idx, 2).lastDataRow).toBe(2);
  });

  it('changes already applied by the job are never approved again', () => {
    const plan: RowPlan = { contactId: 'crm:c-1', row: 2, rowHash: 'x', changes: [{ key: 'name', column: 2, before: '', after: 'Ada', kind: 'fill', applied: true }] };
    expect(approvedChanges(plan, [{ contactId: 'crm:c-1', key: 'name', approved: true }])).toEqual([]);
  });

  it('worksheet binding keys differ per spreadsheet and per sheet and do not contain the spreadsheet ID', () => {
    const id = 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000';
    const k = sheetBindingKey(id, 0);
    expect(k).toMatch(/^[0-9a-f]{16}$/);
    expect(k).toBe(sheetBindingKey(id, 0));
    expect(k).not.toBe(sheetBindingKey(id, 1));
    expect(k).not.toBe(sheetBindingKey('SYNTHETIC-other-EXAMPLE-0000', 0));
    expect(k).not.toContain(id);
  });
});
