/**
 * Adds what a website says to the business record (#367, record: #343). Only
 * facts that the record has a field for, and that its validator accepts, get
 * in. Everything else is listed with a reason, never dropped silently.
 */
import { valuesAgree } from '../compare';
import { businessModel } from '../models';
import type { BusinessField, BusinessRecord, Confidence, FailedLookup, FieldValues, LookupOutcome, Observation, RegistrationClaim } from '../types';
import { isRoleMailbox, validateBusinessRecord, type BusinessValidationOptions } from '../validate';
import { hostKey, type ApprovedCompany } from './address';
import type { FactField, WebsiteFact } from './extract';
import type { InspectResult } from './inspect';

/**
 * Register ids, only where one number names one entry in the whole country.
 * The German Handelsregister is kept by many courts, so its number alone does
 * not; the Spanish NIF is a tax number. Those claims stay incomplete.
 */
export const REGISTER_IDS: Readonly<Record<string, string>> = {
  RCS: 'fr-sirene',
  SIREN: 'fr-sirene',
  KvK: 'nl-kvk',
  UID: 'ch-uid',
  REA: 'it-rea',
  CVR: 'dk-cvr',
  KRS: 'pl-krs',
  Firmenbuch: 'at-firmenbuch',
};

export type LeftOutReason =
  /** The record has no field for it: address, market, price, VAT number. */
  | 'no_field'
  /** The page does not say whether a phone line is fixed. */
  | 'line_type_unknown'
  /** Not plainly a function such as info@ or sales@. */
  | 'not_a_role_mailbox'
  /** About a subsidiary, which has a record of its own. */
  | 'about_subsidiary'
  /** Read on a domain that the record does not hold as official. */
  | 'other_domain'
  | 'not_accepted';

export interface LeftOut {
  field: FactField;
  reason: LeftOutReason;
  count: number;
}

export interface ToRecordOptions extends BusinessValidationOptions {
  newId(prefix: string): string;
}

type Mapped = { [F in BusinessField]: { field: F; value: FieldValues[F] } }[BusinessField];

function mapFact(f: WebsiteFact): Mapped[] | LeftOutReason {
  if (f.subsidiary && f.field !== 'registered_name') return 'about_subsidiary';
  switch (f.field) {
    case 'registered_name':
      return f.subsidiary ? [{ field: 'subsidiaries', value: { name: f.value } }] : [{ field: 'legalName', value: f.value }];
    case 'trading_name':
      return [{ field: 'tradingNames', value: f.value }];
    case 'offering':
      return [{ field: 'products', value: f.value }];
    case 'industry':
      return [{ field: 'industries', value: f.value }];
    case 'business_model': {
      const model = businessModel(f.value);
      return model ? [{ field: 'businessModels', value: model }] : 'not_accepted';
    }
    case 'market':
      return [{ field: 'markets', value: f.value }];
    case 'registration_number': {
      const authority = f.authority && Object.hasOwn(REGISTER_IDS, f.authority) ? REGISTER_IDS[f.authority] : undefined;
      const number = f.authority === 'REA' ? f.value.toUpperCase().replace(/\s/g, '') : f.normalized;
      const claim: RegistrationClaim = { number, ...(authority && { authority }), ...(f.country && { jurisdiction: f.country }) };
      return [{ field: 'registration', value: claim }, ...(f.country ? [{ field: 'country' as const, value: f.country }] : [])];
    }
    case 'email':
      return isRoleMailbox(f.value) ? [{ field: 'channels', value: { kind: 'email', value: f.value.toLowerCase() } }] : 'not_a_role_mailbox';
    case 'phone':
      return 'line_type_unknown';
    default:
      return 'no_field';
  }
}

/** The pages may be about another company: then every value waits for a person. */
const DOUBTFUL = new Set(['name_mismatch', 'country_mismatch', 'ambiguous_domain', 'several_names', 'several_countries', 'redirect_to_unapproved', 'canonical_unapproved', 'no_registered_name']);
const NO_ANSWER: Partial<Record<InspectResult['stopped'], LookupOutcome>> = { done: 'no_result', denied: 'access_denied', challenge: 'access_denied', login: 'access_denied' };

export function addWebsiteFacts(record: BusinessRecord, company: ApprovedCompany, result: InspectResult, o: ToRecordOptions): { ok: true; record: BusinessRecord; added: number; leftOut: LeftOut[] } | { ok: false; error: 'other_company' | 'invalid_record' } {
  if (result.companyId !== company.id) return { ok: false, error: 'other_company' };
  const start = validateBusinessRecord(record, o);
  if (!start.ok) return { ok: false, error: 'invalid_record' };
  let next = start.record;
  let added = 0;
  const left = new Map<string, LeftOut>();
  const leave = (field: FactField, reason: LeftOutReason) => {
    const k = `${field}|${reason}`;
    left.set(k, { field, reason, count: (left.get(k)?.count ?? 0) + 1 });
  };
  /** True when the record holds it afterwards. Each value is checked alone, so one bad value cannot block the rest. */
  const add = (m: Mapped, rest: Omit<Observation, 'id' | 'value'>): boolean => {
    const list = (next.fields[m.field] ?? []) as Observation<never>[];
    if (list.some((x) => x.supersededAt === undefined && x.sourceType === rest.sourceType && x.confidence === rest.confidence && x.method === rest.method && x.url === rest.url && x.observedAt === rest.observedAt && valuesAgree(m.field, x.value, m.value as never))) return true;
    const valid = validateBusinessRecord({ ...next, fields: { ...next.fields, [m.field]: [...list, { id: o.newId('web'), value: m.value, ...rest }] } }, o);
    if (!valid.ok) return false;
    next = valid.record;
    added++;
    return true;
  };

  // The owner approved this domain. With several, the first is the official one: the record holds a single value.
  const main = company.domains[0] && hostKey(company.domains[0]);
  if (main && !next.fields.officialDomain?.some((x) => hostKey(x.value) === main)) add({ field: 'officialDomain', value: main }, { sourceType: 'owner', observedAt: o.now, method: 'owner_entry', confidence: 'high' });
  const official = (next.fields.officialDomain ?? []).map((x) => hostKey(x.value));

  const doubtful = result.identity.reasons.some((r) => DOUBTFUL.has(r));
  const confidence = (f: WebsiteFact): Confidence => (doubtful ? 'low' : f.method === 'structured_data' ? 'medium' : 'high');
  for (const f of result.fields.flatMap((x) => x.facts)) {
    const mapped = mapFact(f);
    if (typeof mapped === 'string') {
      leave(f.field, mapped);
      continue;
    }
    const host = hostKey(new URL(f.url).hostname);
    if (!official.some((d) => host === d || host.endsWith(`.${d}`))) {
      leave(f.field, f.subsidiary ? 'about_subsidiary' : 'other_domain');
      continue;
    }
    // The matched words stay out: they can hold contact details of a person.
    const locator = 'path' in f.locator ? f.locator.path : f.locator.line ? `line ${f.locator.line}` : f.locator.quote;
    const rest = { sourceType: 'company_website' as const, url: f.url, locator, observedAt: Date.parse(f.observedAt), method: f.method === 'structured_data' ? ('structured_markup' as const) : ('visible_text' as const), confidence: confidence(f) };
    if (!mapped.map((m) => add(m, rest)).every(Boolean)) leave(f.field, 'not_accepted');
  }

  // Say what was looked for and not found. A run cut short by us says nothing about the site.
  const outcome = NO_ANSWER[result.stopped];
  const read = result.pages.some((p) => p.status === 'read' || p.status === 'reused');
  const missing = (['legalName', 'registration'] as const).filter((f) => !next.fields[f]?.some((x) => x.sourceType === 'company_website'));
  if (outcome && missing.length) {
    const lookup: FailedLookup = { id: o.newId('miss'), fields: [...missing], sourceType: 'company_website', at: o.now, outcome: outcome === 'no_result' && !read ? 'unreachable' : outcome };
    next = { ...next, failedLookups: [...next.failedLookups, lookup] };
  }
  const final = validateBusinessRecord(next, o);
  return final.ok ? { ok: true, record: final.record, added, leftOut: [...left.values()] } : { ok: false, error: 'invalid_record' };
}
