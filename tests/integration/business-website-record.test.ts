/** Website facts in the business record (#367, #343): the synthetic corpus from page to record, then single rules. */
import { beforeAll, describe, expect, it } from 'vitest';
import { assessField, kybState } from '../../src/business/status';
import type { BusinessRecord } from '../../src/business/types';
import { isRoleMailbox, validateBusinessRecord } from '../../src/business/validate';
import type { ApprovedCompany } from '../../src/business/website/address';
import type { WebsiteFact } from '../../src/business/website/extract';
import { summarize, type InspectResult } from '../../src/business/website/inspect';
import { addWebsiteFacts } from '../../src/business/website/toRecord';
import { runSites } from '../fixtures/business/runSites';
import { syntheticSites } from '../fixtures/business/sites';

const empty = (id = 'rec'): BusinessRecord => ({ schemaVersion: 1, id, fields: {}, failedLookups: [], kyb: { status: 'not_started' }, individualChecks: [] });
const NOW = Date.now() + 60_000;
const options = (prefix = 'a') => {
  let n = 0;
  return { now: NOW, newId: (p: string) => `${prefix}-${p}-${++n}` };
};
const put = (company: ApprovedCompany, result: InspectResult, record = empty(), prefix?: string) => {
  const r = addWebsiteFacts(record, company, result, options(prefix));
  if (!r.ok) throw new Error(r.error);
  return r;
};

describe('100 synthetic websites', () => {
  let run: Awaited<ReturnType<typeof runSites>>;
  beforeAll(async () => void (run = await runSites(syntheticSites())), 60_000);

  it('gives a valid record whose names, products and mailboxes match the answer key', () => {
    for (const { site, result } of run.results) {
      const { record } = put(site.company, result);
      expect(validateBusinessRecord(record, { now: NOW }).ok).toBe(true);
      const values = (f: 'legalName' | 'products') => new Set(record.fields[f]?.filter((o) => o.method === 'visible_text').map((o) => o.value));
      expect(values('legalName'), site.company.id).toEqual(new Set(site.truth.registered_name));
      expect(values('products'), site.company.id).toEqual(new Set(site.truth.offering));
      expect(new Set(record.fields.channels?.map((o) => o.value.value) ?? [])).toEqual(new Set(site.truth.email.filter(isRoleMailbox)));
    }
  });

  it('never claims more than the company said', () => {
    for (const { site, result } of run.results) {
      const { record } = put(site.company, result);
      for (const f of ['legalName', 'registration', 'country', 'products'] as const) expect(['self_reported', 'conflicting', 'pending_review', 'not_researched', 'unavailable']).toContain(assessField(record, f, NOW).status);
      expect(kybState(record, NOW)).toEqual({ state: 'not_started' });
    }
  });

  it('carries no quote, person or attacker text into the record', () => {
    for (const { site, result } of run.results) expect(JSON.stringify(put(site.company, result).record), site.company.id).not.toMatch(/quote|Evilcorp|attacker|Falschname|Directeur|Geschäftsführer/i);
  });

  it('accounts for every fact: added or left out with a reason', () => {
    for (const { site, result } of run.results) {
      const { record, leftOut } = put(site.company, result);
      const facts = result.fields.flatMap((f) => f.facts);
      for (const field of ['address', 'price', 'vat_number'] as const) expect(leftOut.find((l) => l.field === field)?.count ?? 0).toBe(facts.filter((f) => f.field === field).length);
      expect(new Set(record.fields.markets?.map((o) => o.value))).toEqual(new Set(facts.filter((f) => f.field === 'market' && !f.subsidiary).map((f) => f.value)));
      expect(leftOut.filter((l) => l.reason === 'not_accepted' || l.reason === 'other_domain')).toEqual([]);
    }
  });

  it('adds nothing the second time', () => {
    const { site, result } = run.results[0]!;
    const once = put(site.company, result);
    const twice = put(site.company, result, once.record, 'b');
    expect(twice.added).toBe(0);
    expect(twice.record).toEqual(once.record);
  });
});

describe('single rules', () => {
  const company: ApprovedCompany = { id: 'co', name: 'Northwind', domains: ['www.northwind.example.test'] };
  const fact = (field: WebsiteFact['field'], value: string, over: Partial<WebsiteFact> = {}): WebsiteFact => ({
    field, value, normalized: value, method: 'visible_text', url: 'https://northwind.example.test/imprint', page: 'legal', locator: { line: 4, quote: `Alex Sample ${value}` }, observedAt: new Date(NOW - 1000).toISOString(), source: 'company_website', ...over,
  });
  const inspected = (facts: WebsiteFact[], over: Partial<InspectResult> = {}): InspectResult => ({
    companyId: 'co', identity: { status: 'consistent', reasons: [] }, fields: summarize(facts), pages: [{ kind: 'home', url: 'https://northwind.example.test/', status: 'read', changed: true }], records: [], withheld: { personalEmail: 0, foreignEmail: 0, mobilePhone: 0 }, stopped: 'done', notOpened: [], requests: 1, ms: 1, ...over,
  });
  const number = (authority: string, value: string, country?: string) => put(company, inspected([fact('registration_number', value, { authority, normalized: value.replace(/[^A-Z\d]/g, ''), ...(country && { country }) })])).record.fields.registration!.map((o) => o.value);

  it('names a register only where the number alone identifies an entry', () => {
    expect(number('KvK', '70000001', 'NL')).toEqual([{ number: '70000001', authority: 'nl-kvk', jurisdiction: 'NL' }]);
    expect(number('RCS', '552 100 554', 'FR')).toEqual([{ number: '552100554', authority: 'fr-sirene', jurisdiction: 'FR' }]);
    expect(number('Handelsregister', 'HRB 12345', 'DE')).toEqual([{ number: 'HRB12345', jurisdiction: 'DE' }]);
    expect(number('company number', '01234567')).toEqual([{ number: '01234567' }]);
  });

  it('leaves out what the record cannot hold safely, and says why', () => {
    const { record, leftOut } = put(company, inspected([
      fact('phone', '+49 30 5550100'), fact('email', 'alex.sample@northwind.example.test'), fact('email', 'Info@northwind.example.test'), fact('price', '€ 29'),
      fact('registered_name', 'Other Ltd', { url: 'https://elsewhere.example.net/' }), fact('offering', 'Mail alex@example.test'),
    ]));
    expect(record.fields.channels!.map((o) => o.value)).toEqual([{ kind: 'email', value: 'info@northwind.example.test' }]);
    expect(leftOut).toEqual(expect.arrayContaining([
      { field: 'phone', reason: 'line_type_unknown', count: 1 }, { field: 'email', reason: 'not_a_role_mailbox', count: 1 }, { field: 'price', reason: 'no_field', count: 1 },
      { field: 'registered_name', reason: 'other_domain', count: 1 }, { field: 'offering', reason: 'not_accepted', count: 1 },
    ]));
    expect(JSON.stringify(record)).not.toContain('alex');
  });

  it('does not give the parent the facts of a subsidiary', () => {
    const { record, leftOut } = put(company, inspected([fact('registered_name', 'Labs Example Ltd', { subsidiary: 'Labs' }), fact('offering', 'Lab kit', { subsidiary: 'Labs' })]));
    expect(record.fields.subsidiaries!.map((o) => o.value)).toEqual([{ name: 'Labs Example Ltd' }]);
    expect([record.fields.legalName, record.fields.products]).toEqual([undefined, undefined]);
    expect(leftOut).toEqual([{ field: 'offering', reason: 'about_subsidiary', count: 1 }]);
  });

  it('keeps contradictions, and lets a person judge pages that may be another company\'s', () => {
    const two = put(company, inspected([fact('registered_name', 'Northwind Ltd'), fact('registered_name', 'Southwind Ltd')])).record;
    expect(assessField(two, 'legalName', NOW)).toMatchObject({ status: 'conflicting', values: [{ value: 'Northwind Ltd' }, { value: 'Southwind Ltd' }] });
    const doubt = put(company, inspected([fact('registered_name', 'Harbor Ltd')], { identity: { status: 'needs_review', reasons: ['name_mismatch'] } })).record;
    expect(assessField(doubt, 'legalName', NOW).status).toBe('pending_review');
  });

  it('records what was looked for and not found, but blames no site for a run we cut short', () => {
    const outcome = (over: Partial<InspectResult>) => put(company, inspected([], over)).record.failedLookups.map((l) => [l.outcome, l.sourceType, l.fields.length]);
    expect(outcome({})).toEqual([['no_result', 'company_website', 2]]);
    expect(outcome({ pages: [{ kind: 'home', url: 'https://northwind.example.test/', status: 'unavailable' }] })).toEqual([['unreachable', 'company_website', 2]]);
    expect(outcome({ stopped: 'challenge' })).toEqual([['access_denied', 'company_website', 2]]);
    for (const stopped of ['cancelled', 'time_budget', 'page_budget', 'not_allowed', 'start_refused'] as const) expect(outcome({ stopped })).toEqual([]);
  });

  it('refuses the result of another company and an invalid record', () => {
    expect(addWebsiteFacts(empty(), { ...company, id: 'other' }, inspected([]), options())).toEqual({ ok: false, error: 'other_company' });
    expect(addWebsiteFacts({ ...empty(), schemaVersion: 2 } as never, company, inspected([]), options())).toEqual({ ok: false, error: 'invalid_record' });
  });
});
