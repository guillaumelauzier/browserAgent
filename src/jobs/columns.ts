/**
 * Column drift detection for table jobs (issue #14).
 *
 * A job binds variables and roles to 1-based column indexes when it is created.
 * If someone inserts, moves, renames or deletes a column while the job runs,
 * those indexes point at the wrong data and a write would land in the wrong
 * column. Before writing, the runner re-reads the header row and compares it
 * with the snapshot taken at creation (or at the last remap). Any difference
 * in a column the job uses pauses the job until the user confirms a mapping.
 */
import type { JobColumn, JobRecord } from './types';

export type BindingRole = 'input' | 'output' | 'status' | 'url' | 'dedupe';

/** One column the job reads or writes. `key` is stable across remaps. */
export interface ColumnBinding {
  /** `var:<variable>`, `status`, `url` or `dedupe`. */
  key: string;
  role: BindingRole;
  variable?: string;
  /** 1-based column index. */
  index: number;
  /** Header expected at `index`. */
  header: string;
}

export type DriftKind = 'moved' | 'renamed' | 'missing';

export interface ColumnDriftEntry {
  key: string;
  role: BindingRole;
  variable?: string;
  /** Header the job expects. */
  header: string;
  /** Column the job expected it in. */
  expected: number;
  /** Header now found at `expected` ('' if empty). */
  found: string;
  kind: DriftKind;
  /** Where the expected header is now, if it occurs exactly once elsewhere. */
  suggested?: number;
}

export interface ColumnDrift {
  detectedAt: number;
  entries: ColumnDriftEntry[];
  /** Current header row as read when drift was detected. */
  headers: string[];
  /** True when every entry has a unique suggested column. */
  suggestionComplete: boolean;
}

/** Header comparison ignores case and surrounding/repeated whitespace. */
export const normHeader = (h: string | undefined): string => (h ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** Every column the job depends on, with the header it expects there. */
export function jobBindings(job: Pick<JobRecord, 'config' | 'headers'>): ColumnBinding[] {
  const cfg = job.config;
  const at = (i: number) => job.headers[i - 1] ?? '';
  const out: ColumnBinding[] = cfg.columns
    .filter((c) => c.role !== 'ignore')
    .map((c) => ({ key: `var:${c.variable}`, role: c.role as 'input' | 'output', variable: c.variable, index: c.index, header: at(c.index) }));
  out.push({ key: 'status', role: 'status', index: cfg.statusColumn, header: at(cfg.statusColumn) });
  if (cfg.urlColumn) out.push({ key: 'url', role: 'url', index: cfg.urlColumn, header: at(cfg.urlColumn) });
  if (cfg.dedupeColumn) out.push({ key: 'dedupe', role: 'dedupe', index: cfg.dedupeColumn, header: at(cfg.dedupeColumn) });
  return out;
}

/**
 * Compares the expected bindings with the current header row.
 *
 * - A binding whose header no longer sits in its column is drift; it is
 *   classified as `moved` (the header occurs elsewhere), `renamed` (a different
 *   header now sits there) or `missing` (the column is empty).
 * - `allowBlankStatus`: the status column may still be empty before the job
 *   writes its "Agent status" header.
 * - Blank expected headers cannot be tracked by name, so when any used column
 *   has a blank header, every header up to `lastCol` must match exactly; a
 *   shift anywhere is reported on the blank-header bindings.
 */
export function detectColumnDrift(
  expectedHeaders: string[],
  bindings: ColumnBinding[],
  current: string[],
  opts: { lastCol: number; allowBlankStatus?: boolean; now?: number },
): ColumnDrift | undefined {
  const cur = current.map(normHeader);
  const positions = new Map<string, number[]>();
  cur.forEach((h, i) => {
    if (h) positions.set(h, [...(positions.get(h) ?? []), i + 1]);
  });
  const statusIndex = bindings.find((b) => b.role === 'status')?.index;
  const prefixShifted = () => {
    for (let i = 0; i < opts.lastCol; i++) {
      if (opts.allowBlankStatus && i + 1 === statusIndex && !cur[i]) continue;
      if (normHeader(expectedHeaders[i]) !== (cur[i] ?? '')) return true;
    }
    return false;
  };
  const entries: ColumnDriftEntry[] = [];
  for (const b of bindings) {
    const want = normHeader(b.header);
    const have = cur[b.index - 1] ?? '';
    if (want === have) {
      if (want || !prefixShifted()) continue;
    } else if (b.role === 'status' && opts.allowBlankStatus && !have) {
      continue;
    }
    const where = want ? (positions.get(want) ?? []).filter((p) => p !== b.index) : [];
    const kind: DriftKind = where.length ? 'moved' : have ? 'renamed' : 'missing';
    entries.push({
      key: b.key,
      role: b.role,
      ...(b.variable && { variable: b.variable }),
      header: b.header,
      expected: b.index,
      found: (current[b.index - 1] ?? '').trim(),
      kind,
      ...(where.length === 1 && { suggested: where[0] }),
    });
  }
  if (!entries.length) return undefined;
  return { detectedAt: opts.now ?? Date.now(), entries, headers: current.map((h) => h.trim()), suggestionComplete: entries.every((e) => e.suggested !== undefined) };
}

export function describeDrift(d: ColumnDrift): string {
  const parts = d.entries.map((e) => {
    const name = `"${e.header || `column ${e.expected}`}"`;
    if (e.kind === 'moved') return `${name} moved from column ${e.expected}${e.suggested ? ` to column ${e.suggested}` : ''}`;
    if (e.kind === 'renamed') return `${name} in column ${e.expected} is now "${e.found}"`;
    return `${name} is no longer in column ${e.expected}`;
  });
  return `The table's columns changed since the job started: ${parts.join('; ')}. Nothing was written. Confirm the column mapping, then Resume.`;
}

/** A remap: binding key → new 1-based column index. Unlisted bindings keep their column. */
export type ColumnRemap = Record<string, number>;

/** Applies a remap to a job's configuration (indexes only; roles and variables never change). */
export function applyRemap(job: Pick<JobRecord, 'config'>, remap: ColumnRemap, currentHeaders: string[]): { columns: JobColumn[]; statusColumn: number; urlColumn?: number; dedupeColumn?: number } {
  const cfg = job.config;
  const pick = (key: string, old: number) => remap[key] ?? old;
  const columns = cfg.columns.map((c) => {
    if (c.role === 'ignore') return c;
    const index = pick(`var:${c.variable}`, c.index);
    return { ...c, index, header: (currentHeaders[index - 1] ?? '').trim() };
  });
  const statusColumn = pick('status', cfg.statusColumn);
  return {
    columns,
    statusColumn,
    ...(cfg.urlColumn && { urlColumn: pick('url', cfg.urlColumn) }),
    ...(cfg.dedupeColumn && { dedupeColumn: pick('dedupe', cfg.dedupeColumn) }),
  };
}
