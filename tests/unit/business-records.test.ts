import { describe, expect, it } from 'vitest';
import { registrationKey } from '../../src/business/compare';
import { compareIdentity } from '../../src/business/identity';
import { KYB_REVIEW_MAX_AGE_MS, MAX_AGE_MS, assessField, kybState, recordRegistration } from '../../src/business/status';
import { BUSINESS_FIELDS, type BusinessRecord } from '../../src/business/types';
import { isRoleMailbox, validateBusinessRecord, type BusinessErrorCode } from '../../src/business/validate';
import {
  DAY, NOW, OPTIONS, PROVIDER, REG_A, REG_B, ROLE, completeKyb, corroborated, dissolved, owner, record, registry, registryUnavailable, renamed, sameNameElsewhere, site, subsidiaryOnParentDomain, thirdParty, withObservation,
} from '../fixtures/business/records';

const status = (r: BusinessRecord, f: (typeof BUSINESS_FIELDS)[number], now = NOW) => assessField(r, f, now).status;
const errors = (r: unknown, options = OPTIONS): [string, BusinessErrorCode][] => {
  const v = validateBusinessRecord(r, options);
  return v.ok ? [] : v.errors.map((e) => [e.path, e.code]);
};
/** The record with `path` ("a.b[0].c") set, for one-defect negatives. */
function put(r: BusinessRecord, path: string, value: unknown): unknown {
  const copy = structuredClone(r) as unknown as Record<string, unknown>;
  const keys = path.replace(/\[(\d+)\]/g, '.$1').split('.');
  const last = keys.pop()!;
  const at = keys.reduce<Record<string, unknown>>((o, k) => o[k] as Record<string, unknown>, copy);
  at[last] = value;
  return copy;
}

describe('field status is derived from evidence (#343)', () => {
  it('keeps every status distinct', () => {
    const r = corroborated();
    expect(status(r, 'legalName')).toBe('registry_corroborated');
    expect(status(r, 'products')).toBe('self_reported');
    expect(status(r, 'parent')).toBe('not_researched');
    expect(status(dissolved(), 'registrationStatus')).toBe('conflicting');
    expect(status(registryUnavailable(), 'registrationStatus')).toBe('unavailable');
    expect(status(record('x', { legalName: [thirdParty('a', 'Northwind Example Ltd')] }), 'legalName')).toBe('pending_review');
    expect(status(record('x', { products: [site('a', 'Old Router', { observedAt: NOW - 400 * DAY })] }), 'products')).toBe('stale');
  });

  it('changes with the injected time only', () => {
    const r = corroborated();
    const seen = r.fields.legalName![1]!.observedAt;
    expect(status(r, 'legalName', seen + MAX_AGE_MS.registry)).toBe('registry_corroborated');
    const later = assessField(r, 'legalName', seen + MAX_AGE_MS.registry + 1);
    expect(later.status).toBe('self_reported');
    expect(later.reasons).toContain('registry_stale');
    expect(status(r, 'legalName', seen - 10 * DAY)).toBe('pending_review');
  });

  it('counts a register entry only for the same authority, number and jurisdiction', () => {
    const near = [REG_B, { ...REG_A, number: '0012346' }, { ...REG_A, number: '12345' }, { ...REG_A, authority: 'example-registry-c' }, { ...REG_A, jurisdiction: 'XA-01' }];
    for (const other of near) {
      const r = record('x', { legalName: [site('a', 'Northwind Example Ltd'), registry('b', 'Northwind Example Ltd', other)], registration: [site('c', REG_A)] });
      const got = assessField(r, 'legalName', NOW);
      expect(got.status).toBe('self_reported');
      expect(got.reasons).toContain('other_registration');
      expect(got.excludedIds).toEqual(['b']);
    }
  });

  it('does not let a same-name register entry attach itself when the registration is unknown, partial or disputed', () => {
    const entry = [registry('n', 'Northwind Example Ltd', REG_A)];
    const only = record('x', { legalName: entry, registration: [registry('r', { ...REG_A }, REG_A)] });
    expect(recordRegistration(only, NOW)).toBeUndefined();
    expect([status(only, 'legalName'), status(only, 'registration')]).toEqual(['pending_review', 'pending_review']);
    expect(assessField(only, 'legalName', NOW).reasons).toContain('registration_unknown');

    const partial = record('x', { legalName: entry, registration: [site('c', { number: REG_A.number })] });
    expect(status(partial, 'legalName')).toBe('pending_review');
    const disputed = record('x', { legalName: entry, registration: [site('c', REG_A), owner('d', REG_B)] });
    expect([status(disputed, 'legalName'), status(disputed, 'registration')]).toEqual(['pending_review', 'conflicting']);
    // The owner naming the registration is the explicit human join.
    expect(status(record('x', { legalName: entry, registration: [owner('c', REG_A)] }), 'legalName')).toBe('registry_corroborated');
  });

  it('keeps every conflicting observation with its source', () => {
    const got = assessField(dissolved(), 'registrationStatus', NOW);
    expect(got.values).toEqual([
      { value: { state: 'active' }, status: 'self_reported', observationIds: ['rs-site'] },
      { value: { state: 'dissolved', since: '2026-01-31' }, status: 'registry_corroborated', observationIds: ['rs-reg'] },
    ]);
    const old = withObservation(corroborated(), 'legalName', site('ln-old', 'Eastwind Example Ltd', { observedAt: NOW - 300 * DAY }));
    const aged = assessField(old, 'legalName', NOW);
    expect(aged.status).toBe('registry_corroborated');
    expect(aged.reasons).toContain('older_value_differs');
    expect(aged.values.map((v) => v.status)).toEqual(['registry_corroborated', 'stale']);
  });

  it('gives a low-confidence match or a model reading no weight, but lets it raise a conflict', () => {
    for (const weak of [{ confidence: 'low' as const }, { method: 'model_extraction' as const }]) {
      const r = record('x', { registration: [site('c', REG_A)], legalName: [site('a', 'Northwind Example Ltd'), registry('b', 'Northwind Example Ltd', REG_A, weak)] });
      expect(status(r, 'legalName')).toBe('self_reported');
      expect(status(record('x', { products: [site('p', 'Example Router', weak)] }), 'products')).toBe('pending_review');
      expect(status(withObservation(corroborated(), 'country', site('z', 'XB', weak)), 'country')).toBe('conflicting');
    }
  });

  it('reports a set at its weakest current member and does not call different members a conflict', () => {
    const r = record('x', { registration: [site('c', REG_A)], tradingNames: [registry('a', 'Northwind', REG_A), site('b', 'Windy')] });
    const got = assessField(r, 'tradingNames', NOW);
    expect(got.status).toBe('self_reported');
    expect(got.values.map((v) => v.status)).toEqual(['registry_corroborated', 'self_reported']);
  });

  it('separates a register that could not be read from one that found nothing', () => {
    const r = registryUnavailable();
    expect(assessField(r, 'legalName', NOW)).toMatchObject({ status: 'self_reported', reasons: ['registry_unavailable'] });
    r.failedLookups[0]!.outcome = 'no_result';
    expect(assessField(r, 'legalName', NOW)).toMatchObject({ status: 'self_reported', reasons: ['registry_no_result'] });
    expect(kybState(r, NOW)).toEqual({ state: 'not_started' });
  });
});

describe('identity between records', () => {
  it('same name in two jurisdictions is two companies', () => {
    const got = compareIdentity(corroborated(), sameNameElsewhere(), NOW);
    expect(got.verdict).toBe('different_registration');
    expect(got.signals).toEqual(['same_name', 'different_jurisdiction']);
  });

  it('a renamed company is the same registration, with the disagreement still visible', () => {
    expect(compareIdentity(corroborated(), renamed(), NOW)).toEqual({ verdict: 'same_registration', signals: ['same_name', 'renamed', 'same_domain'] });
    const onlyNew = renamed();
    onlyNew.fields.legalName = onlyNew.fields.legalName!.slice(1);
    expect(compareIdentity(corroborated(), onlyNew, NOW)).toEqual({ verdict: 'same_registration', signals: ['renamed', 'same_domain'] });
    expect(assessField(renamed(), 'legalName', NOW)).toMatchObject({ status: 'conflicting', reasons: ['former_name'] });
    expect(renamed().fields.formerNames![0]!.value).toEqual({ name: 'Northwind Example Ltd', from: '2019-03-01', until: '2026-02-28' });
  });

  it('a copied number with an unconnected name is left to a person', () => {
    const r = record('x', { legalName: [site('a', 'Unrelated Example GmbH')], registration: [site('c', REG_A)] });
    expect(compareIdentity(corroborated(), r, NOW)).toEqual({ verdict: 'unresolved', signals: ['registration_not_corroborated', 'names_differ'] });
  });

  it('flags a dissolved registration without treating it as another company', () => {
    const got = compareIdentity(corroborated(), dissolved(), NOW);
    expect(got.verdict).toBe('same_registration');
    expect(got.signals).toContain('dissolved_registration');
  });

  it('a subsidiary on the parent domain is a different registration', () => {
    const [parent, child] = [corroborated(), subsidiaryOnParentDomain()];
    for (const [a, b] of [[parent, child], [child, parent]] as const) {
      expect(compareIdentity(a, b, NOW)).toEqual({ verdict: 'different_registration', signals: ['same_domain', 'parent_subsidiary'] });
    }
  });

  it('a shared domain or name never proves the same company', () => {
    const domainOnly = record('x', { officialDomain: [site('d', 'www.northwind.example.test')] });
    expect(compareIdentity(corroborated(), domainOnly, NOW)).toEqual({ verdict: 'unresolved', signals: ['same_domain'] });
    const twin = { ...corroborated(), fields: { ...corroborated().fields, registration: [] } };
    expect(compareIdentity(twin, structuredClone(twin), NOW).verdict).toBe('unresolved');
    expect(compareIdentity(domainOnly, record('y', { legalName: [site('a', 'Unrelated Example GmbH')] }), NOW)).toEqual({ verdict: 'no_match', signals: [] });
  });

  it('ignores spacing, dots and case in numbers but keeps leading zeros and dashes', () => {
    const key = (number: string) => registrationKey({ ...REG_A, number });
    expect(key('001 23.45a')).toBe(key('0012345A'));
    expect(key('12345')).not.toBe(key('0012345'));
    expect(key('1-23')).not.toBe(key('12-3'));
    expect(registrationKey({ number: '1' })).toBeUndefined();
  });
});

describe('KYB and individual review', () => {
  it('is never completed by evidence', () => {
    expect(kybState(corroborated(), NOW)).toEqual({ state: 'not_started' });
    expect(BUSINESS_FIELDS.every((f) => !f.toLowerCase().includes('approv'))).toBe(true);
    expect(errors(put(corroborated(), 'kyb', { status: 'complete' }))).toEqual([['kyb.review', 'unsupported_conclusion']]);
  });

  it('is completed by an authorized review citing the own register entry', () => {
    const r = { ...corroborated(), kyb: completeKyb() };
    expect(errors(r)).toEqual([]);
    expect(kybState(r, NOW)).toEqual({ state: 'complete' });
    // A dissolved company can be reviewed too: complete is not approval.
    expect(errors({ ...dissolved(), kyb: completeKyb() })).toEqual([]);
  });

  it('rejects a website, a domain, another register entry or a stale one as the basis', () => {
    const at = 'kyb.review.basis.observationIds';
    const bad: [BusinessRecord, string[]][] = [
      [corroborated(), ['ln-site', 'r-site']],
      [corroborated(), ['dom']],
      [corroborated(), []],
      [withObservation(corroborated(), 'legalName', registry('other', 'Northwind Example Ltd', REG_B)), ['other']],
      [withObservation(corroborated(), 'legalName', registry('old', 'Northwind Example Ltd', REG_A, { observedAt: NOW - 200 * DAY })), ['old']],
      [withObservation(corroborated(), 'legalName', registry('weak', 'Northwind Example Ltd', REG_A, { confidence: 'low' })), ['weak']],
    ];
    for (const [r, ids] of bad) expect(errors({ ...r, kyb: completeKyb(ids) })).toEqual([[at, 'unsupported_conclusion']]);
    expect(errors({ ...corroborated(), kyb: completeKyb(['ln-reg', 'gone']) })).toEqual([[`${at}[1]`, 'dangling_evidence']]);
    expect(errors({ ...corroborated(), kyb: completeKyb([7 as never, 'ln-reg']) })).toEqual([[`${at}[0]`, 'dangling_evidence']]);
    expect(errors({ ...corroborated(), kyb: completeKyb(['ln-reg'], NOW - 5 * DAY) }).every(([p, c]) => p === at && c === 'unsupported_conclusion')).toBe(true);
    expect(errors({ ...corroborated(), kyb: completeKyb(['ln-reg'], NOW - 5 * DAY) })).not.toEqual([]);
  });

  it('needs a configured reviewer role, a date and a note', () => {
    const r = { ...corroborated(), kyb: completeKyb() };
    expect(errors(r, { ...OPTIONS, reviewerRoles: [] })).toEqual([['kyb.review.reviewerRole', 'unsupported_conclusion']]);
    expect(validateBusinessRecord(r, { now: NOW }).ok).toBe(false);
    expect(errors(put(r, 'kyb.review.reviewedAt', undefined))).toEqual([['kyb.review.reviewedAt', 'invalid']]);
    expect(errors(put(r, 'kyb.review.basis.note', ' '))).toEqual([['kyb.review.basis.note', 'invalid']]);
    expect(errors(put(corroborated(), 'kyb', { ...completeKyb(), status: 'in_review' }))).toEqual([['kyb.review', 'unsupported_conclusion']]);
  });

  it('becomes due again when it expires or the evidence changes, and stays a valid record', () => {
    const r = { ...corroborated(), kyb: completeKyb() };
    const later = NOW + 30 * DAY;
    const after = (o: object) => ({ observedAt: later, ...o });
    expect(kybState(r, NOW + KYB_REVIEW_MAX_AGE_MS + 1)).toEqual({ state: 'review_due', reasons: ['review_expired'] });

    const refreshed = withObservation(r, 'legalName', registry('again', 'Northwind Example Ltd', REG_A, after({})));
    expect(kybState(refreshed, later)).toEqual({ state: 'complete' });
    const gone = withObservation(r, 'registrationStatus', registry('gone', { state: 'dissolved' }, REG_A, after({})));
    expect(kybState(gone, later)).toEqual({ state: 'review_due', reasons: ['evidence_changed'] });
    const moved = withObservation(r, 'registration', site('moved', REG_B, after({})));
    expect(kybState(moved, later)).toEqual({ state: 'review_due', reasons: ['evidence_changed'] });
    expect(errors(moved, { ...OPTIONS, now: later })).toEqual([]);
  });

  it('keeps only a provider reference and an authorized review for a person', () => {
    const check = { id: 'person-1', status: 'complete', provider: { id: PROVIDER, reference: 'case_8f3kq0zt' }, review: { reviewerRole: ROLE, reviewedAt: NOW } };
    const withCheck = (c: object) => ({ ...corroborated(), individualChecks: [c] });
    expect(errors(withCheck(check))).toEqual([]);
    expect(errors(withCheck({ id: 'person-1', status: 'pending' }))).toEqual([]);
    const { provider: _p, ...noProvider } = check;
    const { review: _r, ...noReview } = check;
    expect(errors(withCheck(noProvider))).toEqual([['individualChecks[0]', 'unsupported_conclusion']]);
    expect(errors(withCheck(noReview))).toEqual([['individualChecks[0]', 'unsupported_conclusion']]);
    expect(errors(withCheck(check), { ...OPTIONS, verificationProviders: [] })).toEqual([['individualChecks[0].provider.id', 'unsupported_conclusion']]);
    expect(errors(withCheck({ ...check, provider: { id: PROVIDER, reference: 'XA1234567' } }))).toEqual([['individualChecks[0].provider.reference', 'prohibited_data']]);
    expect(errors(withCheck({ ...check, passportNumber: 'X' }))).toEqual([['individualChecks[0].passportNumber', 'prohibited_data']]);
    expect(errors(withCheck({ ...check, name: 'X' }))).toEqual([['individualChecks[0].name', 'unknown_field']]);
  });
});

describe('validator', () => {
  it('accepts every fixture and returns a detached copy', () => {
    for (const make of [corroborated, sameNameElsewhere, renamed, dissolved, subsidiaryOnParentDomain, registryUnavailable]) {
      const input = make();
      const got = validateBusinessRecord(input, OPTIONS);
      expect(got).toEqual({ ok: true, record: input });
      if (got.ok) expect(got.record).not.toBe(input);
    }
  });

  it('rejects unknown versions, unknown keys and caller-set conclusions', () => {
    for (const v of [0, 2, '1', undefined]) expect(errors({ ...corroborated(), schemaVersion: v })).toEqual([['schemaVersion', 'unsupported_version']]);
    for (const k of ['verified', 'approved', 'status', 'riskScore']) expect(errors({ ...corroborated(), [k]: true })).toEqual([[k, 'unknown_field']]);
    expect(errors(put(corroborated(), 'fields.legalName[0].status', 'registry_corroborated'))).toEqual([['fields.legalName[0].status', 'unknown_field']]);
    expect(errors(put(corroborated(), 'fields.directors', []))).toEqual([['fields.directors', 'unknown_field']]);
    for (const v of [null, [], 'x']) expect(errors(v)).toEqual([['', 'invalid']]);
  });

  it('rejects identity data and sensitive attributes instead of dropping them', () => {
    for (const k of ['passport_no', 'dateOfBirth', 'nationalId', 'ethnicity', 'religion', 'healthStatus', 'homeAddress', 'personalEmail', 'mobilePhone'])
      expect(errors(put(corroborated(), `fields.legalName[0].${k}`, 'x'))).toEqual([[`fields.legalName[0].${k}`, 'prohibited_data']]);
    const texts = ['Passport no. XA1234567', 'date of birth: 4 March 1980', 'call 555 010 0199', 'jane@example.test', 'P<XAEXAMPLE<<JANE<<<<'];
    for (const t of texts) expect(errors(put(corroborated(), 'fields.products[0].value', t))).toEqual([['fields.products[0].value', 'prohibited_data']]);
    // Not personal data: a product about passports, and a numbered company.
    expect(errors(put(corroborated(), 'fields.products[0].value', 'Passport covers'))).toEqual([]);
    expect(errors(put(corroborated(), 'fields.tradingNames[0].value', '9123-4567 Example inc.'))).toEqual([]);
  });

  it('never repeats a rejected value or key content in a message', () => {
    const bad = put({ ...corroborated(), ['jane@example.test']: 1 } as never, 'fields.products[0].value', 'jane@example.test');
    const got = validateBusinessRecord(bad, OPTIONS);
    expect(got.ok).toBe(false);
    expect(JSON.stringify(got)).not.toContain('jane');
  });

  it('accepts role mailboxes and published fixed lines, not personal-looking contacts', () => {
    for (const ok of ['info', 'sales', 'sales-uk', 'press.office', 'Support', 'kontakt']) expect(isRoleMailbox(`${ok}@example.test`)).toBe(true);
    for (const no of ['jane', 'jane.doe', 'j.doe', 'jd', 'uk', 'sales.jane', 'jo.sales', 'northwind', 'info123']) expect(isRoleMailbox(`${no}@example.test`)).toBe(false);
    const ch = (value: unknown, extra: object = {}) => errors(put(corroborated(), 'fields.channels[0]', { ...site('ch1', value), ...extra })).map(([p, c]) => [p.replace('fields.channels[0].', ''), c]);
    expect(ch({ kind: 'email', value: 'jane.doe@northwind.example.test' })).toEqual([['value.value', 'prohibited_data']]);
    const phone = { kind: 'phone', value: '+1 555 010 0100', line: 'toll_free', purpose: 'support' };
    expect(ch(phone)).toEqual([]);
    expect(ch({ ...phone, line: 'mobile' })).toEqual([['value.line', 'prohibited_data']]);
    expect(ch({ ...phone, line: undefined })).toEqual([['value.line', 'prohibited_data']]);
    expect(ch({ ...phone, value: '+44 7700 900123' })).toEqual([['value.value', 'prohibited_data']]);
    expect(ch({ ...phone, purpose: undefined })).toEqual([['value.purpose', 'invalid']]);
    expect(ch({ kind: 'social_page', value: 'https://www.linkedin.com/company/example' })).toEqual([]);
    expect(ch({ kind: 'social_page', value: 'https://www.linkedin.com/in/example-person' })).toEqual([['value.value', 'prohibited_data']]);
    expect(ch(phone, { sourceType: 'third_party', url: 'https://directory.example.net/' })).toEqual([['sourceType', 'prohibited_data']]);
  });

  it('requires provenance on every observation', () => {
    for (const k of ['url', 'locator', 'observedAt', 'method', 'sourceType', 'confidence', 'id']) {
      expect(errors(put(corroborated(), `fields.country[0].${k}`, undefined)).map(([p]) => p)).toContain(`fields.country[0].${k}`);
    }
    for (const url of ['http://localhost/x', 'javascript:alert(1)', 'https://user:pw@example.test/', 'http://10.0.0.1/']) expect(errors(put(corroborated(), 'fields.country[1].url', url))).toEqual([['fields.country[1].url', 'invalid']]);
    expect(errors(put(corroborated(), 'fields.country[1].url', 'https://example.org/?q=jane%40example.test'))).toEqual([['fields.country[1].url', 'prohibited_data']]);
    expect(errors(put(corroborated(), 'fields.country[0].observedAt', NOW + DAY))).toEqual([['fields.country[0].observedAt', 'invalid']]);
    expect(errors(put(corroborated(), 'fields.country[0].id', 'ln-reg'))).toEqual([['fields.country[0].id', 'duplicate_id']]);
    expect(errors(withObservation(corroborated(), 'parent', owner('o', { name: 'Example Holding' })))).toEqual([]);
  });

  it('rejects a source that cannot support what it is said to support', () => {
    const cases: [string, unknown][] = [
      ['fields.legalName[0].url', 'https://northwind-example.net/imprint'], // a lookalike speaking as the company
      ['fields.legalName[1].url', 'https://northwind.example.test/registry'], // the company speaking as the register
      ['fields.legalName[0].registryEntry', REG_A], // a website claiming a register entry
      ['fields.registration[1].value', REG_B], // an entry vouching for another number
    ];
    for (const [path, value] of cases) expect(errors(put(corroborated(), path, value))).toEqual([[path, 'unsupported_conclusion']]);
    expect(errors(put(corroborated(), 'fields.legalName[1].registryEntry', undefined))).toEqual([['fields.legalName[1].registryEntry', 'invalid']]);
    expect(errors(put(corroborated(), 'fields.legalName[0].method', 'registry_lookup'))).toEqual([['fields.legalName[0].method', 'invalid']]);
  });
});
