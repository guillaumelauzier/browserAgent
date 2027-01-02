/**
 * Two spreadsheet views of the same companies (#369): possible partners and
 * competitors. One company can be in both, with its own reason and review in
 * each. A row shows market research only: reviews of the company (KYB) and of
 * persons are never read here.
 */
import { registrationKey } from '../compare';
import { assessField, inactiveRegistration, recordRegistration, type FieldStatus } from '../status';
import type { BusinessField, BusinessRecord, Confidence, Observation, RegistrationState } from '../types';

export const VIEWS = ['partners', 'competitors'] as const;
export type View = (typeof VIEWS)[number];

/** Why a company is in a view. A proposal until a person confirms it. */
export interface Classification {
  view: View;
  state: 'proposed' | 'confirmed' | 'rejected';
  confidence: Confidence;
  /** Observations in the record that support it. */
  observationIds: string[];
  /** Partners: the opportunity. Competitors: how they compete. */
  reason: string;
  /** Own products that theirs overlap with. */
  productOverlap: string[];
}

export interface Company {
  record: BusinessRecord;
  classifications: Classification[];
}

/** Columns this tool writes. */
export const MANAGED = ['key', 'legalName', 'country', 'registration', 'website', 'products', 'verification', 'role', 'reason', 'overlap', 'confidence', 'source', 'sourceDate'] as const;
export type ManagedColumn = (typeof MANAGED)[number];
/** Columns the owner fills. Never written, not even in a new row. */
export const MANUAL_HEADERS = ['Reviewer status', 'Follow-up'] as const;

export const headersOf = (view: View): Record<ManagedColumn, string> => ({
  key: 'Company key',
  legalName: 'Legal name',
  country: 'Country',
  registration: 'Registration',
  website: 'Website',
  products: 'Products',
  verification: 'Verification',
  role: view === 'partners' ? 'Partner status' : 'Competitor status',
  reason: view === 'partners' ? 'Partner opportunity' : 'How they compete',
  overlap: 'Product overlap',
  confidence: 'Confidence',
  source: 'Source',
  sourceDate: 'Source date',
});

export interface ViewRow {
  recordId: string;
  key: string;
  /** Domain keys are provisional: the company's register entry is not known. */
  provisional: boolean;
  /** The domain key the company had, or would have, before its registration was known. */
  domainKey?: string;
  cells: Record<ManagedColumn, string>;
}

export type Unplaced = { recordId: string; reason: 'no_identity' | 'same_key_as_another_record' | 'evidence_not_in_record' };

const MAX_CELL = 500;
/** One line of plain text. The write is RAW, so a leading `=` stays text in the sheet; exports guard it again. */
export const cellText = (s: string): string => {
  const t = s.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return t.length > MAX_CELL ? `${t.slice(0, MAX_CELL - 1).trimEnd()}…` : t;
};

const STATUS_TEXT: Record<FieldStatus, string> = {
  registry_corroborated: 'Confirmed by register',
  self_reported: 'Unknown: company statement only',
  pending_review: 'Unknown: needs review',
  stale: 'Unknown: evidence out of date',
  conflicting: 'Sources disagree',
  unavailable: 'Unknown: no source available',
  not_researched: 'Unknown: not researched',
};
const ENDED_TEXT: Record<Exclude<RegistrationState, 'active'>, string> = {
  dissolved: 'Dissolved, per register',
  in_liquidation: 'In liquidation, per register',
  suspended: 'Suspended, per register',
};
const WEAKEST: FieldStatus[] = ['conflicting', 'stale', 'pending_review', 'unavailable', 'not_researched', 'self_reported', 'registry_corroborated'];

/** A company that is not active is never just "confirmed". Doubts about its identity stay visible next to that. */
function verificationText(record: BusinessRecord, now: number): string {
  const identity = [assessField(record, 'legalName', now).status, assessField(record, 'registration', now).status];
  const weakest = WEAKEST.find((s) => identity.includes(s))!;
  const ended = [...new Set(inactiveRegistration(record, now).flatMap(({ value: { state } }) => (state === 'active' ? [] : [ENDED_TEXT[state]])))];
  return [...(ended.length && weakest === 'registry_corroborated' ? [] : [STATUS_TEXT[weakest]]), ...ended].join('; ');
}

type RowIdentity = Pick<ViewRow, 'key' | 'provisional' | 'domainKey'>;

function rowIdentity(record: BusinessRecord, now: number): RowIdentity | undefined {
  const domains = assessField(record, 'officialDomain', now);
  const domain = domains.values.length === 1 ? domains.values[0]!.value.toLowerCase().replace(/^www\./, '') : undefined;
  const reg = registrationKey(recordRegistration(record, now));
  const key = reg ? `reg:${reg}` : domain ? `domain:${domain}` : undefined;
  return key ? { key, provisional: !reg, ...(domain && { domainKey: `domain:${domain}` }) } : undefined;
}

/** Every key this company may have had in a worksheet, earlier registrations included. */
export function companyKeys(record: BusinessRecord): Set<string> {
  const registrations = (record.fields.registration ?? []).flatMap((o) => registrationKey(o.value) ?? []);
  const domains = (record.fields.officialDomain ?? []).map((o) => o.value.toLowerCase().replace(/^www\./, ''));
  return new Set([...registrations.map((r) => `reg:${r}`), ...domains.map((d) => `domain:${d}`)]);
}

export function buildRows(view: View, companies: readonly Company[], now: number): { rows: ViewRow[]; unplaced: Unplaced[] } {
  const unplaced: Unplaced[] = [];
  const rows: ViewRow[] = [];
  const keyed = companies.map((company) => ({ ...company, identity: rowIdentity(company.record, now) }));
  const keys = new Map<string, number>();
  const domainCount = new Map<string, { total: number; provisional: boolean }>();
  for (const { identity } of keyed) {
    if (!identity) continue;
    keys.set(identity.key, (keys.get(identity.key) ?? 0) + 1);
    if (identity.domainKey) {
      const prior = domainCount.get(identity.domainKey);
      domainCount.set(identity.domainKey, { total: (prior?.total ?? 0) + 1, provisional: identity.provisional || !!prior?.provisional });
    }
  }
  for (const { record, classifications, identity } of keyed) {
    const c = classifications.find((x) => x.view === view && x.state !== 'rejected');
    if (!c) continue;
    const shared = identity?.domainKey ? domainCount.get(identity.domainKey) : undefined;
    if ((identity && (keys.get(identity.key) ?? 0) > 1) || (shared?.provisional && shared.total > 1)) {
      unplaced.push({ recordId: record.id, reason: 'same_key_as_another_record' });
      continue;
    }
    const row = buildRow(record, c, identity, now);
    if ('reason' in row) unplaced.push(row);
    else rows.push(row);
  }
  return { rows, unplaced };
}

function buildRow(record: BusinessRecord, c: Classification, identity: RowIdentity | undefined, now: number): ViewRow | Unplaced {
  const all = Object.values(record.fields).flat() as Observation[];
  const cited = all.filter((o) => c.observationIds.includes(o.id) && (o.supersededAt ?? Infinity) > now);
  if (!c.observationIds.length || cited.length !== new Set(c.observationIds).size) return { recordId: record.id, reason: 'evidence_not_in_record' };
  if (!identity) return { recordId: record.id, reason: 'no_identity' };

  /** Current values; several when sources disagree, so that no side is dropped. */
  const shown = <F extends BusinessField>(f: F, text: (v: NonNullable<BusinessRecord['fields'][F]>[number]['value']) => string): string => {
    const a = assessField(record, f, now);
    const live = a.values.filter((v) => v.status !== 'stale');
    return cellText((live.length ? live : a.values).map((v) => text(v.value as never)).join(' | '));
  };

  const newest = Math.max(...cited.map((o) => o.observedAt));
  return {
    recordId: record.id,
    ...identity,
    cells: {
      key: cellText(identity.key),
      legalName: shown('legalName', (v) => v),
      country: shown('country', (v) => v),
      registration: shown('registration', (v) => [v.jurisdiction, v.authority, v.number].filter(Boolean).join(' ')),
      website: shown('officialDomain', (v) => v),
      products: shown('products', (v) => v),
      verification: verificationText(record, now),
      role: c.state === 'confirmed' ? 'Confirmed by reviewer' : 'Proposed',
      reason: cellText(c.reason),
      overlap: cellText(c.productOverlap.join(' | ')),
      confidence: c.confidence,
      source: cellText([...new Set(cited.flatMap((o) => (o.url ? [o.url] : [])))].join(' | ')),
      sourceDate: new Date(newest).toISOString().slice(0, 10),
    },
  };
}
