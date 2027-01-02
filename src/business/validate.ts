/**
 * Runtime validation of business records (#343).
 *
 * Records are filled from websites, registers and storage, so nothing is
 * trusted. Unknown keys are rejected, never dropped: a silently dropped
 * `passportNumber` would hide that a caller collects one. Messages name the
 * path and the rule, never the rejected value.
 */
import { checkSourceUrl } from '../research/sources';
import { EMAIL_RE, classifyPrivateUrl, redactContactData } from '../shared/privacy/redaction';
import { domainMatches } from '../shared/util/url';
import { registrationKey } from './compare';
import { corroborates, recordRegistration } from './status';
import {
  BUSINESS_FIELDS,
  BUSINESS_MODELS,
  BUSINESS_SCHEMA_VERSION,
  CHANNEL_PURPOSES,
  CONFIDENCES,
  LOOKUP_OUTCOMES,
  OBSERVATION_METHODS,
  REGISTRATION_STATES,
  SOURCE_TYPES,
  type BusinessField,
  type BusinessRecord,
  type Observation,
  type RegistrationClaim,
} from './types';

export const BUSINESS_LIMITS = { observationsPerField: 200, failedLookups: 200, individualChecks: 50, basis: 50, name: 200, locator: 500, note: 2_000, errors: 200 } as const;
/** Tolerated clock difference for dates in the future. */
const CLOCK_SKEW_MS = 5 * 60_000;

export type BusinessErrorCode =
  | 'unsupported_version'
  | 'unknown_field'
  | 'invalid'
  | 'duplicate_id'
  /** An observation id that is not in the record. */
  | 'dangling_evidence'
  /** A claim the evidence or the configured authority does not support. */
  | 'unsupported_conclusion'
  /** Identity documents, personal contacts, private links or sensitive attributes. */
  | 'prohibited_data';

export interface BusinessValidationError {
  /** e.g. `fields.legalName[0].url`. */
  path: string;
  code: BusinessErrorCode;
  message: string;
}

export type BusinessValidationResult = { ok: true; record: BusinessRecord } | { ok: false; errors: BusinessValidationError[] };

export interface BusinessValidationOptions {
  now: number;
  /** Role ids the owner has authorized to complete reviews. Without any, no completed review is valid. */
  reviewerRoles?: readonly string[];
  /** Ids of identity verification providers the owner has approved. */
  verificationProviders?: readonly string[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const JURISDICTION_RE = /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/;
const NUMBER_RE = /^(?=.*\d)[\p{L}\d][\p{L}\d ./-]{0,39}$/u;
const HOST_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;
const REFERENCE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
/** A bare number with a few letters is the shape of a passport, licence or national id. */
const DOCUMENT_NUMBER_RE = /^[A-Za-z]{0,3}[\d-]{5,}[A-Za-z]?$/;

/** Keys that show an attempt to store personal data, matched on the key without case or separators. */
const PROHIBITED_KEY_RE =
  /passport|nationalid|identitycard|idcard|iddocument|iddoc|idnumber|driverlicen|drivinglicen|birth|^dob$|^ssn$|^sin$|socialsecurity|socialinsurance|taxpayer|selfie|biometric|fingerprint|gender|^sex$|ethnic|^race$|religio|politic|health|medical|disabilit|sexual|marital|nationality|criminal|unionmember|homeaddress|personal|private|mobile|cellphone|whatsapp/;
/** A document or birth term followed directly by a number or date. The term alone is allowed: a product may be about passports. */
const IDENTITY_TEXT_RE =
  /\b(?:passport|driv(?:er|ing)(?:'?s)? licen[cs]e|national id(?:entity)?(?: card)?|identity card|social (?:security|insurance)|ssn|date of birth|dob|born on)\b\W{0,3}(?:(?:no|nr|number|is)\b\W{0,3})*[A-Z]{0,3}\d[\dA-Z ./-]{3,}/i;
/** Machine-readable zone of an identity document. */
const MRZ_RE = /[A-Z0-9<]{5,}<<[A-Z0-9<]{5,}/;

const ROLE_WORDS = new Set(
  ('info information contact contacts enquiries enquiry inquiries inquiry hello office mail general reception sales support help helpdesk service services customerservice customercare press media news pr marketing ' +
    'partners partner partnership partnerships affiliates careers jobs recruiting recruitment hr legal compliance privacy dpo gdpr billing accounts accounting invoices finance orders shop export trade team admin webmaster ' +
    'kontakt vertrieb presse buero impressum contacto ventas prensa commercial ventes contatti vendite').split(' '),
);

/**
 * Is this mailbox plainly a function, not a person? Every part of the name
 * must be a known role word or a two-letter region, with at least one role.
 * Anything else, a first name or an initial included, is treated as personal.
 */
export function isRoleMailbox(address: string): boolean {
  const m = /^([a-z0-9._+-]+)@([a-z0-9.-]+)$/.exec(address.trim().toLowerCase());
  if (!m || !HOST_RE.test(m[2]!)) return false;
  const parts = m[1]!.split(/[._+-]/);
  return parts.some((p) => ROLE_WORDS.has(p)) && parts.every((p, i) => ROLE_WORDS.has(p) || (i > 0 && /^[a-z]{2}$/.test(p)));
}

/** Number ranges that are always mobile. Partial on purpose: it backs up the declared line type, it does not replace it. */
const MOBILE_PREFIXES = ['+447', '+336', '+337', '+4915', '+4916', '+4917', '+346', '+393', '+316', '+324', '+467', '+417', '+614'];

class Checker {
  readonly errors: BusinessValidationError[] = [];
  constructor(readonly now: number) {}

  add(path: string, code: BusinessErrorCode, message: string): false {
    if (this.errors.length < BUSINESS_LIMITS.errors) this.errors.push({ path, code, message });
    return false;
  }

  /** An object with only the allowed keys. */
  obj(path: string, v: unknown, allowed: readonly string[]): v is Obj {
    if (!isObj(v)) return this.add(path, 'invalid', 'Must be an object.');
    for (const k of Object.keys(v)) {
      if (allowed.includes(k)) continue;
      // The key itself can hold data, so only a plain identifier is repeated.
      const at = `${path ? `${path}.` : ''}${/^[A-Za-z_][A-Za-z_-]{0,39}$/.test(k) ? k : '[key]'}`;
      if (PROHIBITED_KEY_RE.test(k.toLowerCase().replace(/[^a-z]/g, ''))) this.add(at, 'prohibited_data', 'Personal or identity data must not be collected.');
      else this.add(at, 'unknown_field', 'Unknown field.');
    }
    return true;
  }

  list(path: string, v: unknown, max: number): v is unknown[] {
    if (!Array.isArray(v)) return this.add(path, 'invalid', 'Must be a list.');
    return v.length <= max || this.add(path, 'invalid', `Must have at most ${max} entries.`);
  }

  oneOf<T extends string>(path: string, v: unknown, allowed: readonly T[]): v is T {
    return (allowed as readonly unknown[]).includes(v) || this.add(path, 'invalid', `Must be one of: ${allowed.join(', ')}.`);
  }

  match(path: string, v: unknown, re: RegExp, what: string): v is string {
    return (typeof v === 'string' && re.test(v)) || this.add(path, 'invalid', `Must be ${what}.`);
  }

  date(path: string, v: unknown): void {
    const ok = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
    if (v !== undefined && !ok) this.add(path, 'invalid', 'Must be a date as YYYY-MM-DD.');
  }

  time(path: string, v: unknown): v is number {
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) return this.add(path, 'invalid', 'Must be a time in epoch milliseconds.');
    return v <= this.now + CLOCK_SKEW_MS || this.add(path, 'invalid', 'Must not be in the future.');
  }

  /**
   * Free text without personal data. Names get a narrower phone check: a
   * numbered company ("1234-5678 Example Inc.") is not a phone number.
   */
  text(path: string, v: unknown, max: number, kind: 'name' | 'prose'): v is string {
    if (typeof v !== 'string' || !v.trim()) return this.add(path, 'invalid', 'Must be a non-empty text.');
    if (v.length > max) return this.add(path, 'invalid', `Must be at most ${max} characters.`);
    const contact = v.search(EMAIL_RE) >= 0 || (kind === 'name' ? /(?:tel:|\+)\s?\d[\d\s().-]{5,}\d/.test(v) : redactContactData(v) !== v);
    if (contact) return this.add(path, 'prohibited_data', 'Contact details belong in business channels only.');
    if (IDENTITY_TEXT_RE.test(v) || MRZ_RE.test(v)) return this.add(path, 'prohibited_data', 'Identity document details must not be collected.');
    return true;
  }

  /** A public web address, or undefined. */
  url(path: string, v: unknown): URL | undefined {
    const checked = typeof v === 'string' ? checkSourceUrl(v) : undefined;
    if (!checked?.ok) {
      this.add(path, 'invalid', 'Must be a public http(s) address.');
      return undefined;
    }
    let plain = v as string;
    try {
      plain = decodeURIComponent(plain);
    } catch {
      /* a stray % is not an encoding: check the address as it is */
    }
    if (classifyPrivateUrl(checked.url) || plain.search(EMAIL_RE) >= 0) {
      this.add(path, 'prohibited_data', 'Personal profiles, private documents and addresses with an e-mail address must not be stored.');
      return undefined;
    }
    return new URL(checked.url);
  }
}

function registration(c: Checker, path: string, v: unknown, complete: boolean): v is RegistrationClaim {
  if (!c.obj(path, v, ['authority', 'number', 'jurisdiction'])) return false;
  const before = c.errors.length;
  c.match(`${path}.number`, v.number, NUMBER_RE, 'a registration number');
  if (complete || v.authority !== undefined) c.match(`${path}.authority`, v.authority, SLUG_RE, 'a lower-case register id');
  if (complete || v.jurisdiction !== undefined) c.match(`${path}.jurisdiction`, v.jurisdiction, JURISDICTION_RE, 'an ISO country code with an optional subdivision');
  return c.errors.length === before;
}

function related(c: Checker, path: string, v: unknown): void {
  if (!c.obj(path, v, ['name', 'registration'])) return;
  c.text(`${path}.name`, v.name, BUSINESS_LIMITS.name, 'name');
  if (v.registration !== undefined) registration(c, `${path}.registration`, v.registration, false);
}

function channel(c: Checker, path: string, v: unknown): void {
  if (!isObj(v)) return void c.add(path, 'invalid', 'Must be an object.');
  if (!c.oneOf(`${path}.kind`, v.kind, ['email', 'phone', 'contact_page', 'social_page'])) return;
  c.obj(path, v, v.kind === 'phone' ? ['kind', 'value', 'line', 'purpose'] : ['kind', 'value']);
  const at = `${path}.value`;
  if (v.kind === 'email') {
    if (typeof v.value !== 'string' || !isRoleMailbox(v.value)) c.add(at, 'prohibited_data', 'Only a role mailbox such as info@ or sales@ is accepted. Record the contact page instead.');
  } else if (v.kind === 'phone') {
    const digits = typeof v.value === 'string' ? v.value.replace(/[\s().-]/g, '') : '';
    if (!/^\+[1-9]\d{6,14}$/.test(digits)) c.add(at, 'invalid', 'Must be an international number starting with +.');
    else if (MOBILE_PREFIXES.some((p) => digits.startsWith(p))) c.add(at, 'prohibited_data', 'Mobile numbers are not accepted.');
    if (v.line !== 'fixed' && v.line !== 'toll_free') c.add(`${path}.line`, 'prohibited_data', 'Only a line known to be fixed or toll-free is accepted.');
    c.oneOf(`${path}.purpose`, v.purpose, CHANNEL_PURPOSES);
  } else c.url(at, v.value);
}

function fieldValue(c: Checker, path: string, field: BusinessField, v: unknown): void {
  switch (field) {
    case 'legalName':
    case 'tradingNames':
      return void c.text(path, v, BUSINESS_LIMITS.name, 'name');
    case 'products':
    case 'industries':
      return void c.text(path, v, BUSINESS_LIMITS.name, 'prose');
    case 'businessModels':
      return void c.oneOf(path, v, BUSINESS_MODELS);
    case 'country':
    case 'markets':
      return void c.match(path, v, COUNTRY_RE, 'an ISO 3166-1 alpha-2 code');
    case 'registration':
      return void registration(c, path, v, false);
    case 'registrationStatus':
      if (!c.obj(path, v, ['state', 'since'])) return;
      c.oneOf(`${path}.state`, v.state, REGISTRATION_STATES);
      return c.date(`${path}.since`, v.since);
    case 'officialDomain':
      return void c.match(path, v, HOST_RE, 'a lower-case host name');
    case 'parent':
    case 'subsidiaries':
      return related(c, path, v);
    case 'formerNames':
      if (!c.obj(path, v, ['name', 'from', 'until'])) return;
      c.text(`${path}.name`, v.name, BUSINESS_LIMITS.name, 'name');
      c.date(`${path}.from`, v.from);
      c.date(`${path}.until`, v.until);
      if (typeof v.from === 'string' && typeof v.until === 'string' && v.from > v.until) c.add(path, 'invalid', 'Must not end before it starts.');
      return;
    case 'channels':
      return channel(c, path, v);
  }
}

const REGISTRY_METHODS = ['registry_lookup', 'official_extract', 'manual_reading', 'model_extraction'];
const PAGE_METHODS = ['structured_markup', 'visible_text', 'manual_reading', 'model_extraction'];

function observation(c: Checker, path: string, field: BusinessField, v: unknown, domains: readonly string[]): void {
  if (!c.obj(path, v, ['id', 'value', 'sourceType', 'registryEntry', 'url', 'locator', 'observedAt', 'retrievedAt', 'supersededAt', 'method', 'confidence'])) return;
  fieldValue(c, `${path}.value`, field, v.value);
  const observed = c.time(`${path}.observedAt`, v.observedAt);
  for (const [field, source] of [['supersededAt', 'company_website'], ['retrievedAt', 'registry']] as const) {
    const date = v[field];
    if (date === undefined) continue;
    if (c.time(`${path}.${field}`, date) && (v.sourceType !== source || (observed && date < (v.observedAt as number)))) {
      c.add(`${path}.${field}`, 'invalid', 'Must belong to the applicable source and follow its observation date.');
    }
  }
  c.oneOf(`${path}.confidence`, v.confidence, CONFIDENCES);
  const isOwner = v.sourceType === 'owner';
  if (v.url !== undefined || !(isOwner || v.method === 'official_extract')) {
    const url = c.url(`${path}.url`, v.url);
    const onCompanySite = !!url && domains.some((d) => domainMatches(url.hostname, d));
    if (url && v.sourceType === 'company_website' && !onCompanySite) c.add(`${path}.url`, 'unsupported_conclusion', 'A page outside every recorded official domain is not the company speaking.');
    if (url && v.sourceType === 'registry' && onCompanySite) c.add(`${path}.url`, 'unsupported_conclusion', "The company's own site is not an independent register.");
  }
  if (v.locator !== undefined || !isOwner) c.text(`${path}.locator`, v.locator, BUSINESS_LIMITS.locator, 'prose');
  if (!c.oneOf(`${path}.sourceType`, v.sourceType, SOURCE_TYPES) || !c.oneOf(`${path}.method`, v.method, OBSERVATION_METHODS)) return;

  const methods = isOwner ? ['owner_entry'] : v.sourceType === 'registry' ? REGISTRY_METHODS : PAGE_METHODS;
  if (!methods.includes(v.method)) c.add(`${path}.method`, 'invalid', 'This method does not fit the source type.');
  if (v.sourceType === 'registry') {
    const valid = registration(c, `${path}.registryEntry`, v.registryEntry, true);
    if (valid && field === 'registration' && isObj(v.value) && registrationKey(v.value as unknown as RegistrationClaim) !== registrationKey(v.registryEntry as RegistrationClaim))
      c.add(`${path}.value`, 'unsupported_conclusion', 'A register entry can only state its own registration.');
  } else if (v.registryEntry !== undefined) c.add(`${path}.registryEntry`, 'unsupported_conclusion', 'Only a registry source can name a register entry.');
  if (field === 'channels' && v.sourceType === 'third_party') c.add(`${path}.sourceType`, 'prohibited_data', 'Contact channels must come from the business itself or a register, not from a directory.');
}

function review(c: Checker, path: string, v: unknown, extra: readonly string[], roles: readonly string[]): v is Obj {
  if (!c.obj(path, v, ['reviewerRole', 'reviewedAt', ...extra])) return false;
  if (typeof v.reviewerRole !== 'string' || !roles.includes(v.reviewerRole)) c.add(`${path}.reviewerRole`, 'unsupported_conclusion', 'Must be an authorized reviewer role.');
  return c.time(`${path}.reviewedAt`, v.reviewedAt);
}

const NOTHING_FOR = 'Only a completed review can carry this.';

/** The parts of a completed KYB review that need no evidence lookup. Returns the cited ids, or undefined when unusable. */
function kyb(c: Checker, v: unknown, roles: readonly string[]): { ids: string[]; at: number } | undefined {
  if (!c.obj('kyb', v, ['status', 'review'])) return undefined;
  if (!c.oneOf('kyb.status', v.status, ['not_started', 'in_review', 'complete'])) return undefined;
  if (v.status !== 'complete') {
    if (v.review !== undefined) c.add('kyb.review', 'unsupported_conclusion', NOTHING_FOR);
    return undefined;
  }
  if (v.review === undefined) return void c.add('kyb.review', 'unsupported_conclusion', 'Only an authorized review can complete KYB.');
  if (!review(c, 'kyb.review', v.review, ['basis'], roles)) return undefined;
  const { basis, reviewedAt } = v.review;
  if (!c.obj('kyb.review.basis', basis, ['observationIds', 'note'])) return undefined;
  c.text('kyb.review.basis.note', basis.note, BUSINESS_LIMITS.note, 'prose');
  if (!c.list('kyb.review.basis.observationIds', basis.observationIds, BUSINESS_LIMITS.basis)) return undefined;
  return { ids: basis.observationIds.map((id) => (typeof id === 'string' ? id : '')), at: reviewedAt as number };
}

function individual(c: Checker, path: string, v: unknown, o: BusinessValidationOptions): void {
  if (!c.obj(path, v, ['id', 'status', 'provider', 'review'])) return;
  c.match(`${path}.id`, v.id, ID_RE, 'an id');
  c.oneOf(`${path}.status`, v.status, ['not_started', 'pending', 'complete']);
  if (v.provider !== undefined && c.obj(`${path}.provider`, v.provider, ['id', 'reference'])) {
    if (typeof v.provider.id !== 'string' || !o.verificationProviders?.includes(v.provider.id)) c.add(`${path}.provider.id`, 'unsupported_conclusion', 'Must be an approved verification provider.');
    if (c.match(`${path}.provider.reference`, v.provider.reference, REFERENCE_RE, "the provider's opaque case reference") && DOCUMENT_NUMBER_RE.test(v.provider.reference))
      c.add(`${path}.provider.reference`, 'prohibited_data', 'Looks like an identity document number.');
  }
  if (v.review !== undefined) review(c, `${path}.review`, v.review, [], o.reviewerRoles ?? []);
  if (v.status === 'complete') {
    if (v.review === undefined || v.provider === undefined) c.add(path, 'unsupported_conclusion', 'Completion needs an approved provider reference and an authorized review.');
  } else if (v.review !== undefined) c.add(`${path}.review`, 'unsupported_conclusion', NOTHING_FOR);
}

/** Checks everything and returns a detached copy, or every problem found. Never repairs or drops anything. */
export function validateBusinessRecord(input: unknown, options: BusinessValidationOptions): BusinessValidationResult {
  const c = new Checker(options.now);
  const fail = (): BusinessValidationResult => ({ ok: false, errors: c.errors });
  if (!isObj(input)) return c.add('', 'invalid', 'Must be an object.'), fail();
  // First: the rules below describe version 1 only.
  if (input.schemaVersion !== BUSINESS_SCHEMA_VERSION) return c.add('schemaVersion', 'unsupported_version', `Only version ${BUSINESS_SCHEMA_VERSION} is supported.`), fail();
  c.obj('', input, ['schemaVersion', 'id', 'fields', 'failedLookups', 'kyb', 'individualChecks']);
  c.match('id', input.id, ID_RE, 'an id');

  const ids = new Set<string>();
  const unique = (path: string, id: unknown) => {
    if (!c.match(path, id, ID_RE, 'an id')) return;
    if (ids.has(id)) c.add(path, 'duplicate_id', 'Already used in this record.');
    ids.add(id);
  };

  if (c.obj('fields', input.fields, BUSINESS_FIELDS)) {
    const fields = input.fields;
    const stated = Array.isArray(fields.officialDomain) ? fields.officialDomain : [];
    const domains = stated.flatMap((o) => (isObj(o) && typeof o.value === 'string' && HOST_RE.test(o.value) ? [o.value.replace(/^www\./, '')] : []));
    for (const f of BUSINESS_FIELDS) {
      const list = fields[f];
      if (list === undefined || !c.list(`fields.${f}`, list, BUSINESS_LIMITS.observationsPerField)) continue;
      list.forEach((o, i) => {
        observation(c, `fields.${f}[${i}]`, f, o, domains);
        if (isObj(o)) unique(`fields.${f}[${i}].id`, o.id);
      });
    }
  }
  if (c.list('failedLookups', input.failedLookups, BUSINESS_LIMITS.failedLookups)) {
    input.failedLookups.forEach((l, i) => {
      const path = `failedLookups[${i}]`;
      if (!c.obj(path, l, ['id', 'fields', 'sourceType', 'at', 'outcome', 'url'])) return;
      unique(`${path}.id`, l.id);
      if (c.list(`${path}.fields`, l.fields, BUSINESS_FIELDS.length)) {
        if (!l.fields.length) c.add(`${path}.fields`, 'invalid', 'Must name at least one field.');
        l.fields.forEach((f, j) => c.oneOf(`${path}.fields[${j}]`, f, BUSINESS_FIELDS));
      }
      c.oneOf(`${path}.sourceType`, l.sourceType, ['company_website', 'registry', 'third_party']);
      c.oneOf(`${path}.outcome`, l.outcome, LOOKUP_OUTCOMES);
      c.time(`${path}.at`, l.at);
      if (l.url !== undefined) c.url(`${path}.url`, l.url);
    });
  }
  const completed = kyb(c, input.kyb, options.reviewerRoles ?? []);
  if (c.list('individualChecks', input.individualChecks, BUSINESS_LIMITS.individualChecks)) {
    const seen = new Set<unknown>();
    input.individualChecks.forEach((x, i) => {
      individual(c, `individualChecks[${i}]`, x, options);
      if (!isObj(x)) return;
      if (seen.has(x.id)) c.add(`individualChecks[${i}].id`, 'duplicate_id', 'Already used in this record.');
      seen.add(x.id);
    });
  }
  // The basis is judged against the evidence, so the evidence must be sound first.
  const at = 'kyb.review.basis.observationIds';
  completed?.ids.forEach((id, i) => {
    if (!allObservations(input).some((o) => o.id === id)) c.add(`${at}[${i}]`, 'dangling_evidence', 'No such observation in this record.');
  });
  if (c.errors.length) return fail();

  const record = structuredClone(input) as unknown as BusinessRecord;
  if (completed) kybBasis(c, at, record, completed);
  return c.errors.length ? fail() : { ok: true, record };
}

function allObservations(input: Obj): Obj[] {
  return isObj(input.fields) ? Object.values(input.fields).flatMap((l) => (Array.isArray(l) ? l.filter(isObj) : [])) : [];
}

/** Judged as of the review date, so evidence found later cannot invalidate a stored review (see `kybState`). */
function kybBasis(c: Checker, path: string, record: BusinessRecord, { ids, at }: { ids: string[]; at: number }): void {
  const cited = (list: readonly Observation[] | undefined) => (list ?? []).filter((o) => ids.includes(o.id));
  if (Object.values(record.fields).some((l) => cited(l).some((o) => o.observedAt > at))) c.add(path, 'unsupported_conclusion', 'Evidence dated after the review cannot be its basis.');
  const own = recordRegistration(record, at);
  if (![...cited(record.fields.registration), ...cited(record.fields.legalName)].some((o) => corroborates(o, own, at)))
    c.add(path, 'unsupported_conclusion', "Must cite the legal name or registration from a current register entry for this company's own registration. A website or domain is not enough.");
}
