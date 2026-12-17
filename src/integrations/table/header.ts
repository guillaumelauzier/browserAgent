/** Header-row detection and column → variable naming. */

const isNumeric = (v: string) => /^[-+]?[\d.,\s%$€£]+$/.test(v.trim());

/**
 * Picks the most likely header row (1-based) among the first rows: the first
 * row with at least two non-empty cells that are all non-numeric and unique,
 * followed by at least one data row. Falls back to row 1.
 */
export function detectHeaderRow(rows: string[][], scan = 10): number {
  for (let i = 0; i < Math.min(scan, rows.length); i++) {
    const cells = (rows[i] ?? []).map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2) continue;
    if (cells.some(isNumeric)) continue;
    if (new Set(cells.map((c) => c.toLowerCase())).size !== cells.length) continue;
    const hasData = rows.slice(i + 1).some((r) => r.some((c) => c.trim()));
    if (hasData) return i + 1;
  }
  return 1;
}

/** Turns a header into a variable name: "Company Website" → company_website. */
export function toVariableName(header: string, fallback: string): string {
  const base = header
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  const name = base || fallback;
  return /^[a-z_]/.test(name) ? name : `col_${name}`;
}

/** Unique variable names for all headers (duplicates get _2, _3...). */
export function variableNames(headers: string[]): string[] {
  const seen = new Map<string, number>();
  return headers.map((h, i) => {
    const base = toVariableName(h, `column_${i + 1}`);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}_${n}`;
  });
}
