/**
 * RFC 4180 CSV parsing and serialisation (no dependency). Handles quoted
 * fields, escaped quotes, embedded newlines, CRLF/LF/CR line endings, a UTF-8
 * BOM, and `;` or tab delimiters when detected.
 */

export function detectDelimiter(text: string): ',' | ';' | '\t' {
  const firstLine = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/, 1)[0] ?? '';
  const count = (c: string) => firstLine.split(c).length - 1;
  const counts = { ',': count(','), ';': count(';'), '\t': count('\t') };
  const best = (Object.entries(counts) as [',' | ';' | '\t', number][]).sort((a, b) => b[1] - a[1])[0]!;
  return best[1] > 0 ? best[0] : ',';
}

export function parseCsv(text: string, delimiter: string = detectDelimiter(text)): string[][] {
  const s = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const endField = () => {
    row.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };
  while (i < s.length) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"' && field === '') {
      quoted = true;
      i++;
    } else if (c === delimiter) {
      endField();
      i++;
    } else if (c === '\r' || c === '\n') {
      endRow();
      i += c === '\r' && s[i + 1] === '\n' ? 2 : 1;
    } else {
      field += c;
      i++;
    }
  }
  if (field !== '' || row.length > 0 || quoted) endRow();
  return rows;
}

const needsQuotes = (v: string, d: string) => v.includes(d) || v.includes('"') || v.includes('\n') || v.includes('\r') || /^\s|\s$/.test(v);

/**
 * Serialises rows. Cells that a spreadsheet would treat as a formula
 * (=, +, -, @ at the start) are prefixed with an apostrophe when
 * `guardFormulas` is set, so exported page-derived text cannot execute as a
 * formula when the file is opened (CSV injection).
 */
export function toCsv(rows: string[][], opts: { delimiter?: string; guardFormulas?: boolean } = {}): string {
  const d = opts.delimiter ?? ',';
  return rows
    .map((r) =>
      r
        .map((raw) => {
          let v = raw ?? '';
          if (opts.guardFormulas && /^[=+\-@\t\r]/.test(v)) v = `'${v}`;
          return needsQuotes(v, d) ? `"${v.replace(/"/g, '""')}"` : v;
        })
        .join(d),
    )
    .join('\r\n');
}
