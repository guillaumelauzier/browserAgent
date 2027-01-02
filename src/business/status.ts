/**
 * Derives what the evidence supports (#343). Pure: callers pass `now` and can
 * never set a status. Every observation stays visible in the result.
 */
import { normalizeName, registrationKey, valuesAgree } from './compare';
import { SINGLE_FIELDS, type BusinessField, type BusinessRecord, type FieldValues, type Observation, type Registration, type SourceType } from './types';

const DAY = 24 * 60 * 60_000;
/** Older observations are stale: they still show, but support nothing current. */
export const MAX_AGE_MS: Record<SourceType, number> = { company_website: 180 * DAY, registry: 90 * DAY, third_party: 180 * DAY, owner: 365 * DAY };
/** A completed KYB review is due again after this. */
export const KYB_REVIEW_MAX_AGE_MS = 365 * DAY;

export type FieldStatus =
  /** Nobody has looked. */
  | 'not_researched'
  /** We looked and got no value. */
  | 'unavailable'
  /** Evidence exists, but none that may stand without a person's judgement. */
  | 'pending_review'
  | 'stale'
  /** Current sources disagree. */
  | 'conflicting'
  /** Only the company says so. */
  | 'self_reported'
  /** The register entry for this company's own registration says so. */
  | 'registry_corroborated';

export type StatusReason =
  /** A register entry was read, but this record's own registration is unknown or disputed. */
  | 'registration_unknown'
  /** A register entry was read for another registration. It says nothing about this company. */
  | 'other_registration'
  | 'registry_unavailable'
  | 'registry_no_result'
  | 'registry_stale'
  /** An older, stale observation gives another value. */
  | 'older_value_differs'
  | 'source_replaced'
  /** The disagreement matches a recorded former name. */
  | 'former_name';

export interface AssessedValue<F extends BusinessField> {
  value: FieldValues[F];
  status: Exclude<FieldStatus, 'not_researched' | 'unavailable' | 'conflicting'>;
  observationIds: string[];
}

export interface FieldAssessment<F extends BusinessField = BusinessField> {
  field: F;
  status: FieldStatus;
  /** Every distinct value found for this company, disagreements included. */
  values: AssessedValue<F>[];
  reasons: StatusReason[];
  /** Observations kept but not counted: other register entries, or dated after `now`. */
  excludedIds: string[];
}

type Obs<F extends BusinessField> = Observation<FieldValues[F]>;

const observations = <F extends BusinessField>(record: BusinessRecord, field: F): Obs<F>[] => (record.fields[field] ?? []) as Obs<F>[];
const knownAt = (o: Observation): number => o.retrievedAt ?? o.observedAt;
const isActive = (o: Observation, now: number): boolean => (o.supersededAt ?? Infinity) > now;
const isCurrent = (o: Observation, now: number): boolean => isActive(o, now) && now - o.observedAt <= MAX_AGE_MS[o.sourceType];
/** A model's reading or a weak match is a lead for a person, not support. */
const isReliable = (o: Observation): boolean => o.confidence !== 'low' && o.method !== 'model_extraction';

function disagree<F extends BusinessField>(field: F, obs: readonly Obs<F>[]): boolean {
  return obs.some((a, i) => obs.slice(i + 1).some((b) => !valuesAgree(field, a.value, b.value)));
}

/**
 * The registration this record is about: the complete one that the company or
 * the owner states and no other current source disputes. A register entry
 * cannot name itself: that would let any same-name entry attach.
 */
export function recordRegistration(record: BusinessRecord, now: number): Registration | undefined {
  const claims = observations(record, 'registration').filter((o) => o.sourceType !== 'registry' && knownAt(o) <= now && isActive(o, now));
  const current = claims.filter((o) => isCurrent(o, now));
  const used = current.length ? current : claims;
  if (disagree('registration', used)) return undefined;
  return used.find((o) => isReliable(o) && o.sourceType !== 'third_party' && registrationKey(o.value))?.value as Registration | undefined;
}

/** Is this observation about this company? True for every non-registry source. */
export function isJoined(o: Observation, own: Registration | undefined): boolean {
  if (o.sourceType !== 'registry') return true;
  const key = registrationKey(own);
  return key !== undefined && registrationKey(o.registryEntry) === key;
}

/** A register entry for this company's own registration, current and reliable at `at`. */
export function corroborates(o: Observation, own: Registration | undefined, at: number): boolean {
  return o.sourceType === 'registry' && knownAt(o) <= at && isJoined(o, own) && isCurrent(o, at) && isReliable(o);
}

/** Observations about this company, known at `now`, before date-based expiry. */
export function ownObservations<F extends BusinessField>(record: BusinessRecord, field: F, now: number): Obs<F>[] {
  const own = recordRegistration(record, now);
  return observations(record, field).filter((o) => knownAt(o) <= now && isActive(o, now) && isJoined(o, own));
}

/**
 * What the newest entry of the company's own registration says, when it is not
 * "active". An old entry still counts: a dissolution does not end because
 * nobody looked again. Only a newer entry replaces it.
 */
export function inactiveRegistration(record: BusinessRecord, now: number): Obs<'registrationStatus'>[] {
  const entries = ownObservations(record, 'registrationStatus', now).filter((o) => o.sourceType === 'registry' && isReliable(o));
  const newest = Math.max(...entries.map((o) => o.observedAt));
  return entries.filter((o) => o.observedAt === newest && o.value.state !== 'active');
}

/** Weakest first: a set is reported at the level of its least supported member. */
const STRENGTH = ['pending_review', 'stale', 'self_reported', 'registry_corroborated'] as const;

export function assessField<F extends BusinessField>(record: BusinessRecord, field: F, now: number): FieldAssessment<F> {
  const all = observations(record, field);
  const own = recordRegistration(record, now);
  const used = all.filter((o) => knownAt(o) <= now && isJoined(o, own));
  const single = (SINGLE_FIELDS as readonly string[]).includes(field);
  const newestRegistry = single ? Math.max(...used.filter((o) => o.sourceType === 'registry' && isReliable(o)).map((o) => o.observedAt)) : -Infinity;
  // Earlier editions are history. Different answers from the same edition date remain contradictory.
  const current = used.filter((o) => isCurrent(o, now) && (o.sourceType !== 'registry' || o.observedAt >= newestRegistry));
  const liveEvidence = new Set(current);
  const excluded = all.filter((o) => !used.includes(o));
  const reasons = new Set<StatusReason>();
  if (used.some((o) => !isActive(o, now))) reasons.add('source_replaced');

  if (excluded.some((o) => !isJoined(o, own))) reasons.add(own ? 'other_registration' : 'registration_unknown');
  if (!current.some((o) => o.sourceType === 'registry')) {
    if (used.some((o) => o.sourceType === 'registry')) reasons.add('registry_stale');
    for (const l of record.failedLookups) {
      if (l.sourceType === 'registry' && l.fields.includes(field) && l.at <= now) reasons.add(l.outcome === 'no_result' ? 'registry_no_result' : 'registry_unavailable');
    }
  }

  const groups: Obs<F>[][] = [];
  // Current first, so a stale value never becomes the face of a current one.
  for (const o of [...current, ...used.filter((x) => !liveEvidence.has(x))]) {
    const g = groups.find((x) => x.every((m) => valuesAgree(field, m.value, o.value)));
    if (g) g.push(o);
    else groups.push([o]);
  }
  const values = groups.map((g): AssessedValue<F> => {
    const live = g.filter((o) => liveEvidence.has(o));
    const support = live.filter(isReliable);
    const status = !live.length
      ? 'stale'
      : support.some((o) => o.sourceType === 'registry')
        ? 'registry_corroborated'
        : support.some((o) => o.sourceType === 'company_website')
          ? 'self_reported'
          : 'pending_review';
    return { value: g[0]!.value, status, observationIds: g.map((o) => o.id) };
  });

  let status: FieldStatus;
  if (!all.length) status = record.failedLookups.some((l) => l.fields.includes(field) && l.at <= now) ? 'unavailable' : 'not_researched';
  else if (!used.length) status = 'pending_review';
  else if (!current.length) status = 'stale';
  else if (single && disagree(field, current)) status = 'conflicting';
  else {
    const live = values.filter((v) => v.status !== 'stale');
    status = STRENGTH.find((s) => live.some((v) => v.status === s))!;
  }

  if (single && status !== 'conflicting' && disagree(field, used)) reasons.add('older_value_differs');
  if (field === 'legalName' && values.length > 1) {
    const former = ownObservations(record, 'formerNames', now).map((o) => normalizeName(o.value.name));
    if (values.some((v) => former.includes(normalizeName(v.value as string)))) reasons.add('former_name');
  }
  return { field, status, values, reasons: [...reasons], excludedIds: excluded.map((o) => o.id) };
}

export type KybState =
  | { state: 'not_started' | 'in_review' | 'complete' }
  /** A finished review that no longer covers the evidence. Never a judgement about the company. */
  | { state: 'review_due'; reasons: ('review_expired' | 'evidence_changed')[] };

const IDENTITY_FIELDS = ['legalName', 'country', 'registration', 'registrationStatus'] as const;

/** The stored review as of `now`. Evidence can only make a review due again; it can never complete one. */
export function kybState(record: BusinessRecord, now: number): KybState {
  if (record.kyb.status !== 'complete') return { state: record.kyb.status };
  const { reviewedAt } = record.kyb.review;
  const reasons: ('review_expired' | 'evidence_changed')[] = [];
  if (now - reviewedAt > KYB_REVIEW_MAX_AGE_MS) reasons.push('review_expired');
  if (IDENTITY_FIELDS.some((f) => changedSince(record, f, reviewedAt, now))) reasons.push('evidence_changed');
  return reasons.length ? { state: 'review_due', reasons } : { state: 'complete' };
}

function changedSince<F extends BusinessField>(record: BusinessRecord, field: F, since: number, now: number): boolean {
  // Joined as of the review: a later dispute over the registration must not hide the register entry that raised it.
  const own = recordRegistration(record, since);
  const known = observations(record, field).filter((o) => knownAt(o) <= now && isJoined(o, own));
  const before = known.filter((o) => knownAt(o) <= since && isActive(o, since));
  if (before.some((o) => !isActive(o, now) && !known.some((fresh) => isActive(fresh, now) && valuesAgree(field, fresh.value, o.value)))) return true;
  return known.some(
    (o) =>
      knownAt(o) > since && isActive(o, now) &&
      // Repeating a value the reviewer already saw, a disputed one included, is not a change.
      (before.length ? !before.some((b) => valuesAgree(field, b.value, o.value)) : field === 'registrationStatus' && (o.value as FieldValues['registrationStatus']).state !== 'active'),
  );
}
