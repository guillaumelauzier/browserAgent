/**
 * Are two business records the same legal entity (#343)? Only an identical
 * registration says yes. A name or a domain in common is a reason to look,
 * never proof: subsidiaries share a parent's domain, and unrelated companies
 * share names across jurisdictions.
 */
import { normalizeDomain, normalizeName, registrationKey } from './compare';
import { assessField, ownObservations, recordRegistration } from './status';
import type { BusinessField, BusinessRecord, FieldValues, RelatedEntity } from './types';

export type IdentityVerdict =
  /** Same register entry, names compatible. The only verdict on which records may be joined. */
  | 'same_registration'
  /** Two register entries. A foreign branch of one company also lands here. */
  | 'different_registration'
  /** Something matches but the registration does not settle it: a person decides. */
  | 'unresolved'
  | 'no_match';

export type IdentitySignal =
  | 'same_name'
  /** The current name of one is a recorded former name of the other. */
  | 'renamed'
  /** Same registration, but the names differ and no rename explains it. */
  | 'names_differ'
  | 'same_domain'
  | 'parent_subsidiary'
  | 'different_jurisdiction'
  /** A source reports at least one of the registrations as dissolved. */
  | 'dissolved_registration'
  /** At least one registration is a claim that no register entry confirms. */
  | 'registration_not_corroborated';

export interface IdentityMatch {
  verdict: IdentityVerdict;
  signals: IdentitySignal[];
}

export function compareIdentity(a: BusinessRecord, b: BusinessRecord, now: number): IdentityMatch {
  const values = <F extends BusinessField>(r: BusinessRecord, f: F): FieldValues[F][] => ownObservations(r, f, now).map((o) => o.value);
  const meets = (x: readonly string[], y: readonly string[]) => x.some((v) => y.includes(v));
  const names = (r: BusinessRecord) => values(r, 'legalName').map(normalizeName);
  const allNames = (r: BusinessRecord) => [...names(r), ...values(r, 'tradingNames').map(normalizeName)];
  const former = (r: BusinessRecord) => values(r, 'formerNames').map((f) => normalizeName(f.name));
  const domains = (r: BusinessRecord) => values(r, 'officialDomain').map(normalizeDomain);

  const [regA, regB] = [recordRegistration(a, now), recordRegistration(b, now)];
  const [keyA, keyB] = [registrationKey(regA), registrationKey(regB)];
  const isEntity = (e: RelatedEntity, r: BusinessRecord, key: string | undefined) => {
    const k = registrationKey(e.registration);
    return k && key ? k === key : names(r).includes(normalizeName(e.name));
  };
  const parentOf = (p: BusinessRecord, pKey: string | undefined, c: BusinessRecord, cKey: string | undefined) =>
    values(c, 'parent').some((e) => isEntity(e, p, pKey)) || values(p, 'subsidiaries').some((e) => isEntity(e, c, cKey));

  const signals: IdentitySignal[] = [];
  const sameName = meets(allNames(a), allNames(b));
  const renamed = meets(names(a), former(b)) || meets(names(b), former(a));
  if (sameName) signals.push('same_name');
  if (renamed) signals.push('renamed');
  if (meets(domains(a), domains(b))) signals.push('same_domain');
  if (parentOf(a, keyA, b, keyB) || parentOf(b, keyB, a, keyA)) signals.push('parent_subsidiary');
  const matched = signals.length > 0;

  const places = (r: BusinessRecord, j: string | undefined) => (j ? [j.toUpperCase()] : values(r, 'country'));
  const [placeA, placeB] = [places(a, regA?.jurisdiction), places(b, regB?.jurisdiction)];
  // Compare at country level when either side gives only a country.
  const deep = !!regA && !!regB;
  const cut = (p: string[]) => (deep ? p : p.map((x) => x.slice(0, 2)));
  if (placeA.length && placeB.length && !meets(cut(placeA), cut(placeB))) signals.push('different_jurisdiction');
  if ([a, b].some((r) => values(r, 'registrationStatus').some((s) => s.state === 'dissolved'))) signals.push('dissolved_registration');

  if (!keyA || !keyB) return { verdict: matched ? 'unresolved' : 'no_match', signals };
  if ([a, b].some((r) => assessField(r, 'registration', now).status !== 'registry_corroborated')) signals.push('registration_not_corroborated');
  if (keyA !== keyB) return { verdict: 'different_registration', signals };
  // A number is easy to copy: with names that nothing connects, a person decides.
  if (names(a).length && names(b).length && !meets(names(a), names(b)) && !renamed) return { verdict: 'unresolved', signals: [...signals, 'names_differ'] };
  return { verdict: 'same_registration', signals };
}
