import { describe, expect, it } from 'vitest';
import { checkRegistries, emptyLedger, type CheckLedger, type CheckOptions } from '../../src/business/registry/check';
import { completeIndividualCheck, expireIndividualChecks, planHandoff, recordHandoff, type VerificationChannel } from '../../src/business/registry/individuals';
import { compareNames } from '../../src/business/registry/names';
import { decide, reviewQueue, type DecisionInput } from '../../src/business/registry/queue';
import { RegistryError, type RegistryAdapter } from '../../src/business/registry/source';
import { assessField, kybState } from '../../src/business/status';
import type { BusinessRecord, RegistrationClaim } from '../../src/business/types';
import { DAY, NOW, OPTIONS, PROVIDER, REG_A, ROLE, owner, record, site, withObservation } from '../fixtures/business/records';
import { EXTRACT_A, SOURCE_A, extract, registerA, registerB } from '../fixtures/business/registry';

const ids = () => {
  let n = 0;
  return (p: string) => `${p}-${++n}`;
};
const options = (adapters: RegistryAdapter[], over: Partial<CheckOptions> = {}): CheckOptions => ({ ...OPTIONS, adapters, newId: ids(), ...over });
const company = (name: string | undefined, registration: RegistrationClaim | undefined, extra: BusinessRecord['fields'] = {}) =>
  record('company', {
    officialDomain: [site('dom', 'northwind.example.test')],
    ...(name ? { legalName: [site('ln', name)] } : {}),
    ...(registration ? { registration: [site('rg', registration)] } : {}),
    ...extra,
  });
const run = (r: BusinessRecord, adapters: RegistryAdapter[] = [registerA()], over: Partial<CheckOptions> = {}, ledger: CheckLedger = emptyLedger()) => checkRegistries(r, ledger, options(adapters, over));
const open = (s: { record: BusinessRecord; ledger: CheckLedger }, now = NOW) => reviewQueue(s.record, s.ledger, now).open.map((i) => i.id);
const settle = (s: { record: BusinessRecord; ledger: CheckLedger }, input: Partial<DecisionInput> & Pick<DecisionInput, 'itemId' | 'verdict'>, over = {}) => {
  const q = reviewQueue(s.record, s.ledger, NOW);
  const item = [...q.open, ...q.settled].find((i) => i.id === input.itemId);
  return decide(s.record, s.ledger, { reviewerRole: ROLE, evidenceIds: item?.evidenceIds ?? [], note: 'Compared with the imprint.', ...input }, { ...OPTIONS, newId: (p) => `${p}-d${s.ledger.decisions.length + 1}`, ...over });
};
const done = (r: ReturnType<typeof decide>) => {
  if (!r.ok) throw new Error(r.error);
  return r;
};

describe('joining a register entry', () => {
  it('joins the same register, jurisdiction and number, and keeps version, data date and retrieval time', async () => {
    const s = await run(company('Northwind Example Ltd', REG_A));
    expect(s.ledger.checks).toMatchObject([{ outcome: 'joined', sourceVersion: 'edition 2026-06', asOf: NOW - 10 * DAY, retrievedAt: NOW, authority: 'example-registry-a' }]);
    for (const f of ['legalName', 'registration', 'registrationStatus'] as const) expect(assessField(s.record, f, NOW).status).toBe('registry_corroborated');
    const added = s.ledger.checks[0]!.observationIds;
    expect(added).toHaveLength(4);
    const all = Object.values(s.record.fields).flat();
    // The observation is as old as the extract, not as new as the import.
    expect(all.filter((o) => added.includes(o.id)).every((o) => o.observedAt === NOW - 10 * DAY && o.locator === 'row 2')).toBe(true);
    expect(open(s)).toEqual([]);
    expect(kybState(s.record, NOW)).toEqual({ state: 'not_started' });
  });

  it('never carries over a column that was not mapped', async () => {
    const s = await run(company('Twin Example Ltd', { number: '0091111' }));
    expect(JSON.stringify(s)).not.toContain('Sample');
  });

  it('holds back a false positive: the number matches but the name is another company', async () => {
    const s = await run(company('Northwind Example Ltd', { ...REG_A, number: '0055555' }));
    expect(s.record.fields.legalName).toHaveLength(1);
    expect(s.ledger.candidates).toMatchObject([{ signals: ['number_matches', 'names_differ'] }]);
    expect(open(s)).toContain('possible_match:XA|example-registry-a|0055555:Harbor Unrelated Works Ltd');
  });

  it('holds back an entry when the record has no name to compare', async () => {
    const s = await run(company(undefined, REG_A));
    expect(s.ledger.candidates[0]!.signals).toEqual(['number_matches', 'name_unknown']);
    expect(s.record.fields.legalName).toBeUndefined();
  });

  it('treats a number without a register as a partial match', async () => {
    const s = await run(company('Northwind Example Ltd', { number: '0012345' }));
    expect(s.record.fields.registrationStatus).toBeUndefined();
    expect(s.ledger.checks[0]!.outcome).toBe('candidates');
    expect(open(s)).toEqual(expect.arrayContaining(['missing_identifier:registration', 'possible_match:XA|example-registry-a|0012345:Northwind Example Ltd', 'possible_match:XA|example-registry-a|0012346:Northwind Example GmbH']));
  });

  it('does not join the same name and number from another jurisdiction', async () => {
    const own = await run(company('Northwind Example Ltd', REG_A), [registerB()]);
    expect(own.ledger.candidates).toEqual([]);
    expect(own.record.failedLookups).toMatchObject([{ outcome: 'not_offered' }]);

    const partial = await run(company('Northwind Example Ltd', { number: '0012345', jurisdiction: 'XA' }), [registerB()]);
    expect(partial.ledger.candidates).toMatchObject([{ signals: ['number_matches', 'name_matches', 'jurisdiction_differs'] }]);
    expect(partial.record.fields.registrationStatus).toBeUndefined();
  });

  it('does not choose between two entries under one number', async () => {
    const s = await run(company('Twin Example Ltd', { ...REG_A, number: '0091111' }));
    expect(s.ledger.candidates.map((c) => c.signals)).toEqual([expect.arrayContaining(['duplicate_number']), expect.arrayContaining(['duplicate_number'])]);
    expect(s.record.fields.registrationStatus).toBeUndefined();
  });

  it('offers an entry found by name when the number is unknown to the register', async () => {
    const s = await run(company('Northwind Example Ltd', { ...REG_A, number: '0012399' }));
    expect(s.record.failedLookups).toMatchObject([{ outcome: 'no_result' }]);
    expect(s.ledger.candidates[0]).toMatchObject({ entry: { registration: REG_A }, signals: ['number_differs', 'name_matches'] });
    expect(open(s)).toContain('no_register_entry:registration');
  });

  it('joins a renamed company and shows both names', async () => {
    const s = await run(company('Eastwind Example Ltd', { ...REG_A, number: '0077777' }));
    expect(s.ledger.checks[0]!.outcome).toBe('joined');
    expect(assessField(s.record, 'legalName', NOW)).toMatchObject({ status: 'conflicting', reasons: ['former_name'] });
    expect(open(s)).toEqual(['conflict:legalName']);
  });

  it('refuses a reply that speaks for another register, or about the future', async () => {
    const lying = (over: object, version = 'v1', asOf = NOW - DAY): RegistryAdapter => ({
      source: SOURCE_A,
      find: async () => ({ sourceVersion: version, asOf, entries: [{ registration: { ...REG_A, ...over }, legalName: 'Northwind Example Ltd', formerNames: [], locator: 'row 2', notes: [] }] }),
    });
    for (const a of [lying({ authority: 'example-registry-b' }), lying({ jurisdiction: 'XB' }), lying({}, ''), lying({}, 'v1', NOW + DAY)]) {
      const s = await run(company('Northwind Example Ltd', REG_A), [a]);
      expect(s.ledger.checks.at(-1)!.outcome).toBe('entry_rejected');
      expect(s.record.fields.legalName).toHaveLength(1);
    }
  });

  it('adds nothing when one field of the entry is not allowed in a record', async () => {
    const a = registerA();
    const s = await run(company('Northwind Example Ltd', REG_A), [
      { ...a, find: async (q, sig) => { const r = await a.find(q, sig); r.entries.forEach((e) => (e.formerNames = [{ name: 'Alex, alex@example.test' }])); return r; } },
    ]);
    expect(s.ledger.checks[0]).toMatchObject({ outcome: 'entry_rejected', observationIds: [] });
    expect(s.record.fields.registrationStatus).toBeUndefined();
  });

  it('counts the same snapshot once', async () => {
    const once = await run(company('Northwind Example Ltd', REG_A));
    const o = options([registerA()], { newId: (p) => `${p}-again-${Math.random().toString(36).slice(2)}` });
    const twice = await checkRegistries(once.record, once.ledger, o);
    expect(twice.record.fields).toEqual(once.record.fields);
    expect(twice.ledger.checks).toHaveLength(2);
  });
});

describe('sources', () => {
  it('records an outage and keeps what was known', async () => {
    const down = (e: unknown): RegistryAdapter => ({ source: SOURCE_A, find: async () => { throw e; } });
    const r = company('Northwind Example Ltd', REG_A);
    const s = await run(r, [down(new Error('boom'))]);
    expect(s.record.failedLookups).toMatchObject([{ outcome: 'unreachable', sourceType: 'registry' }]);
    expect(s.record.fields).toEqual(r.fields);
    expect(open(s)).toEqual(['source_unavailable:registration']);
    expect((await run(r, [down(new RegistryError('access_denied', 'closed'))])).record.failedLookups).toMatchObject([{ outcome: 'access_denied' }]);
  });

  it('stops waiting for a source that never answers', async () => {
    const s = await run(company('Northwind Example Ltd', REG_A), [{ source: SOURCE_A, find: () => new Promise(() => {}) }], { timeoutMs: 20 });
    expect(s.record.failedLookups).toMatchObject([{ outcome: 'unreachable' }]);
  });

  it('records nothing when the reviewer cancels', async () => {
    const c = new AbortController();
    const pending = run(company('Northwind Example Ltd', REG_A), [{ source: SOURCE_A, find: () => new Promise(() => {}) }], { signal: c.signal });
    c.abort();
    expect((await pending).record.failedLookups).toEqual([]);
  });

  it('does not ask a paid source, unless allowed for this run', async () => {
    let calls = 0;
    const a = registerA();
    const paid: RegistryAdapter = { source: { ...SOURCE_A, paid: true }, find: (q, s) => (calls++, a.find(q, s)) };
    const s = await run(company('Northwind Example Ltd', REG_A), [paid]);
    expect([calls, s.record.failedLookups[0]!.outcome]).toEqual([0, 'not_offered']);
    await run(company('Northwind Example Ltd', REG_A), [paid], { allowPaid: true });
    expect(calls).toBe(1);
  });

  it('shows an outdated register as expired, never as corroborated', async () => {
    const s = await run(company('Northwind Example Ltd', REG_A), [registerA({ asOf: NOW - 200 * DAY })]);
    expect(assessField(s.record, 'legalName', NOW)).toMatchObject({ status: 'self_reported', reasons: ['registry_stale'] });
    expect(open(s)).toEqual(expect.arrayContaining(['expired:legalName', 'expired:registration', 'expired:registrationStatus']));
  });
});

describe('an official extract', () => {
  const error = (text: string, over = {}) => {
    const r = extract(text, over);
    return r.ok ? '' : r.error;
  };
  it('needs a version, a date, known columns and rows', () => {
    expect(error(EXTRACT_A, { sourceVersion: ' ' })).toMatch(/version/);
    expect(error(EXTRACT_A, { asOf: NOW + DAY })).toMatch(/date/);
    expect(error(EXTRACT_A.replace('Company', 'Firm'))).toMatch(/no column "Company"/);
    expect(error(EXTRACT_A.replace('Director', 'Company'))).toMatch(/more than one column/);
    expect(error('Entry No;Company\n', { columns: { number: 'Entry No', legalName: 'Company' } })).toMatch(/no rows/);
    expect(error(EXTRACT_A, { source: { ...SOURCE_A, access: 'lookup' } })).toMatch(/not approved/);
  });

  it('skips rows with shifted cells and reports what it could not read', async () => {
    const r = extract();
    expect(r).toMatchObject({ ok: true, rows: 8, skipped: 1 });
    const s = await run(company('Odd Example Ltd', { ...REG_A, number: '0092222' }));
    expect(s.ledger.checks[0]).toMatchObject({ outcome: 'joined', notes: ['status_not_understood', 'country_not_understood'] });
    expect(s.record.fields.registrationStatus).toBeUndefined();
  });

  it('finds a number in 100,000 rows quickly', async () => {
    const text = `Entry No;Company\n${Array.from({ length: 100_000 }, (_, i) => `${i + 1_000_000};Company ${i} Example Ltd`).join('\n')}`;
    const r = extract(text, { columns: { number: 'Entry No', legalName: 'Company' } });
    if (!r.ok) throw new Error(r.error);
    const t = performance.now();
    expect((await r.adapter.find({ number: '1099999' }, new AbortController().signal)).entries).toHaveLength(1);
    expect(performance.now() - t).toBeLessThan(200);
  });
});

it('compares names without treating similar as same', () => {
  expect(compareNames('Northwind Example Ltd.', 'NORTHWIND  example ltd')).toBe('same');
  expect(compareNames('Northwind Example Ltd', 'Northwind Example GmbH')).toBe('legal_form_differs');
  expect(compareNames('Café Nord SA', 'Cafe Nord SARL')).toBe('legal_form_differs');
  expect(compareNames('Northwind Example', 'Nortwind Example')).toBe('similar');
  expect(compareNames('Northwind Labs', 'Northwind Works')).toBe('different');
  expect(compareNames('Acme', 'Acne')).toBe('different');
  expect(compareNames('Limited', 'Ltd')).toBe('different');
});

describe('review queue', () => {
  const partial = () => run(company('Northwind Example Ltd', { number: '0012345' }));
  const match = 'possible_match:XA|example-registry-a|0012345:Northwind Example Ltd';

  it('joins after a person confirms the entry, on the next check', async () => {
    const s = await partial();
    const d = done(settle(s, { itemId: match, verdict: 'same_entity' }));
    expect(d.record.fields.registration!.at(-1)).toMatchObject({ sourceType: 'owner', value: REG_A });
    expect(assessField(d.record, 'legalName', NOW).status).toBe('self_reported');
    const again = await checkRegistries(d.record, d.ledger, options([registerA()], { newId: (p) => `${p}-n${Math.random().toString(36).slice(2)}` }));
    expect(assessField(again.record, 'legalName', NOW).status).toBe('registry_corroborated');
    expect(open(again)).not.toContain('missing_identifier:registration');
  });

  it('records who decided, when, on what evidence and why', async () => {
    const s = await partial();
    const d = done(settle(s, { itemId: match, verdict: 'different_entity', note: 'Other town and trade.' }));
    expect(d.ledger.decisions).toMatchObject([{ reviewerRole: ROLE, decidedAt: NOW, verdict: 'different_entity', evidenceIds: s.ledger.candidates.filter((c) => c.entry.registration.number === '0012345').map((c) => c.id), note: 'Other town and trade.' }]);
    expect(open(d)).not.toContain(match);
    // A rejected entry stays rejected, even when the site later states its number in full.
    const later = await run(withObservation(d.record, 'registration', owner('own', REG_A)), [registerA()], {}, d.ledger);
    expect(later.record.fields.registrationStatus).toBeUndefined();
  });

  it('keeps an undecided item open and its history visible; a later decision counts', async () => {
    const s = await partial();
    const one = done(settle(s, { itemId: match, verdict: 'needs_evidence', evidenceIds: [] }));
    expect(reviewQueue(one.record, one.ledger, NOW).open.find((i) => i.id === match)!.history).toHaveLength(1);
    const two = done(settle(one, { itemId: match, verdict: 'different_entity' }));
    const three = done(settle(two, { itemId: match, verdict: 'needs_evidence' }));
    expect(three.ledger.decisions.map((x) => x.verdict)).toEqual(['needs_evidence', 'different_entity', 'needs_evidence']);
    expect(open(three)).toContain(match);
  });

  it('settles a conflict without hiding it, and opens it again for a new value', async () => {
    const s = await run(company('Eastwind Example Ltd', { ...REG_A, number: '0077777' }));
    const item = reviewQueue(s.record, s.ledger, NOW).open[0]!;
    const acceptedId = s.record.fields.legalName!.find((o) => o.sourceType === 'registry')!.id;
    const d = done(settle(s, { itemId: item.id, verdict: 'accept_value', acceptedId }));
    expect(open(d)).toEqual([]);
    expect(assessField(d.record, 'legalName', NOW).status).toBe('conflicting');
    // The same value seen again changes nothing; another value does.
    const same = withObservation(d.record, 'legalName', site('ln2', 'Eastwind Example Ltd'));
    expect(open({ ...d, record: same })).toEqual([]);
    const other = withObservation(d.record, 'legalName', site('ln3', 'Westwind Example Ltd'));
    expect(open({ ...d, record: other })).toEqual(['conflict:legalName']);
    expect(reviewQueue(d.record, d.ledger, NOW + 60 * DAY).open).toEqual([]);
  });

  it('states that a registration is not active, without a conclusion', async () => {
    const s = await run(company('Dissolved Example Ltd', { ...REG_A, number: '0088888' }));
    expect(open(s)).toEqual(['registration_not_active:dissolved']);
    expect(kybState(s.record, NOW).state).toBe('not_started');
    expect(open(done(settle(s, { itemId: 'registration_not_active:dissolved', verdict: 'noted' })))).toEqual([]);
  });

  it('gives no verdict that approves, rejects or closes a gap in the evidence', async () => {
    const s = await run(company('Northwind Example Ltd', undefined), []);
    for (const verdict of ['noted', 'accept_value', 'same_entity', 'different_entity'] as const)
      for (const itemId of ['missing_identifier:registration', 'source_unavailable:registration']) expect(settle(s, { itemId, verdict })).toEqual({ ok: false, error: 'verdict_not_allowed' });
  });

  it('refuses a decision without role, evidence or a clean note', async () => {
    const s = await partial();
    const base = { itemId: match, verdict: 'same_entity' as const };
    expect(settle(s, { ...base, reviewerRole: 'someone' })).toMatchObject({ error: 'role_not_authorized' });
    expect(settle(s, base, { reviewerRoles: undefined })).toMatchObject({ error: 'role_not_authorized' });
    expect(settle(s, { ...base, evidenceIds: [] })).toMatchObject({ error: 'evidence_missing' });
    expect(settle(s, { ...base, evidenceIds: ['ln'] })).toMatchObject({ error: 'evidence_missing' });
    expect(settle(s, { ...base, evidenceIds: ['nope'] })).toMatchObject({ error: 'evidence_unknown' });
    expect(settle(s, { ...base, itemId: 'conflict:country' })).toMatchObject({ error: 'unknown_item' });
    for (const note of ['', 'Ask alex@example.test', 'passport no. X1234567', 'x'.repeat(501)]) expect(settle(s, { ...base, note })).toMatchObject({ error: 'note_not_allowed' });
  });
});

describe('checks of individuals', () => {
  const channels: VerificationChannel[] = [
    { id: PROVIDER, startUrl: 'https://verify.example.org/cases', paid: false, countries: ['XA'] },
    { id: 'example-paid', startUrl: 'https://paid.example.org/', paid: true, countries: ['XA'] },
    { id: 'example-query', startUrl: 'https://q.example.org/?name=x', paid: false, countries: ['XA'] },
    { id: 'not-approved', startUrl: 'https://n.example.org/', paid: false, countries: ['XA'] },
  ];
  const o = { ...OPTIONS, verificationProviders: [PROVIDER, 'example-paid', 'example-query'] };
  const plan = (channelId: string, over = {}) => planHandoff(channels, { channelId, country: 'XA', reviewerRole: ROLE, ...over }, o);

  it('gives the reviewer a start page only for an approved, supported and unpaid channel', () => {
    expect(plan(PROVIDER)).toEqual({ ok: true, startUrl: 'https://verify.example.org/cases' });
    expect(plan(PROVIDER, { country: 'XB' })).toEqual({ ok: false, reason: 'country_not_supported' });
    expect(plan(PROVIDER, { reviewerRole: 'someone' })).toEqual({ ok: false, reason: 'role_not_authorized' });
    expect(plan('example-paid')).toEqual({ ok: false, reason: 'payment_not_approved' });
    expect(plan('example-paid', { paymentApproved: true }).ok).toBe(true);
    expect(plan('example-query')).toEqual({ ok: false, reason: 'start_page_not_allowed' });
    expect(plan('not-approved')).toEqual({ ok: false, reason: 'channel_not_approved' });
    expect(plan('missing')).toEqual({ ok: false, reason: 'channel_not_approved' });
  });

  it('stores provider, reference, status and review only', () => {
    const start = recordHandoff(company('Northwind Example Ltd', REG_A), { checkId: 'person-1', providerId: PROVIDER, reference: 'case-ab12cd34' }, o);
    if (!start.ok) throw new Error(start.errors.join());
    const end = completeIndividualCheck(start.record, { checkId: 'person-1', reviewerRole: ROLE }, o);
    if (!end.ok) throw new Error(end.errors.join());
    expect(end.record.individualChecks).toEqual([{ id: 'person-1', status: 'complete', provider: { id: PROVIDER, reference: 'case-ab12cd34' }, review: { reviewerRole: ROLE, reviewedAt: NOW } }]);
    expect(recordHandoff(end.record, { checkId: 'person-1', providerId: PROVIDER, reference: 'case-ab12cd99' }, o).ok).toBe(false);
    expect(completeIndividualCheck(start.record, { checkId: 'person-1', reviewerRole: 'someone' }, o).ok).toBe(false);
    expect(completeIndividualCheck(start.record, { checkId: 'person-2', reviewerRole: ROLE }, o).ok).toBe(false);
    expect(recordHandoff(start.record, { checkId: 'person-2', providerId: PROVIDER, reference: 'X12345678' }, o).ok).toBe(false);
  });

  it('removes references when their time is up', () => {
    const provider = { id: PROVIDER, reference: 'case-ab12cd34' };
    const r = {
      ...company('Northwind Example Ltd', REG_A),
      individualChecks: [
        { id: 'new', status: 'pending' as const, provider },
        { id: 'old', status: 'pending' as const, provider },
        { id: 'undated', status: 'pending' as const, provider },
        { id: 'done', status: 'complete' as const, provider, review: { reviewerRole: ROLE, reviewedAt: NOW - 364 * DAY } },
        { id: 'past', status: 'complete' as const, provider, review: { reviewerRole: ROLE, reviewedAt: NOW - 366 * DAY } },
        { id: 'planned', status: 'not_started' as const },
      ],
    };
    const x = expireIndividualChecks(r, [{ checkId: 'new', startedAt: NOW - DAY }, { checkId: 'old', startedAt: NOW - 91 * DAY }], NOW);
    expect(x.record.individualChecks.map((c) => c.id)).toEqual(['new', 'done', 'planned']);
    expect([x.removed, x.handoffs]).toEqual([3, [{ checkId: 'new', startedAt: NOW - DAY }]]);
  });
});
