import { describe, expect, it } from 'vitest';
import { BACKGROUND_FIELDS, COLORS, effectiveBackground, formatApplied, guardClears, planFormatting, toSheetsRequests, updateOwnership, type OwnedFormat } from '../../src/crm/formatting';
import type { SheetCell } from '../../src/crm/types';

const idx = { profileUrl: 1, email: 2, phone: 3, website: 4, reviewStatus: 5 };
const blank = (): SheetCell[] => [{ value: 'https://www.linkedin.com/in/x' }, { value: '' }, { value: '' }, { value: '' }, { value: '' }];
const YELLOW = { red: 1, green: 1, blue: 0 };

describe('planFormatting (#76)', () => {
  it('grey on empty contact-info cells only when no contact info was confirmed', () => {
    const cells = blank();
    cells[1] = { value: 'kept@example.test' };
    const ops = planFormatting('li:x', 'no_contact_info', 4, cells, idx, []);
    expect(ops.map((o) => [o.key, o.action, o.color, o.row, o.column])).toEqual([
      ['phone', 'apply', 'grey', 4, 3],
      ['website', 'apply', 'grey', 4, 4],
    ]);
  });

  it('red on profile and status cells only when the profile is confirmed unavailable', () => {
    const ops = planFormatting('li:x', 'profile_unavailable', 4, blank(), idx, []);
    expect(ops.map((o) => [o.key, o.color])).toEqual([
      ['profileUrl', 'red'],
      ['reviewStatus', 'red'],
    ]);
  });

  it('a selected review colours only a free status cell for a confirmed missing profile', () => {
    const plan = (cells: SheetCell[], owned: OwnedFormat[] = []) => planFormatting('li:x', 'profile_unavailable', 4, cells, idx, owned, []);
    const grey: OwnedFormat = { contactId: 'li:x', key: 'email', color: 'grey' };
    expect(plan(blank(), [grey])).toEqual([{ contactId: 'li:x', key: 'reviewStatus', row: 4, column: 5, action: 'apply', color: 'red' }]);
    for (const status of [{ value: '', background: YELLOW }, { value: '', formula: true }, { value: '', background: COLORS.red }]) {
      expect(plan([...blank().slice(0, 4), status])).toEqual([]);
    }
  });

  it.each(['login_wall', 'rate_limited', 'permission_error', 'transient_error'] as const)('%s never colours and never clears', (o) => {
    const owned: OwnedFormat[] = [{ contactId: 'li:x', key: 'profileUrl', color: 'red' }];
    expect(planFormatting('li:x', o, 4, blank(), idx, owned)).toEqual([]);
    expect(planFormatting('li:x', undefined, 4, blank(), idx, owned)).toEqual([]);
  });

  it('successful re-verification clears only extension-owned formatting and restores the previous colour', () => {
    const owned: OwnedFormat[] = [
      { contactId: 'li:x', key: 'profileUrl', color: 'red', previous: YELLOW },
      { contactId: 'li:x', key: 'reviewStatus', color: 'red' },
      { contactId: 'li:other', key: 'email', color: 'grey' },
    ];
    const ops = planFormatting('li:x', 'contact_info_found', 4, blank(), idx, owned);
    expect(ops).toEqual([
      { contactId: 'li:x', key: 'profileUrl', row: 4, column: 1, action: 'clear', restore: YELLOW },
      { contactId: 'li:x', key: 'reviewStatus', row: 4, column: 5, action: 'clear' },
    ]);
    const reqs = toSheetsRequests(ops, 9) as { repeatCell: { range: unknown; cell: unknown; fields: string } }[];
    expect(reqs[0]!.repeatCell).toEqual({ range: { sheetId: 9, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 0, endColumnIndex: 1 }, cell: { userEnteredFormat: { backgroundColor: YELLOW, backgroundColorStyle: { rgbColor: YELLOW } } }, fields: 'userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle' });
    expect(reqs[1]!.repeatCell.cell).toEqual({ userEnteredFormat: {} });
  });

  it('does not re-apply a colour already owned and present', () => {
    const cells = blank();
    cells[2] = { value: '', background: COLORS.grey };
    cells[3] = { value: '', background: COLORS.grey };
    const owned: OwnedFormat[] = [
      { contactId: 'li:x', key: 'phone', color: 'grey' },
      { contactId: 'li:x', key: 'website', color: 'grey' },
    ];
    expect(planFormatting('li:x', 'no_contact_info', 4, cells, idx, owned).map((o) => o.key)).toEqual(['email']);
  });

  it('leaves cells the owner recoloured alone and forgets the ownership', () => {
    const owned: OwnedFormat[] = [{ contactId: 'li:x', key: 'profileUrl', color: 'red' }];
    const ops = planFormatting('li:x', 'contact_info_found', 4, blank(), idx, owned);
    const cells = blank();
    cells[0] = { value: 'x', background: YELLOW };
    const g = guardClears(ops, owned, () => cells);
    expect(g.ops).toEqual([]);
    expect(g.forget).toEqual(owned);
  });

  it('ownership records the colour that was there before', () => {
    const op = { contactId: 'li:x', key: 'phone' as const, row: 4, column: 3, action: 'apply' as const, color: 'grey' as const };
    expect(updateOwnership([], [op], () => YELLOW)).toEqual([{ contactId: 'li:x', key: 'phone', color: 'grey', previous: YELLOW }]);
    expect(updateOwnership([], [op], () => ({ red: 1, green: 1, blue: 1 }))).toEqual([{ contactId: 'li:x', key: 'phone', color: 'grey' }]);
    expect(formatApplied(op, { value: '', background: COLORS.grey })).toBe(true);
    expect(formatApplied({ ...op, action: 'clear', color: undefined }, { value: '' })).toBe(true);
  });

  it('a formula showing blank is not missing contact info: never greyed', () => {
    const cells = blank();
    cells[2] = { value: '', formula: true };
    expect(planFormatting('li:x', 'no_contact_info', 4, cells, idx, []).map((o) => o.key)).toEqual(['email', 'website']);
  });

  it('ownership keeps the previous colour saved with the op (reconcile path) and the worksheet binding', () => {
    const op = { contactId: 'li:x', key: 'phone' as const, row: 4, column: 3, action: 'apply' as const, color: 'grey' as const, previous: YELLOW };
    expect(updateOwnership([], [op])).toEqual([{ contactId: 'li:x', key: 'phone', color: 'grey', previous: YELLOW }]);
    expect(updateOwnership([], [op], undefined, 'k1')).toEqual([{ contactId: 'li:x', key: 'phone', color: 'grey', previous: YELLOW, sheetKey: 'k1' }]);
  });
});

describe('background style field (#76)', () => {
  it('writes the current backgroundColorStyle with the deprecated field as fallback; a clear resets both', () => {
    const reqs = toSheetsRequests(
      [
        { contactId: 'li:x', key: 'phone', row: 2, column: 3, action: 'apply', color: 'grey' },
        { contactId: 'li:x', key: 'email', row: 2, column: 2, action: 'clear' },
      ],
      9,
    ) as { repeatCell: { cell: unknown; fields: string } }[];
    expect(reqs[0]!.repeatCell.cell).toEqual({ userEnteredFormat: { backgroundColor: COLORS.grey, backgroundColorStyle: { rgbColor: COLORS.grey } } });
    expect(reqs[0]!.repeatCell.fields).toBe(BACKGROUND_FIELDS);
    expect(BACKGROUND_FIELDS.split(',').sort()).toEqual(['userEnteredFormat.backgroundColor', 'userEnteredFormat.backgroundColorStyle']);
    expect(reqs[1]!.repeatCell).toMatchObject({ cell: { userEnteredFormat: {} }, fields: BACKGROUND_FIELDS });
  });

  it('reads the style colour first and the deprecated field as fallback', () => {
    expect(effectiveBackground({ backgroundColor: { red: 1, green: 1, blue: 1 }, backgroundColorStyle: { rgbColor: { red: 1, green: 1 } } })).toEqual(YELLOW);
    expect(effectiveBackground({ backgroundColor: { red: 1 } })).toEqual({ red: 1, green: 0, blue: 0 });
    expect(effectiveBackground({ backgroundColorStyle: {} })).toBeUndefined();
    expect(effectiveBackground(undefined)).toBeUndefined();
  });
});
