/** CRM field mapping helpers behind the panel's mapping editor (#76 requirements 8, 10). Synthetic headers only. */
import { describe, expect, it } from 'vitest';
import { DEFAULT_SCHEMA, resolveSchema, suggestMapping } from '../../src/crm/schema';
import { schemaHeaders } from '../../src/crm/worksheet';

describe('default mapping (#76)', () => {
  it('includes the ICP input columns, so a default sheet feeds ICP segmentation', () => {
    expect(DEFAULT_SCHEMA.columns).toMatchObject({ industry: 'Industry', companySize: 'Company size', investmentFocus: 'Investment focus' });
    // A worksheet created from the default mapping resolves against it.
    const headers = schemaHeaders(DEFAULT_SCHEMA);
    expect(headers).toEqual(expect.arrayContaining(['Industry', 'Company size', 'Investment focus']));
    expect(resolveSchema(DEFAULT_SCHEMA, headers).ok).toBe(true);
  });
});

describe('suggestMapping (#76)', () => {
  it('keeps mapped headers that exist, leaves missing ones unmapped and resolves cleanly', () => {
    const headers = ['CRM ID', 'Name', 'LinkedIn', 'Business email', 'Business phone', 'Website', 'Review status', 'Last verified', 'Source'];
    const m = suggestMapping(DEFAULT_SCHEMA.columns, headers);
    expect(m).toEqual({ crmId: 'CRM ID', profileUrl: 'LinkedIn', name: 'Name', email: 'Business email', phone: 'Business phone', website: 'Website', source: 'Source', lastVerified: 'Last verified', reviewStatus: 'Review status' });
    expect(resolveSchema({ headerRow: 1, columns: m }, headers).ok).toBe(true);
  });

  it('recognizes common names for the ICP input and other columns, case- and space-insensitively', () => {
    const headers = ['  linkedin url ', 'Full name', 'Organisation', 'Job title', 'Sector', 'Headcount', 'Thesis', 'E-mail', 'Status'];
    expect(suggestMapping({}, headers)).toEqual({
      profileUrl: 'linkedin url',
      name: 'Full name',
      company: 'Organisation',
      role: 'Job title',
      industry: 'Sector',
      companySize: 'Headcount',
      investmentFocus: 'Thesis',
      email: 'E-mail',
      reviewStatus: 'Status',
    });
  });

  it('never maps an ambiguous (repeated) header or one header to two fields', () => {
    const m = suggestMapping({ crmId: 'ID', name: 'ID' }, ['ID', 'Name', 'Name', 'LinkedIn']);
    expect(m).toEqual({ crmId: 'ID', profileUrl: 'LinkedIn' });
    expect(resolveSchema({ headerRow: 1, columns: m }, ['ID', 'Name', 'Name', 'LinkedIn']).ok).toBe(true);
  });
});
