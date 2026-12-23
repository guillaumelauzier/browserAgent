/** Synthetic business records (#343). Fictional companies, reserved domains, user-assigned country codes (XA, XB). */
import type { BusinessField, BusinessRecord, FieldValues, Observation, Registration } from '../../../src/business/types';

export const DAY = 24 * 60 * 60_000;
export const NOW = Date.UTC(2026, 5, 15);
export const ROLE = 'compliance-reviewer';
export const PROVIDER = 'example-idv';
export const OPTIONS = { now: NOW, reviewerRoles: [ROLE], verificationProviders: [PROVIDER] };

export const REG_A: Registration = { authority: 'example-registry-a', number: '0012345', jurisdiction: 'XA' };
export const REG_B: Registration = { authority: 'example-registry-b', number: '0012345', jurisdiction: 'XB' };

type Extra = Partial<Omit<Observation, 'id' | 'value'>>;

/** Says it on its own website. */
export const site = <V>(id: string, value: V, extra: Extra = {}): Observation<V> => ({
  id, value, sourceType: 'company_website', url: 'https://northwind.example.test/imprint', locator: 'section#imprint', observedAt: NOW - 2 * DAY, method: 'visible_text', confidence: 'high', ...extra,
});
/** Read from the register entry `reg`. */
export const registry = <V>(id: string, value: V, reg: Registration, extra: Extra = {}): Observation<V> => ({
  id, value, sourceType: 'registry', registryEntry: reg, url: `https://${reg.authority}.example.org/entry`, locator: 'table.entry', observedAt: NOW - DAY, method: 'registry_lookup', confidence: 'high', ...extra,
});
export const thirdParty = <V>(id: string, value: V, extra: Extra = {}): Observation<V> => site(id, value, { sourceType: 'third_party', url: 'https://directory.example.net/listing', ...extra });
export const owner = <V>(id: string, value: V, extra: Extra = {}): Observation<V> => ({ id, value, sourceType: 'owner', observedAt: NOW - DAY, method: 'owner_entry', confidence: 'high', ...extra });

export const record = (id: string, fields: BusinessRecord['fields'], rest: Partial<BusinessRecord> = {}): BusinessRecord => ({
  schemaVersion: 1, id, fields, failedLookups: [], kyb: { status: 'not_started' }, individualChecks: [], ...rest,
});

const domain = (value = 'northwind.example.test') => [site<string>('dom', value)];

/** Everything the website says, and a register entry that agrees. */
export const corroborated = (): BusinessRecord =>
  record('northwind-xa', {
    legalName: [site('ln-site', 'Northwind Example Ltd'), registry('ln-reg', 'NORTHWIND EXAMPLE LTD.', REG_A)],
    tradingNames: [site('tn', 'Northwind')],
    country: [site('c-site', 'XA'), registry('c-reg', 'XA', REG_A)],
    registration: [site('r-site', { ...REG_A }), registry('r-reg', { ...REG_A }, REG_A)],
    registrationStatus: [registry('rs-reg', { state: 'active' }, REG_A)],
    officialDomain: domain(),
    products: [site('p1', 'Example Router'), site('p2', 'Example Switch')],
    channels: [
      site('ch1', { kind: 'email', value: 'sales@northwind.example.test' }),
      site('ch2', { kind: 'phone', value: '+1 555 010 0100', line: 'fixed', purpose: 'general' }),
      site('ch3', { kind: 'contact_page', value: 'https://northwind.example.test/contact' }),
    ],
  });

/** Same name, another country and register, the same digits. */
export const sameNameElsewhere = (): BusinessRecord =>
  record('northwind-xb', {
    legalName: [site('ln-site', 'Northwind Example Ltd', { url: 'https://northwind.example.net/' }), registry('ln-reg', 'Northwind Example Ltd', REG_B)],
    country: [registry('c-reg', 'XB', REG_B)],
    registration: [site('r-site', { ...REG_B }, { url: 'https://northwind.example.net/' }), registry('r-reg', { ...REG_B }, REG_B)],
    officialDomain: [site('dom', 'northwind.example.net', { url: 'https://northwind.example.net/' })],
  });

/** The register shows the new name and the former one; the website still shows the old name. */
export const renamed = (): BusinessRecord =>
  record('northwind-renamed', {
    legalName: [site('ln-site', 'Northwind Example Ltd'), registry('ln-reg', 'Southwind Example Ltd', REG_A)],
    formerNames: [registry('fn-reg', { name: 'Northwind Example Ltd', from: '2019-03-01', until: '2026-02-28' }, REG_A)],
    registration: [site('r-site', { ...REG_A }), registry('r-reg', { ...REG_A }, REG_A)],
    officialDomain: domain(),
  });

/** The website carries on as if active; the register says dissolved. */
export const dissolved = (): BusinessRecord =>
  record('northwind-dissolved', {
    ...corroborated().fields,
    registrationStatus: [site('rs-site', { state: 'active' }), registry('rs-reg', { state: 'dissolved', since: '2026-01-31' }, REG_A)],
  });

/** A subsidiary with its own registration, hosted on the parent's domain. */
export const subsidiaryOnParentDomain = (): BusinessRecord => {
  const own: Registration = { ...REG_A, number: '0099999' };
  return record('northwind-labs', {
    legalName: [site('ln-site', 'Northwind Labs Example Ltd'), registry('ln-reg', 'Northwind Labs Example Ltd', own)],
    registration: [site('r-site', own), registry('r-reg', own, own)],
    officialDomain: domain(),
    parent: [site('pa', { name: 'Northwind Example Ltd', registration: { ...REG_A } })],
  });
};

/** The register could not be read. */
export const registryUnavailable = (): BusinessRecord =>
  record(
    'northwind-no-registry',
    { legalName: [site('ln-site', 'Northwind Example Ltd')], registration: [site('r-site', { ...REG_A })], officialDomain: domain() },
    { failedLookups: [{ id: 'try1', fields: ['legalName', 'registration', 'registrationStatus'], sourceType: 'registry', at: NOW - DAY, outcome: 'access_denied', url: 'https://example-registry-a.example.org/' }] },
  );

export const completeKyb = (observationIds: string[] = ['ln-reg', 'r-reg'], reviewedAt = NOW): BusinessRecord['kyb'] => ({
  status: 'complete',
  review: { reviewerRole: ROLE, reviewedAt, basis: { observationIds, note: 'Register entry compared with the imprint.' } },
});

/** `record` with one more observation. */
export function withObservation<F extends BusinessField>(r: BusinessRecord, field: F, o: Observation<FieldValues[F]>): BusinessRecord {
  return { ...r, fields: { ...r.fields, [field]: [...(r.fields[field] ?? []), o] } };
}
