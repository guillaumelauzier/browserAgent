/**
 * Configurable CRM schema: which header holds which field (#73, #76).
 *
 * The owner maps CRM column keys to header names. Before every write the
 * header row is read again and compared with the snapshot taken when the
 * preview was built, using the same drift detection as table jobs (#14):
 * any moved, renamed or missing column stops the write.
 */
import { detectColumnDrift, normHeader, type ColumnBinding, type ColumnDrift } from '../jobs/columns';
import { CRM_COLUMN_KEYS, type CrmColumnKey } from './types';

export interface CrmSchema {
  /** 1-based header row. */
  headerRow: number;
  /** CRM column key → header text. Unmapped keys are neither read nor written. */
  columns: Partial<Record<CrmColumnKey, string>>;
}

export const DEFAULT_SCHEMA: CrmSchema = {
  headerRow: 1,
  columns: {
    crmId: 'CRM ID',
    profileUrl: 'LinkedIn',
    name: 'Name',
    company: 'Company',
    role: 'Role',
    location: 'Location',
    email: 'Business email',
    phone: 'Business phone',
    website: 'Website',
    icpTags: 'ICP tags',
    icpRationale: 'ICP rationale',
    source: 'Source',
    lastVerified: 'Last verified',
    reviewStatus: 'Review status',
  },
};

/** CRM column key → 1-based column index. */
export type ColumnIndexes = Partial<Record<CrmColumnKey, number>>;

export type SchemaProblem =
  | { kind: 'no_identity_column' }
  | { kind: 'missing_header'; key: CrmColumnKey; header: string }
  | { kind: 'duplicate_header'; key: CrmColumnKey; header: string }
  | { kind: 'header_mapped_twice'; header: string }
  | { kind: 'invalid_header_row' };

export type SchemaResolution = { ok: true; indexes: ColumnIndexes; headers: string[] } | { ok: false; problems: SchemaProblem[] };

export function validateSchema(schema: CrmSchema): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  if (!Number.isInteger(schema.headerRow) || schema.headerRow < 1 || schema.headerRow > 100) problems.push({ kind: 'invalid_header_row' });
  if (!schema.columns.crmId?.trim() && !schema.columns.profileUrl?.trim()) problems.push({ kind: 'no_identity_column' });
  const seen = new Set<string>();
  for (const key of CRM_COLUMN_KEYS) {
    const h = normHeader(schema.columns[key]);
    if (!h) continue;
    if (seen.has(h)) problems.push({ kind: 'header_mapped_twice', header: schema.columns[key]!.trim() });
    seen.add(h);
  }
  return problems;
}

/** Finds each mapped header in the current header row. Missing or ambiguous headers are errors. */
export function resolveSchema(schema: CrmSchema, headerRow: readonly string[]): SchemaResolution {
  const problems = validateSchema(schema);
  const indexes: ColumnIndexes = {};
  const norm = headerRow.map(normHeader);
  for (const key of CRM_COLUMN_KEYS) {
    const want = schema.columns[key]?.trim();
    if (!want) continue;
    const hits = norm.flatMap((h, i) => (h === normHeader(want) ? [i + 1] : []));
    if (hits.length === 0) problems.push({ kind: 'missing_header', key, header: want });
    else if (hits.length > 1) problems.push({ kind: 'duplicate_header', key, header: want });
    else indexes[key] = hits[0]!;
  }
  if (problems.length) return { ok: false, problems };
  return { ok: true, indexes, headers: headerRow.map((h) => h.trim()) };
}

export function lastColumn(indexes: ColumnIndexes): number {
  return Math.max(1, ...Object.values(indexes).filter((n): n is number => typeof n === 'number'));
}

/** Bindings for the shared drift detector (#14). */
export function schemaBindings(indexes: ColumnIndexes, headers: readonly string[]): ColumnBinding[] {
  return (Object.entries(indexes) as [CrmColumnKey, number][]).map(([key, index]) => ({ key: `crm:${key}`, role: 'output', index, header: headers[index - 1] ?? '' }));
}

/** Compares the header row read now with the snapshot behind a preview. */
export function detectHeaderDrift(indexes: ColumnIndexes, snapshot: readonly string[], current: readonly string[]): ColumnDrift | undefined {
  return detectColumnDrift([...snapshot], schemaBindings(indexes, snapshot), [...current], { lastCol: lastColumn(indexes), now: 0 });
}

export function describeSchemaProblem(p: SchemaProblem): string {
  switch (p.kind) {
    case 'no_identity_column':
      return 'Map a CRM ID column or a LinkedIn profile column.';
    case 'missing_header':
      return `Header "${p.header}" (${p.key}) was not found.`;
    case 'duplicate_header':
      return `Header "${p.header}" (${p.key}) appears more than once.`;
    case 'header_mapped_twice':
      return `Header "${p.header}" is mapped to two fields.`;
    case 'invalid_header_row':
      return 'The header row must be between 1 and 100.';
  }
}
