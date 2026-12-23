/**
 * What a reviewer still has to look at, and what was decided (#368).
 *
 * Open items are derived from the evidence each time, so an unresolved one
 * cannot get lost. Decisions are append-only and say who decided, when and on
 * what evidence. No decision approves, rejects or scores a company.
 */
import { registrationKey, valuesAgree } from '../compare';
import { KYB_REVIEW_MAX_AGE_MS, assessField, ownObservations, recordRegistration, type StatusReason } from '../status';
import { BUSINESS_FIELDS, type BusinessField, type BusinessRecord, type Observation } from '../types';
import { BUSINESS_LIMITS, validateBusinessRecord, type BusinessValidationOptions } from '../validate';
import type { CandidateSignal, CheckLedger } from './check';
import type { RegistryEntry } from './source';

export type ItemKind =
  /** Current sources give different values. */
  | 'conflict'
  /** A register entry that may or may not be this company. */
  | 'possible_match'
  | 'missing_identifier'
  /** The evidence, or the register part of it, is too old. */
  | 'expired'
  /** The register could not be asked. */
  | 'source_unavailable'
  /** The register was asked and has no such entry. This is not evidence against the company. */
  | 'no_register_entry'
  /** The register says the registration is not active. What that means for a relationship is a separate question. */
  | 'registration_not_active';

export type Verdict =
  /** `conflict`: this observation holds the right value. */
  | 'accept_value'
  /** `possible_match`. */
  | 'same_entity'
  | 'different_entity'
  /** `registration_not_active`: seen. */
  | 'noted'
  /** Any kind: looked at, not settled. The item stays open. */
  | 'needs_evidence';

export interface ReviewItem {
  /** Stable while the evidence is the same. */
  id: string;
  kind: ItemKind;
  field?: BusinessField;
  /** Everything the reviewer should see for this item. */
  evidenceIds: string[];
  reasons: (StatusReason | CandidateSignal)[];
  /** Earlier decisions on this item, oldest first. */
  history: Decision[];
}

export interface Decision {
  id: string;
  itemId: string;
  kind: ItemKind;
  field?: BusinessField;
  verdict: Verdict;
  reviewerRole: string;
  decidedAt: number;
  /** What the reviewer relied on. */
  evidenceIds: string[];
  /** What the item showed at that time. */
  shownIds: string[];
  acceptedId?: string;
  /** `possible_match`: the register entry, by key and name. */
  entry?: { key: string; legalName: string };
  note: string;
}

const ALLOWED: Record<ItemKind, readonly Verdict[]> = {
  conflict: ['accept_value', 'needs_evidence'],
  possible_match: ['same_entity', 'different_entity', 'needs_evidence'],
  registration_not_active: ['noted', 'needs_evidence'],
  // Only evidence closes these: a person cannot decide that a register answered.
  missing_identifier: ['needs_evidence'],
  expired: ['needs_evidence'],
  source_unavailable: ['needs_evidence'],
  no_register_entry: ['needs_evidence'],
};

const entryId = (e: RegistryEntry) => ({ key: registrationKey(e.registration) ?? '', legalName: e.legalName });

/** The latest settled decision about a register entry under the name it has now. */
export function candidateDecision(ledger: CheckLedger, e: RegistryEntry): 'same_entity' | 'different_entity' | undefined {
  const { key, legalName } = entryId(e);
  const d = ledger.decisions.filter((x) => x.kind === 'possible_match' && x.entry?.key === key && x.entry.legalName === legalName).at(-1)?.verdict;
  return d === 'same_entity' || d === 'different_entity' ? d : undefined;
}

export interface Queue {
  open: ReviewItem[];
  /** Settled for the evidence there is now. A new value opens the item again. */
  settled: ReviewItem[];
}

export function reviewQueue(record: BusinessRecord, ledger: CheckLedger, now: number): Queue {
  const queue: Queue = { open: [], settled: [] };
  const put = (item: Omit<ReviewItem, 'history'>, isSettled: (d: Decision) => boolean) => {
    const history = ledger.decisions.filter((d) => d.itemId === item.id && d.decidedAt <= now);
    const last = history.at(-1);
    (last && isSettled(last) ? queue.settled : queue.open).push({ ...item, history });
  };
  const never = () => false;
  const recent = (d: Decision) => now - d.decidedAt <= KYB_REVIEW_MAX_AGE_MS;

  for (const field of BUSINESS_FIELDS) {
    const a = assessField(record, field, now);
    const evidenceIds = [...a.values.flatMap((v) => v.observationIds), ...a.excludedIds];
    const item = (kind: ItemKind) => ({ id: `${kind}:${field}`, kind, field, evidenceIds, reasons: a.reasons });
    if (a.status === 'conflicting') {
      const all = (record.fields[field] ?? []) as Observation<never>[];
      // Settled only while every current value is one the reviewer saw.
      const seen = (d: Decision) => a.values.every((v) => v.status === 'stale' || all.some((o) => d.shownIds.includes(o.id) && valuesAgree(field, o.value, v.value as never)));
      put(item('conflict'), (d) => d.verdict === 'accept_value' && recent(d) && seen(d));
    }
    if (a.status === 'stale' || a.reasons.includes('registry_stale')) put(item('expired'), never);
    if (field === 'registration' && !recordRegistration(record, now) && a.status !== 'conflicting') put(item('missing_identifier'), never);
    if (field === 'registration') {
      const last = record.failedLookups.filter((l) => l.sourceType === 'registry' && l.at <= now).sort((x, y) => x.at - y.at).at(-1);
      const answered = ownObservations(record, field, now).some((o) => o.sourceType === 'registry') && !a.reasons.includes('registry_stale');
      if (last && !answered) put({ ...item(last.outcome === 'no_result' ? 'no_register_entry' : 'source_unavailable'), evidenceIds: [last.id] }, never);
    }
    if (field === 'registrationStatus') {
      const ended = ownObservations(record, 'registrationStatus', now).filter((o) => o.sourceType === 'registry' && o.value.state !== 'active');
      const latest = Math.max(...ownObservations(record, 'registrationStatus', now).filter((o) => o.sourceType === 'registry').map((o) => o.observedAt));
      const current = ended.filter((o) => o.observedAt === latest);
      if (current.length) put({ id: `registration_not_active:${current[0]!.value.state}`, kind: 'registration_not_active', field, evidenceIds: current.map((o) => o.id), reasons: [] }, (d) => d.verdict === 'noted' && recent(d));
    }
  }
  for (const c of ledger.candidates) {
    const { key, legalName } = entryId(c.entry);
    put({ id: `possible_match:${key}:${legalName}`, kind: 'possible_match', field: 'registration', evidenceIds: [c.id], reasons: c.signals }, (d) => d.verdict === 'same_entity' || d.verdict === 'different_entity');
  }
  return queue;
}

export interface DecisionInput {
  itemId: string;
  verdict: Verdict;
  reviewerRole: string;
  evidenceIds: string[];
  /** `accept_value` only. */
  acceptedId?: string;
  note: string;
}

export type DecisionError = 'unknown_item' | 'verdict_not_allowed' | 'role_not_authorized' | 'evidence_missing' | 'evidence_unknown' | 'note_not_allowed' | 'record_not_valid';

/**
 * Records a person's decision. Call it only from an explicit action of the
 * reviewer: this function can check the role, not that somebody acted.
 */
export function decide(
  record: BusinessRecord,
  ledger: CheckLedger,
  input: DecisionInput,
  o: BusinessValidationOptions & { newId(prefix: string): string },
): { ok: true; record: BusinessRecord; ledger: CheckLedger } | { ok: false; error: DecisionError } {
  const fail = (error: DecisionError) => ({ ok: false, error }) as const;
  if (!o.reviewerRoles?.includes(input.reviewerRole)) return fail('role_not_authorized');
  const queue = reviewQueue(record, ledger, o.now);
  // A settled item can be decided again: the later decision counts, the earlier one stays in the history.
  const item = [...queue.open, ...queue.settled].find((i) => i.id === input.itemId);
  if (!item) return fail('unknown_item');
  if (!ALLOWED[item.kind].includes(input.verdict)) return fail('verdict_not_allowed');

  const known = new Set([...Object.values(record.fields).flatMap((l) => l.map((x) => x.id)), ...record.failedLookups.map((l) => l.id), ...ledger.candidates.map((c) => c.id)]);
  if (input.evidenceIds.some((id) => !known.has(id))) return fail('evidence_unknown');
  // "Needs evidence" may cite nothing; a decision that settles something may not.
  if (input.verdict !== 'needs_evidence' && !input.evidenceIds.some((id) => item.evidenceIds.includes(id))) return fail('evidence_missing');
  if (input.verdict === 'accept_value' ? !input.acceptedId || !item.evidenceIds.includes(input.acceptedId) || !input.evidenceIds.includes(input.acceptedId) : input.acceptedId !== undefined) return fail('evidence_missing');
  if (!noteAllowed(input.note, o)) return fail('note_not_allowed');

  const candidate = item.kind === 'possible_match' ? ledger.candidates.find((c) => item.evidenceIds.includes(c.id)) : undefined;
  let next = structuredClone(record);
  if (input.verdict === 'same_entity' && candidate) {
    const own = recordRegistration(record, o.now);
    if (registrationKey(own) !== registrationKey(candidate.entry.registration)) {
      // The reviewer states whose entry it is. The register's own data is added by the next check.
      (next.fields.registration ??= []).push({ id: o.newId('obs'), value: { ...candidate.entry.registration }, sourceType: 'owner', observedAt: o.now, method: 'owner_entry', confidence: 'high' });
      const valid = validateBusinessRecord(next, o);
      if (!valid.ok) return fail('record_not_valid');
      next = valid.record;
    }
  }
  const decision: Decision = {
    id: o.newId('decision'),
    itemId: item.id,
    kind: item.kind,
    ...(item.field ? { field: item.field } : {}),
    verdict: input.verdict,
    reviewerRole: input.reviewerRole,
    decidedAt: o.now,
    evidenceIds: [...input.evidenceIds],
    shownIds: [...item.evidenceIds],
    ...(input.acceptedId ? { acceptedId: input.acceptedId } : {}),
    ...(candidate ? { entry: entryId(candidate.entry) } : {}),
    note: input.note,
  };
  return { ok: true, record: next, ledger: { ...structuredClone(ledger), decisions: [...structuredClone(ledger.decisions), decision] } };
}

/** The record's own rule for free text: no contact details and no identity documents. */
function noteAllowed(note: string, o: BusinessValidationOptions): boolean {
  if (note.length > BUSINESS_LIMITS.locator) return false;
  const probe = { schemaVersion: 1, id: 'note', fields: { country: [{ id: 'n', value: 'XA', sourceType: 'owner', locator: note, observedAt: o.now, method: 'owner_entry', confidence: 'high' }] }, failedLookups: [], kyb: { status: 'not_started' }, individualChecks: [] };
  return validateBusinessRecord(probe, { now: o.now }).ok;
}

