/**
 * Matching export rows to the worksheet (#358). Pure: nothing is read,
 * stored or written here. Every row read gets exactly one disposition.
 *
 * Contacts match by CRM ID and canonical profile link only. A shared name is
 * at most a question for the owner. A cell that holds anything is the
 * owner's: it is never replaced, only reported as kept.
 */
import { AgentError } from '../../shared/types/results';
import { normalizeField } from '../capture';
import { identityKeys, identityKeysDisagree, normalizeCrmId } from '../identity';
import { diffRow, findRow, type IndexedRow, type RowIndex } from '../plan';
import { normalizeProfileUrl } from '../profileUrl';
import type { ColumnIndexes } from '../schema';
import { IDENTITY_KEYS } from '../sync';
import { CONTACT_FIELDS, isEmptyCell, type ContactField, type ContactFields, type CrmColumnKey } from '../types';
import type { ImportField, ImportRow } from './exportFile';

export const DISPOSITIONS = ['new', 'update', 'unchanged', 'duplicate', 'ambiguous', 'excluded', 'rejected'] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

export type ImportReason =
  | NonNullable<ImportRow['problem']>
  | 'no_identity'
  | 'invalid_profile_url'
  | 'no_worksheet_column'
  | 'excluded_by_owner'
  | 'removed_from_worksheet'
  | 'keys_conflict_in_file'
  | 'details_conflict_in_file'
  | 'keys_conflict_in_worksheet'
  | 'duplicate_in_worksheet'
  | 'same_name';

/** A row with something to write, or a question for the owner. The only rows ever stored. */
export interface StagedRow {
  /** Line of the file; unique per import. */
  line: number;
  disposition: 'new' | 'update' | 'ambiguous';
  reason?: ImportReason;
  contactId: string;
  keys: string[];
  /** Shown to the owner. */
  name: string;
  /** Exactly what would be written: every value of a new row, or only the blank cells of an existing one. */
  values: Partial<Record<CrmColumnKey, string>>;
  /** Worksheet row that raised the question (a hint, never an identity). */
  rowHint?: number;
  /** The owner may decide that this is another person and add it. */
  canAdd?: boolean;
}

export interface ImportSummary {
  rows: number;
  counts: Record<Disposition, number>;
  reasons: Partial<Record<ImportReason, number>>;
  /** Cells to be written, by column. */
  newCells: Partial<Record<CrmColumnKey, number>>;
  filledCells: Partial<Record<CrmColumnKey, number>>;
  /** Cells whose value differs from the export and is kept, by column. */
  kept: Partial<Record<CrmColumnKey, number>>;
  /** Cells an earlier import filled and the owner emptied: left empty. */
  keptEmpty: number;
  /** Matched or new contacts for which the export holds no value. Not the same as "has none". */
  notInExport: { email: number; phone: number };
  contacts: number;
  /** Values that are not valid for their field and were left out. */
  unusable: Partial<Record<ContactField | 'profileUrl' | 'crmId', number>>;
  problems: { line: number; disposition: Disposition; reason: ImportReason }[];
  samples: Pick<StagedRow, 'line' | 'disposition' | 'name' | 'values'>[];
}

const MAX_PROBLEMS = 20;
const MAX_SAMPLES = 10;

/** What earlier imports wrote for a contact, looked up by any of its keys. */
export interface WrittenBefore {
  fields: CrmColumnKey[];
}

export interface ReconcileInput {
  index: RowIndex;
  /** Every data row with content, for the name check. */
  rows: readonly IndexedRow[];
  indexes: ColumnIndexes;
  /** Value for the Source column of new rows. */
  source: string;
  /** Details the owner captured in the CRM, by identity key. */
  captured: ReadonlyMap<string, ContactFields>;
}

/** What is remembered about one row's contact, resolved by the caller (hashing is asynchronous). */
export interface Remembered {
  excluded: boolean;
  written?: WrittenBefore;
}

const nameKey = (s: string | undefined) => (s ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
const same = (a: string, b: string) => nameKey(a) === nameKey(b);

function comparableField(field: ContactField, value: string): string {
  if (field === 'email' || field === 'website') return value;
  if (field === 'phone') return value.replace(/[\s().-]/g, '');
  return nameKey(value);
}

function conflictingDetails(records: readonly ContactFields[]): boolean {
  if (records.length < 2) return false;
  const first: ContactFields = {};
  for (const fields of records) for (const field of CONTACT_FIELDS) {
    // Display names commonly vary between exports. Stable keys establish
    // identity, and a duplicate's name or complementary fields are not merged.
    if (field === 'name') continue;
    const value = fields[field];
    if (!value) continue;
    const comparable = comparableField(field, value);
    if (first[field] && first[field] !== comparable) return true;
    first[field] = comparable;
  }
  return false;
}

const kindOf = (key: string) => key.slice(0, key.indexOf(':'));

interface Normalized {
  keys: string[];
  identity: Partial<Record<'crmId' | 'profileUrl', string>>;
  fields: ContactFields;
  unusable: (ContactField | 'profileUrl' | 'crmId')[];
}

interface PreparedRow {
  line: number;
  contact: Normalized | { reason: ImportReason };
  remembered: Remembered;
}

/** Validates one row's values with the CRM's own rules. Blank or invalid values are left out, never guessed. */
export function normalizeRow(v: Partial<Record<ImportField, string>>): Normalized | { reason: ImportReason } {
  const unusable: Normalized['unusable'] = [];
  const identity: Normalized['identity'] = {};
  if (v.crmId) {
    const id = normalizeCrmId(v.crmId);
    if (id) identity.crmId = id;
    else unusable.push('crmId');
  }
  if (v.profileUrl) {
    const p = normalizeProfileUrl(v.profileUrl);
    if (p.ok) identity.profileUrl = p.url;
    else unusable.push('profileUrl');
  }
  const keys = identityKeys(identity.crmId, identity.profileUrl);
  if (!keys.length) return { reason: v.profileUrl ? 'invalid_profile_url' : 'no_identity' };
  const fields: ContactFields = {};
  for (const f of CONTACT_FIELDS) {
    const raw = f === 'name' ? v.name || [v.firstName, v.lastName].filter(Boolean).join(' ') : v[f];
    if (!raw) continue;
    const value = normalizeField(f, raw);
    if (value) fields[f] = value;
    else unusable.push(f);
  }
  return { keys, identity, fields, unusable };
}

export class Reconciler {
  readonly staged: StagedRow[] = [];
  private readonly pending: PreparedRow[] = [];
  private finished = false;
  /** Identity keys of the contacts read so far, and the worksheet rows they pointed at. */
  private readonly seen = new Map<string, ReadonlySet<number>>();
  private readonly byName = new Map<string, IndexedRow[]>();
  private readonly summary: ImportSummary = {
    rows: 0,
    counts: Object.fromEntries(DISPOSITIONS.map((d) => [d, 0])) as Record<Disposition, number>,
    reasons: {},
    newCells: {},
    filledCells: {},
    kept: {},
    keptEmpty: 0,
    notInExport: { email: 0, phone: 0 },
    contacts: 0,
    unusable: {},
    problems: [],
    samples: [],
  };

  constructor(private readonly d: ReconcileInput) {
    const col = d.indexes.name;
    if (!col) return;
    for (const r of d.rows) {
      const n = nameKey(r.cells[col - 1]?.value);
      if (!n) continue;
      const byName = this.byName.get(n) ?? [];
      byName.push(r);
      this.byName.set(n, byName);
    }
  }

  add(row: ImportRow, remembered: Remembered): void {
    if (this.finished) throw new AgentError('INVALID_STATE', 'This file has already been checked. Start a new import.', false);
    this.pending.push({ line: row.line, contact: row.problem ? { reason: row.problem } : normalizeRow(row.values), remembered });
  }

  private count(row: PreparedRow, holds: ReadonlyMap<string, ImportReason>): void {
    const s = this.summary;
    const r = this.classify(row, holds);
    s.rows++;
    s.counts[r.disposition]++;
    if (r.reason) {
      s.reasons[r.reason] = (s.reasons[r.reason] ?? 0) + 1;
      if (s.problems.length < MAX_PROBLEMS && r.disposition !== 'excluded') s.problems.push({ line: row.line, disposition: r.disposition, reason: r.reason });
    }
    if (r.staged) {
      this.staged.push(r.staged);
      if (r.staged.disposition !== 'ambiguous') {
        const into = r.staged.disposition === 'new' ? s.newCells : s.filledCells;
        for (const k of Object.keys(r.staged.values) as CrmColumnKey[]) into[k] = (into[k] ?? 0) + 1;
        if (s.samples.length < MAX_SAMPLES) s.samples.push({ line: row.line, disposition: r.staged.disposition, name: r.staged.name, values: r.staged.values });
      }
    }
  }

  /** The totals, checked: the dispositions add up to the rows read, or the import is refused. */
  finish(rowsRead: number): ImportSummary {
    const received = this.finished ? this.summary.rows : this.pending.length;
    if (received !== rowsRead) throw new AgentError('INTERNAL', `The import counted ${received} of ${rowsRead} rows. Nothing was stored; choose the file again.`, false);
    if (!this.finished) {
      const holds = this.holdIdentities();
      for (const row of this.pending) this.count(row, holds);
      this.pending.length = 0;
      this.finished = true;
    }
    return this.summary;
  }

  private worksheetMatch(keys: readonly string[]) {
    const { index } = this.d;
    const rows = new Set(keys.flatMap((k) => index.byKey.get(k)?.row ?? []));
    const hit = findRow(index, keys);
    const mixed = hit === 'duplicate' ? rows.size > 1 && !keys.some((k) => index.duplicateKeys.has(k)) : !!hit && identityKeysDisagree(keys, hit.keys);
    return { rows, hit, mixed };
  }

  /** Link credible aliases across the entire file before any row becomes writable. */
  private holdIdentities(): Map<string, ImportReason> {
    const linked = new Map<string, Set<string>>();
    const excluded = new Set<string>();
    const records = new Map<string, { contact: Normalized; matched: boolean }[]>();
    for (const { contact, remembered } of this.pending) {
      if ('reason' in contact) continue;
      const { hit, mixed } = this.worksheetMatch(contact.keys);
      if (mixed) continue;
      const first = contact.keys[0]!;
      const imports = records.get(first) ?? [];
      imports.push({ contact, matched: !!hit });
      records.set(first, imports);
      for (const key of contact.keys) {
        const other = linked.get(key) ?? new Set<string>();
        for (const alias of contact.keys) if (alias !== key) other.add(alias);
        linked.set(key, other);
        if (remembered.excluded) excluded.add(key);
      }
    }
    const visited = new Set<string>();
    const holds = new Map<string, ImportReason>();
    for (const key of linked.keys()) {
      if (visited.has(key)) continue;
      const group = [key];
      visited.add(key);
      for (const member of group) {
        for (const alias of linked.get(member)!) {
          if (visited.has(alias)) continue;
          visited.add(alias);
          group.push(alias);
        }
      }
      const imports = group.flatMap((member) => records.get(member) ?? []);
      const mixedMatch = imports.some((row) => row.matched) && imports.some((row) => !row.matched);
      const reason = group.some((member) => excluded.has(member)) ? 'excluded_by_owner'
        : group.length > 2 ? 'keys_conflict_in_file'
        : mixedMatch ? 'keys_conflict_in_worksheet'
        : conflictingDetails(imports.map(({ contact }) => contact.fields)) ? 'details_conflict_in_file' : undefined;
      if (reason) for (const member of group) holds.set(member, reason);
    }
    return holds;
  }

  private classify(row: PreparedRow, holds: ReadonlyMap<string, ImportReason>): { disposition: Disposition; reason?: ImportReason; staged?: StagedRow } {
    const { contact: n, remembered } = row;
    if ('reason' in n) return { disposition: 'rejected', reason: n.reason };
    const { indexes } = this.d;
    for (const u of n.unusable) this.summary.unusable[u] = (this.summary.unusable[u] ?? 0) + 1;

    const base = { line: row.line, contactId: n.keys[0]!, keys: n.keys, name: n.fields.name ?? '' };
    const ask = (reason: ImportReason, extra: Partial<StagedRow> = {}) => ({ disposition: 'ambiguous' as const, reason, staged: { ...base, disposition: 'ambiguous' as const, reason, values: {}, ...extra } });

    const hold = n.keys.map((key) => holds.get(key)).find(Boolean);
    if (remembered.excluded || hold === 'excluded_by_owner') return { disposition: 'excluded', reason: 'excluded_by_owner' };
    const { rows, hit, mixed } = this.worksheetMatch(n.keys);
    // The row mixes two contacts. It claims neither, so a correct row for either one still counts.
    if (mixed) return ask('keys_conflict_in_worksheet', hit && hit !== 'duplicate' ? { rowHint: hit.row } : {});
    if (hold) return ask(hold);
    const earlier = n.keys.map((key) => this.seen.get(key)).find(Boolean);
    // A repeated contact whose other key belongs to another worksheet row is not simply a duplicate.
    if (earlier && [...rows].some((r) => !earlier.has(r))) return ask('keys_conflict_in_worksheet');
    for (const k of n.keys) this.seen.set(k, earlier ?? rows);
    if (earlier) return { disposition: 'duplicate' };

    // Only a key the worksheet has a column for can match a row, or find a new one again.
    if (!n.keys.some((k) => indexes[kindOf(k) === 'crm' ? 'crmId' : 'profileUrl'])) return { disposition: 'rejected', reason: 'no_worksheet_column' };
    if (hit === 'duplicate') return ask('duplicate_in_worksheet');
    if (!hit && remembered.written) return { disposition: 'excluded', reason: 'removed_from_worksheet' };

    this.summary.contacts++;
    if (!n.fields.email) this.summary.notInExport.email++;
    if (!n.fields.phone) this.summary.notInExport.phone++;

    if (!hit) {
      const values: StagedRow['values'] = {};
      for (const [k, v] of Object.entries({ ...n.identity, ...n.fields, source: this.d.source }) as [CrmColumnKey, string][]) if (indexes[k]) values[k] = v;
      const twin = this.sameName(n);
      if (twin) return ask('same_name', { rowHint: twin.row, values, canAdd: true });
      return { disposition: 'new', staged: { ...base, disposition: 'new', values } };
    }

    const values = this.blanksToFill(n, hit, remembered.written);
    return Object.keys(values).length ? { disposition: 'update', staged: { ...base, disposition: 'update', values } } : { disposition: 'unchanged' };
  }

  /** A row with the same name that may be the same person: it has no profile link to compare, or the same company. */
  private sameName(n: Normalized): IndexedRow | undefined {
    const { company } = this.d.indexes;
    return this.byName.get(nameKey(n.fields.name))?.find((r) => {
      if (!r.keys.some((k) => kindOf(k) === 'li') || !n.identity.profileUrl) return true;
      const theirs = company ? r.cells[company - 1]?.value : undefined;
      return !!theirs?.trim() && !!n.fields.company && same(theirs, n.fields.company);
    });
  }

  private blanksToFill(n: Normalized, hit: IndexedRow, written: WrittenBefore | undefined): StagedRow['values'] {
    const values: StagedRow['values'] = {};
    const mine = this.d.captured;
    const captured = [...new Set([...n.keys, ...hit.keys])].map((k) => mine.get(k)).find(Boolean);
    const proposed: StagedRow['values'] = { ...n.fields };
    // Keys agree here, so an identity column is only ever filled, never compared as text.
    for (const k of IDENTITY_KEYS as ('crmId' | 'profileUrl')[]) if (n.identity[k] && !hit.keys.some((h) => kindOf(h) === (k === 'crmId' ? 'crm' : 'li'))) proposed[k] = n.identity[k];
    for (const c of diffRow(hit.cells, this.d.indexes, proposed)) {
      if (c.kind === 'unchanged' || (!c.formula && same(c.before, c.after))) continue;
      const own = captured?.[c.key as ContactField];
      if (!isEmptyCell(hit.cells[c.column - 1]) || (own && !same(own, c.after))) this.summary.kept[c.key] = (this.summary.kept[c.key] ?? 0) + 1;
      else if (written?.fields.includes(c.key)) this.summary.keptEmpty++;
      else if (!own) values[c.key] = c.after;
    }
    return values;
  }
}
