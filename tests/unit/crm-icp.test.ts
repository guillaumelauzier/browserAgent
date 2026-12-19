import { describe, expect, it } from 'vitest';
import { mentionsSensitiveTrait, parseCompanySize, segmentContact, validateTaxonomy, type IcpTaxonomy } from '../../src/crm/icp';

const taxonomy: IcpTaxonomy = {
  segments: [
    {
      id: 'vc-partners',
      label: 'VC partner',
      criteria: [
        { dimension: 'seniority', attribute: 'role', match: { anyOf: ['partner', 'general partner', 'managing director'] }, weight: 2 },
        { dimension: 'industry', attribute: 'industry', match: { anyOf: ['venture capital', 'private equity'] } },
      ],
    },
    {
      id: 'eu-fintech',
      label: 'EU fintech',
      criteria: [
        { dimension: 'industry', attribute: 'industry', match: { anyOf: ['fintech', 'payments'] } },
        { dimension: 'geography', attribute: 'location', match: { anyOf: ['berlin', 'paris', 'lyon', 'de', 'fr'] } },
        { dimension: 'companySize', attribute: 'companySize', match: { range: { min: 11, max: 500 } } },
      ],
      minMatches: 2,
    },
    { id: 'finance-leaders', label: 'Finance leader', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['cfo', 'chief financial officer', 'head of finance'] } }] },
  ],
};

describe('validateTaxonomy (#74)', () => {
  it('accepts professional criteria', () => {
    expect(validateTaxonomy(taxonomy)).toEqual([]);
  });

  it.each([
    ['label', { id: 'x', label: 'Women founders', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['founder'] } }] }],
    ['keyword age', { id: 'x', label: 'Young', criteria: [{ dimension: 'seniority', attribute: 'role', match: { anyOf: ['aged 25-35'] } }] }],
    ['religion', { id: 'x', label: 'Leads', criteria: [{ dimension: 'industry', attribute: 'industry', match: { anyOf: ['Catholic'] } }] }],
    ['politics', { id: 'x', label: 'Political donors', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['donor'] } }] }],
    ['health', { id: 'x', label: 'Leads', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['pregnancy'] } }] }],
    ['orientation', { id: 'lgbt-leads', label: 'Leads', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['ceo'] } }] }],
    ['ethnicity', { id: 'x', label: 'Leads', criteria: [{ dimension: 'geography', attribute: 'location', match: { anyOf: ['ethnic minority'] } }] }],
  ])('refuses sensitive-trait criteria (%s)', (_name, segment) => {
    const problems = validateTaxonomy({ segments: [segment as IcpTaxonomy['segments'][number]] });
    expect(problems.some((p) => /sensitive traits/.test(p.message))).toBe(true);
  });

  it('allows industry and place names that only overlap a trait word', () => {
    expect(mentionsSensitiveTrait('Healthcare')).toBeUndefined();
    expect(mentionsSensitiveTrait('United Arab Emirates')).toBeUndefined();
    expect(mentionsSensitiveTrait('Agency partner')).toBeUndefined();
    expect(mentionsSensitiveTrait('Gender')).toBe('gender');
  });

  it('returns validation messages for JSON of the wrong shape instead of throwing (#76, P5)', () => {
    const cases: unknown[] = [
      null,
      [],
      'segments',
      {},
      { segments: 'a' },
      { segments: [null] },
      { segments: [{ id: 'a', label: 'A' }] },
      { segments: [{ id: 1, label: ['A'], criteria: [] }] },
      { segments: [{ id: 'a', label: 'A', criteria: [null] }] },
      { segments: [{ id: 'a', label: 'A', criteria: [{ dimension: 'role', attribute: 'role' }] }] },
      { segments: [{ id: 'a', label: 'A', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: 'partner' } }] }] },
      { segments: [{ id: 'a', label: 'A', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: [1] } }] }] },
      { segments: [{ id: 'a', label: 'A', criteria: [{ dimension: 'companySize', attribute: 'companySize', match: { range: { min: '5' } } }] }] },
      { segments: [{ id: 'a', label: 'A', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['x'] }, weight: '2' }] }] },
    ];
    for (const t of cases) {
      let problems: { message: string }[] = [];
      expect(() => (problems = validateTaxonomy(t))).not.toThrow();
      expect(problems.length).toBeGreaterThan(0);
      for (const p of problems) expect(p.message).not.toMatch(/undefined|Cannot read/);
    }
    expect(validateTaxonomy({ segments: [{ id: 'a', label: 'A' }] }).map((p) => p.message)).toEqual(['A segment needs a "criteria" list.']);
  });

  it('rejects malformed taxonomies', () => {
    const bad = validateTaxonomy({
      segments: [
        { id: 'a', label: 'A', criteria: [] },
        { id: 'a', label: '', criteria: [{ dimension: 'role', attribute: 'role', match: { range: { min: 5, max: 1 } } }], minMatches: 3 },
        { id: 'b c', label: 'B', criteria: [{ dimension: 'mood' as 'role', attribute: 'age' as 'role', match: { anyOf: [''] } }] },
      ],
    }).map((p) => p.message);
    expect(bad).toEqual(
      expect.arrayContaining([
        'A segment needs at least one criterion.',
        'Duplicate segment id.',
        'Label must be 1–80 characters.',
        'Range min is above max.',
        'Ranges apply to company size only.',
        'minMatches must be between 1 and the number of criteria.',
        'Segment id must be letters, digits, - or _.',
        'Unknown dimension "mood".',
        'Unknown attribute "age".',
        'Keywords must be 1–80 characters.',
      ]),
    );
  });
});

describe('segmentContact (#74)', () => {
  it('multi-label with evidence and weighted confidence', () => {
    const s = segmentContact(taxonomy, { role: 'Managing Partner', industry: 'Venture Capital; Fintech', location: 'Lyon, FR', companySize: '51-200' });
    expect(s.tags).toEqual(['VC partner', 'EU fintech']);
    const vc = s.results[0]!;
    expect(vc).toMatchObject({ status: 'match', confidence: 1 });
    expect(vc.evidence).toEqual([
      { dimension: 'seniority', attribute: 'role', result: 'matched', rule: 'contains "partner"' },
      { dimension: 'industry', attribute: 'industry', result: 'matched', rule: 'contains "venture capital"' },
    ]);
    expect(s.results[1]!.evidence[2]).toMatchObject({ result: 'matched', rule: 'size in 11–500' });
    expect(s.results[2]!.status).toBe('no_match');
    expect(s.rationale).toContain('VC partner (100%) — matched role contains "partner"');
  });

  it('explicit unknown when data is missing; never a guess', () => {
    const s = segmentContact(taxonomy, { role: 'Partner' });
    expect(s.tags).toEqual([]);
    expect(s.unknown).toEqual(['VC partner', 'EU fintech']);
    expect(s.results[0]).toMatchObject({ status: 'unknown', confidence: 0.67 });
    expect(s.rationale).toContain('VC partner: unknown');
    expect(s.rationale).toContain('missing industry');
    expect(segmentContact(taxonomy, {}).tags).toEqual([]);
  });

  it('whole-word keyword matching, accent-insensitive', () => {
    expect(segmentContact(taxonomy, { role: 'Partnerships manager' }).results[0]!.evidence[0]!.result).toBe('not_matched');
    expect(segmentContact(taxonomy, { role: 'Directeur général, CFO' }).tags).toEqual(['Finance leader']);
  });

  it('parses company sizes', () => {
    expect(parseCompanySize('1,001-5,000 employees')).toBe(1001);
    expect(parseCompanySize('10k+')).toBe(10_000);
    expect(parseCompanySize('unknown')).toBeUndefined();
  });
});
