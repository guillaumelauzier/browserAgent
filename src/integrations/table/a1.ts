/** A1-notation helpers. Columns and rows are 1-based, as in spreadsheets. */

export function columnLetter(index: number): string {
  if (!Number.isInteger(index) || index < 1) throw new RangeError(`Invalid column index ${index}`);
  let n = index;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function columnIndex(letters: string): number {
  const up = letters.trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(up)) throw new RangeError(`Invalid column "${letters}"`);
  let n = 0;
  for (const ch of up) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/** Quotes a sheet title for use in a range: 'My sheet'!A1. */
export function quoteSheet(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

export function cellRange(sheet: string, row: number, col: number): string {
  return `${quoteSheet(sheet)}!${columnLetter(col)}${row}`;
}

export function rowRange(sheet: string, row: number, lastCol: number): string {
  return `${quoteSheet(sheet)}!A${row}:${columnLetter(lastCol)}${row}`;
}

/** Rows as ranges, in the order asked: following rows of the same width become one range. */
export function rowSpans(rows: readonly { row: number; lastCol: number }[]): { from: number; to: number; lastCol: number }[] {
  const out: { from: number; to: number; lastCol: number }[] = [];
  for (const { row, lastCol } of rows) {
    const last = out.at(-1);
    if (last && last.lastCol === lastCol && last.to === row - 1) last.to = row;
    else out.push({ from: row, to: row, lastCol });
  }
  return out;
}

/** Extracts the spreadsheet id (and optional gid) from a Google Sheets URL, or accepts a bare id. */
export function parseSpreadsheetUrl(input: string): { spreadsheetId: string; gid?: number } | null {
  const s = input.trim();
  const m = s.match(/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/);
  const id = m?.[1] ?? (/^[A-Za-z0-9_-]{25,}$/.test(s) ? s : undefined);
  if (!id) return null;
  const gid = s.match(/[#&?]gid=(\d+)/)?.[1];
  return gid ? { spreadsheetId: id, gid: Number(gid) } : { spreadsheetId: id };
}
