/** Deterministic value comparison for business records. Prefers a visible disagreement over a silent false match. */
import type { BusinessField, FieldValues, Registration, RegistrationClaim, RelatedEntity } from './types';

/** Case, spacing, dots and commas are ignored. Legal forms are not: "Example Ltd" and "Example GmbH" differ. */
export const normalizeName = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[.,]/g, '').replace(/\s+/g, ' ').trim();

export const normalizeDomain = (s: string): string => s.trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');

/** Leading zeros, dashes and slashes are kept: in some registers they carry meaning. */
const normalizeNumber = (s: string): string => s.toUpperCase().replace(/[\s.]/g, '');

export const isCompleteRegistration = (r: RegistrationClaim | undefined): r is Registration => !!r?.authority && !!r.jurisdiction && !!r.number;

/** Identity of a register entry, or undefined when the authority or jurisdiction is missing. */
export function registrationKey(r: RegistrationClaim | undefined): string | undefined {
  return isCompleteRegistration(r) ? `${r.jurisdiction.toUpperCase()}|${r.authority.toLowerCase()}|${normalizeNumber(r.number)}` : undefined;
}

const compatible = (a: string | undefined, b: string | undefined): boolean => a === undefined || b === undefined || a.toLowerCase() === b.toLowerCase();

/** The stated parts do not contradict each other. Weaker than being the same registration. */
const sameClaim = (a: RegistrationClaim, b: RegistrationClaim): boolean =>
  normalizeNumber(a.number) === normalizeNumber(b.number) && compatible(a.authority, b.authority) && compatible(a.jurisdiction, b.jurisdiction);

const sameRelated = (a: RelatedEntity, b: RelatedEntity): boolean =>
  a.registration && b.registration ? sameClaim(a.registration, b.registration) : normalizeName(a.name) === normalizeName(b.name);

const AGREE: { [F in BusinessField]: (a: FieldValues[F], b: FieldValues[F]) => boolean } = {
  legalName: (a, b) => normalizeName(a) === normalizeName(b),
  tradingNames: (a, b) => normalizeName(a) === normalizeName(b),
  products: (a, b) => normalizeName(a) === normalizeName(b),
  industries: (a, b) => normalizeName(a) === normalizeName(b),
  markets: (a, b) => a === b,
  businessModels: (a, b) => a === b,
  country: (a, b) => a === b,
  registration: sameClaim,
  registrationStatus: (a, b) => a.state === b.state && compatible(a.since, b.since),
  officialDomain: (a, b) => normalizeDomain(a) === normalizeDomain(b),
  parent: sameRelated,
  subsidiaries: sameRelated,
  formerNames: (a, b) => normalizeName(a.name) === normalizeName(b.name) && compatible(a.from, b.from) && compatible(a.until, b.until),
  channels: (a, b) => a.kind === b.kind && channelKey(a) === channelKey(b),
};

const channelKey = (c: FieldValues['channels']): string => (c.kind === 'phone' ? c.value.replace(/[^\d+]/g, '') : c.kind === 'email' ? c.value.toLowerCase() : c.value);

export const valuesAgree = <F extends BusinessField>(field: F, a: FieldValues[F], b: FieldValues[F]): boolean => AGREE[field](a, b);
