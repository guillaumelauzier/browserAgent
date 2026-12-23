/** Reading a connections export (#358): chunk boundaries, damaged rows, header detection. Synthetic data only. */
import { describe, expect, it } from 'vitest';
import { CsvStream, MAX_RECORD_CHARS, type CsvRecord, type Delimiter } from '../../src/crm/connections/csvStream';
import { inspectExport, inspectHead, readExport, suggestImportMapping, type ImportRow } from '../../src/crm/connections/exportFile';
import { HEADER, NOTES, exportFile, person } from '../integration/connectionsFixtures';

function parse(text: string, size = text.length || 1, opts: { columns?: number; delimiter?: Delimiter } = {}) {
  const out: CsvRecord[] = [];
  const csv = new CsvStream(opts.delimiter ?? ',', (r) => out.push(r));
  csv.columns = opts.columns;
  for (let i = 0; i < text.length; i += size) csv.push(text.slice(i, i + size));
  csv.end();
  return { out, blank: csv.blankLines };
}
const cells = (text: string, columns?: number) => parse(text, undefined, { columns }).out.map((r) => r.problem ?? r.cells);

async function readAll(file: ReturnType<typeof exportFile>) {
  const rows: ImportRow[] = [];
  const batches: number[] = [];
  const ins = await inspectExport(file);
  const stats = await readExport(file, ins, ins.mapping, async (b) => {
    batches.push(b.length);
    rows.push(...b);
  });
  return { ins, rows, stats, batches };
}

describe('CsvStream', () => {
  const TRICKY = [
    'a,b,c\r\n"x ""y"" z","line one\r\nline two",é😀\r\n\r\n,,\r\n1,2',
    'a,b\n"never closed,x\n"ok",y\nplain,"q, r"\n',
    'a,b\n1,"open to the end\n2,z\n3,w',
    'a,b\n"x"y,1\n2,3\rold,mac\r"",""\n',
    `a,b\n${'l'.repeat(MAX_RECORD_CHARS + 50)},1\nafter,2\n`,
    `a,b\n"${'q'.repeat(MAX_RECORD_CHARS - 3)}\r\nx,${'r'.repeat(40)}\nafter,2\n`,
    `a,b\n"${'q'.repeat(MAX_RECORD_CHARS + 90)}\nafter,2\n`,
    `a,b\n"${'q'.repeat(MAX_RECORD_CHARS)}\nafter,2\n`,
  ];
  it.each(TRICKY.map((t, i) => [i, t] as const))('gives the same records wherever the text is cut (%i)', (_i, text) => {
    const whole = parse(text, undefined, { columns: 2 });
    for (const size of [1, 2, 3, 7, 61, 4_096]) expect(parse(text, size, { columns: 2 })).toEqual(whole);
  });

  it('reads escaped quotes, line breaks inside quotes and every line ending', () => {
    expect(cells(TRICKY[0]!)).toEqual([['a', 'b', 'c'], ['x "y" z', 'line one\r\nline two', 'é😀'], ['', '', ''], ['1', '2']]);
    expect(parse(TRICKY[0]!).blank).toBe(1);
    expect(parse(TRICKY[0]!).out.map((r) => r.line)).toEqual([1, 2, 5, 6]);
  });

  it('an unclosed quote loses only its own line, whatever follows it', () => {
    expect(cells(TRICKY[1]!)).toEqual([['a', 'b'], 'unterminated_quote', ['ok', 'y'], ['plain', 'q, r']]);
    expect(cells(TRICKY[2]!)).toEqual([['a', 'b'], 'unterminated_quote', ['2', 'z'], ['3', 'w']]);
    // No later quote at all, in a file longer than the limit.
    const many = Array.from({ length: 3_000 }, (_, i) => `${i},value`).join('\n');
    const r = cells(`a,b\n"broken,x\n${many}`);
    expect(r).toHaveLength(3_002);
    expect(r.filter((x) => typeof x === 'string')).toEqual(['unterminated_quote']);
  });

  it('a stray quote that pairs up with a later cell is noticed by the cell count', () => {
    expect(cells('a,b,c\n1,"x,2\n3,",y",4\n5,6,7', 3)).toContainEqual(['5', '6', '7']);
    expect(cells('a,b,c\n1,"x,2\n3,",y",4\n5,6,7', 3)[1]).toBe('unterminated_quote');
  });

  it('reports text after a closing quote, extra cells and over-long lines, and reads on', () => {
    expect(cells('"x"y,1\n2,3')).toEqual(['text_after_quote', ['2', '3']]);
    expect(cells('1,2,3\n4,5,\n6,7', 2)).toEqual(['too_many_cells', ['4', '5', ''], ['6', '7']]);
    expect(cells(TRICKY[4]!)).toEqual([['a', 'b'], 'too_long', ['after', '2']]);
  });

  it('keeps only the unfinished record in memory', () => {
    const csv = new CsvStream(',', () => undefined);
    const line = `${'x'.repeat(98)},\n`;
    for (let i = 0; i < 2_000; i++) {
      csv.push(line.repeat(10));
      expect((csv as unknown as { buf: string }).buf.length).toBeLessThanOrEqual(MAX_RECORD_CHARS);
    }
  });
});

describe('export inspection', () => {
  it('finds the header under the notes, with a BOM', async () => {
    const r = await readAll(exportFile(`\uFEFF${NOTES}${HEADER}\n${person(1)}\n`));
    expect(r.ins.headers[0]).toBe('First Name');
    expect(r.ins.mapping).toEqual({ firstName: 0, lastName: 1, profileUrl: 2, email: 3, company: 4, role: 5 });
    expect(r.rows).toEqual([{ line: 5, values: { firstName: 'Person1', lastName: 'Synthetic', profileUrl: 'https://www.linkedin.com/in/synthetic-person-1', company: 'Example Company 1', role: 'Engineer' } }]);
  });

  it.each([
    [';', ['Prénom', 'Nom', 'URL', 'Adresse e-mail', 'Entreprise', 'Poste', 'Connecté le']],
    ['\t', ['Vorname', 'Nachname', 'URL', 'E-Mail-Adresse', 'Unternehmen', 'Position', 'Verbunden am']],
  ] as const)('recognises localized headers and the delimiter %j', (d, headers) => {
    const ins = inspectHead(`${headers.join(d)}\nZoé${d}Exemple${d}https://www.linkedin.com/in/zoe-exemple${d}${d}Société, SA${d}Ingénieure${d}1 déc. 2026\n`, true);
    expect(ins.delimiter).toBe(d);
    expect(ins.mapping).toEqual({ firstName: 0, lastName: 1, profileUrl: 2, email: 3, company: 4, role: 5 });
  });

  it('leaves unknown and repeated header names for the owner', () => {
    expect(suggestImportMapping(['Imię', 'URL', 'Email', 'email', 'Firma ukryta'])).toEqual({ profileUrl: 1 });
    const ins = inspectHead('Imię,Nazwisko,Łącze\nAda,Example,https://www.linkedin.com/in/ada-example\n', true);
    expect(ins.headers).toEqual(['Imię', 'Nazwisko', 'Łącze']);
    expect(ins.mapping).toEqual({});
  });

  it.each([
    ['an archive', new Uint8Array([0x50, 0x4b, 3, 4, 20, 0]), /archive or a workbook/],
    ['UTF-16 text', new Uint8Array([0xff, 0xfe, 0x46, 0, 0x69, 0]), /not UTF-8/],
    ['Latin-1 text', new Uint8Array([...new TextEncoder().encode('Name,URL\nZo'), 0xe9, 0x2c, 0x78, 0x0a]), /not UTF-8/],
    ['an empty file', '', /empty/],
    ['another CSV', 'Date,Amount\n2026-12-01,12\n', /No profile link or CRM ID column/],
    ['JSON', '{"connections":[{"a":1}]}', /No profile link or CRM ID column/],
  ])('refuses %s and points to the manual path', async (_n, content, message) => {
    const e = await inspectExport(exportFile(content)).catch((x: Error) => x);
    expect((e as Error).message).toMatch(message);
    expect((e as Error).message).toMatch(/by hand/);
  });

  it('a file that turns out not to be UTF-8 after the first part is refused', async () => {
    const good = new TextEncoder().encode(`${HEADER}\n${Array.from({ length: 1_000 }, (_, i) => person(i)).join('\n')}\n`);
    const file = exportFile(new Uint8Array([...good, 0xe9, 0x0a]));
    await expect(readAll(file)).rejects.toThrow(/not UTF-8/);
  });

  it('streams bounded batches and gives the same rows for any chunk size, multi-byte characters included', async () => {
    const text = `${NOTES}${HEADER}\r\n${Array.from({ length: 1_203 }, (_, i) => person(i).replace('Synthetic', 'Söbre😀')).join('\r\n')}\r\n`;
    const whole = await readAll(exportFile(text));
    expect(whole.rows).toHaveLength(1_203);
    expect(whole.stats.rows).toBe(1_203);
    expect(Math.max(...whole.batches)).toBeLessThanOrEqual(500);
    for (const chunk of [1, 13, 1_000]) {
      const r = await readAll(exportFile(text, { chunk }));
      expect(r.rows).toEqual(whole.rows);
      expect(r.stats.chunks).toBe(Math.ceil(new TextEncoder().encode(text).length / chunk));
    }
  });

  it('stops when the owner stops it', async () => {
    const file = exportFile(`${HEADER}\n${person(1)}\n${person(2)}\n`);
    const ins = await inspectExport(file);
    const stop = new AbortController();
    stop.abort();
    await expect(readExport(file, ins, ins.mapping, async () => undefined, stop.signal)).rejects.toThrow();
  });
});
