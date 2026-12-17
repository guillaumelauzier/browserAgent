import type { JobColumn, JobConfig } from './types';

export const STATUS_HEADER = 'Agent status';
export const MAX_CELL_CHARS = 50_000;

/** Statuses that mean "already handled": not picked up again unless `reprocess`. */
export function isProcessedStatus(status: string): boolean {
  return /^(done|needs review|skipped)\b/i.test(status.trim());
}

export function isLinkedInUrl(value: string): boolean {
  try {
    const u = new URL(value.trim());
    return /^https?:$/.test(u.protocol) && (u.hostname === 'linkedin.com' || u.hostname.endsWith('.linkedin.com'));
  } catch {
    return false;
  }
}

/** Normalises a dedupe key: case, whitespace, and URL noise (scheme, www., trailing slash, query). */
export function dedupeKey(value: string): string {
  const v = value.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!v) return '';
  try {
    const u = new URL(v);
    if (/^https?:$/.test(u.protocol)) return `${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    /* not a URL */
  }
  return v;
}

export const inputColumns = (cols: JobColumn[]) => cols.filter((c) => c.role === 'input');
export const outputColumns = (cols: JobColumn[]) => cols.filter((c) => c.role === 'output');

export function rowInputs(cols: JobColumn[], row: string[]): Record<string, string> {
  return Object.fromEntries(inputColumns(cols).map((c) => [c.variable, (row[c.index - 1] ?? '').trim()]));
}

export interface RowSelection {
  queue: number[];
  processedBefore: number[];
  duplicates: { row: number; of: number }[];
  empty: number[];
  total: number;
}

/**
 * Decides which data rows a job processes. Empty rows (no input values) are
 * ignored; rows whose status says they were handled are skipped unless
 * `reprocess`; rows whose dedupe key matches an earlier row are duplicates.
 */
export function selectRows(rows: string[][], cfg: Pick<JobConfig, 'headerRow' | 'columns' | 'dedupeColumn' | 'reprocess' | 'startRow' | 'maxRows'>, statusCol: number | undefined): RowSelection {
  const first = Math.max(cfg.headerRow + 1, cfg.startRow ?? 0);
  const out: RowSelection = { queue: [], processedBefore: [], duplicates: [], empty: [], total: 0 };
  const seen = new Map<string, number>();
  const inputs = inputColumns(cfg.columns);
  for (let r = cfg.headerRow + 1; r <= rows.length; r++) {
    const row = rows[r - 1] ?? [];
    if (!inputs.some((c) => (row[c.index - 1] ?? '').trim())) {
      if (r >= first) out.empty.push(r);
      continue;
    }
    // Dedupe considers every data row, including ones before startRow and ones already processed.
    let dupOf: number | undefined;
    if (cfg.dedupeColumn) {
      const key = dedupeKey(row[cfg.dedupeColumn - 1] ?? '');
      if (key) {
        dupOf = seen.get(key);
        if (dupOf === undefined) seen.set(key, r);
      }
    }
    if (r < first) continue;
    out.total++;
    // Rows handled by an earlier run (including duplicates already marked "skipped") stay handled.
    if (!cfg.reprocess && statusCol && isProcessedStatus(row[statusCol - 1] ?? '')) {
      out.processedBefore.push(r);
      continue;
    }
    if (dupOf !== undefined) {
      out.duplicates.push({ row: r, of: dupOf });
      continue;
    }
    if (cfg.maxRows === undefined || out.queue.length < cfg.maxRows) out.queue.push(r);
  }
  return out;
}

/** Converts a remembered value to cell text. */
export function cellText(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  let s: string;
  if (typeof v === 'string') s = v.trim();
  else if (typeof v === 'number' || typeof v === 'boolean') s = String(v);
  else if (Array.isArray(v) && v.every((x) => ['string', 'number', 'boolean'].includes(typeof x))) s = v.join('; ');
  else s = JSON.stringify(v);
  if (!s) return undefined;
  return s.length > MAX_CELL_CHARS ? `${s.slice(0, MAX_CELL_CHARS - 1)}…` : s;
}

export interface OutputPlan {
  writes: { col: number; value: string; header: string }[];
  /** Output values that were missing. */
  missing: string[];
  /** Columns left untouched because they already had a different value. */
  kept: string[];
  /** Columns already holding exactly the value (e.g. a write repeated after an interruption). */
  unchanged: string[];
}

/** Which output cells to write for a row, never replacing a non-empty cell unless `overwrite`. */
export function planOutputs(cols: JobColumn[], values: Record<string, unknown>, current: string[], overwrite: boolean): OutputPlan {
  const plan: OutputPlan = { writes: [], missing: [], kept: [], unchanged: [] };
  for (const c of outputColumns(cols)) {
    const v = cellText(values[c.variable]);
    if (v === undefined) {
      plan.missing.push(c.header);
      continue;
    }
    const existing = current[c.index - 1] ?? '';
    if (existing === v) plan.unchanged.push(c.header);
    else if (existing.trim() && !overwrite) plan.kept.push(c.header);
    else plan.writes.push({ col: c.index, value: v, header: c.header });
  }
  return plan;
}

/** Status text for a finished row. */
export function rowStatusText(p: OutputPlan, manual: boolean): { text: string; outcome: 'done' | 'review' } {
  const prefix = manual ? 'done (manual)' : 'done';
  if (p.missing.length) return { text: `needs review: no value for ${p.missing.join(', ')}`, outcome: 'review' };
  if (p.kept.length) return { text: `${prefix}; kept existing ${p.kept.join(', ')}`, outcome: 'done' };
  return { text: prefix, outcome: 'done' };
}

/** Renders {{variable}} placeholders, for display only. */
export function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (m, k: string) => values[k] ?? m);
}

export function templateVariables(template: string): string[] {
  return [...new Set([...template.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)].map((m) => m[1]!))];
}
