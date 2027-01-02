/**
 * What changed about a company since the last look, and what needs a new look
 * (#369). Alerts are for a person to read. They write nothing.
 */
import { valuesAgree } from '../compare';
import { assessField, type FieldStatus } from '../status';
import { BUSINESS_FIELDS, type BusinessField, type BusinessRecord } from '../types';

export interface FieldAlert {
  recordId: string;
  field: BusinessField;
  /** `value`: another value than before. `support`: the same values, but better or worse supported. */
  kind: 'value' | 'support';
  before: { status: FieldStatus; values: unknown[]; observationIds: string[] };
  after: { status: FieldStatus; values: unknown[]; observationIds: string[] };
}

/**
 * Compares two states of one record. Seeing the same value again, a new date or
 * another spelling is not a change. Ageing alone is not one either: see
 * `sourcesToRefresh`.
 */
export function detectChanges(before: BusinessRecord, after: BusinessRecord, then: number, now: number): FieldAlert[] {
  if (before.id !== after.id) throw new Error('These are two different records.');
  return BUSINESS_FIELDS.flatMap((field): FieldAlert[] => {
    const [a, b] = [assessField(before, field, then), assessField(after, field, now)];
    const live = (x: typeof a) => x.values.filter((v) => v.status !== 'stale');
    const [va, vb] = [live(a), live(b)];
    const has = (list: typeof va, v: (typeof va)[number]) => list.some((x) => valuesAgree(field, x.value, v.value));
    const side = (x: typeof a, v: typeof va) => ({ status: x.status, values: v.map((y) => y.value), observationIds: v.flatMap((y) => y.observationIds) });
    const sourceReplaced = (after.fields[field] ?? []).some((o) => o.supersededAt !== undefined && o.supersededAt > then && o.supersededAt <= now);
    const kind = vb.some((v) => !has(va, v)) || ((b.status !== 'stale' || sourceReplaced) && va.some((v) => !has(vb, v))) ? 'value' : a.status !== b.status && b.status !== 'stale' ? 'support' : undefined;
    return kind ? [{ recordId: after.id, field, kind, before: side(a, va), after: side(b, vb) }] : [];
  });
}

/** Fields whose evidence, or whose register evidence, is too old. */
export function sourcesToRefresh(record: BusinessRecord, now: number): { field: BusinessField; observationIds: string[] }[] {
  return BUSINESS_FIELDS.flatMap((field) => {
    const a = assessField(record, field, now);
    return a.status === 'stale' || a.reasons.includes('registry_stale') ? [{ field, observationIds: a.values.flatMap((v) => v.observationIds) }] : [];
  });
}
