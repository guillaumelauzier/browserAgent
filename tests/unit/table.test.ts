import { describe, expect, it } from 'vitest';
import { detectDelimiter, parseCsv, toCsv } from '../../src/integrations/table/csv';
import { cellRange, columnIndex, columnLetter, parseSpreadsheetUrl, quoteSheet } from '../../src/integrations/table/a1';
import { detectHeaderRow, toVariableName, variableNames } from '../../src/integrations/table/header';
import { LocalTable, MemoryLocalTables, importCsv } from '../../src/integrations/table/LocalTableStore';

describe('csv', () => {
  it('parses quotes, escaped quotes, embedded newlines, CRLF and a BOM', () => {
    const text = '\uFEFFname,notes\r\n"Acme, Inc.","said ""hi""\nthen left"\r\nBeta,\n';
    expect(parseCsv(text)).toEqual([
      ['name', 'notes'],
      ['Acme, Inc.', 'said "hi"\nthen left'],
      ['Beta', ''],
    ]);
  });
  it('detects ; and tab delimiters', () => {
    expect(detectDelimiter('a;b;c\n1;2;3')).toBe(';');
    expect(parseCsv('a\tb\n1\t2')).toEqual([['a', 'b'], ['1', '2']]);
  });
  it('round-trips and guards formulas on export', () => {
    const rows = [['a', 'b,c'], ['"q"', 'line\nbreak'], ['=HYPERLINK("x")', '+1']];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
    const guarded = parseCsv(toCsv(rows, { guardFormulas: true }));
    expect(guarded[2]).toEqual(["'=HYPERLINK(\"x\")", "'+1"]);
  });
});

describe('a1', () => {
  it('converts columns', () => {
    expect([1, 26, 27, 52, 703].map(columnLetter)).toEqual(['A', 'Z', 'AA', 'AZ', 'AAA']);
    expect(['A', 'z', 'AA', 'AAA'].map(columnIndex)).toEqual([1, 26, 27, 703]);
    expect(() => columnLetter(0)).toThrow();
  });
  it('quotes sheet names', () => {
    expect(quoteSheet("Bob's leads")).toBe("'Bob''s leads'");
    expect(cellRange('Sheet 1', 3, 2)).toBe("'Sheet 1'!B3");
  });
  it('parses spreadsheet links', () => {
    const id = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    expect(parseSpreadsheetUrl(`https://docs.google.com/spreadsheets/d/${id}/edit#gid=42`)).toEqual({ spreadsheetId: id, gid: 42 });
    expect(parseSpreadsheetUrl(id)).toEqual({ spreadsheetId: id });
    expect(parseSpreadsheetUrl('https://example.com/sheet')).toBeNull();
  });
});

describe('header detection', () => {
  it('skips title rows and numeric rows', () => {
    expect(detectHeaderRow([['Leads export'], [''], ['Company', 'Website', 'Email'], ['Acme', 'acme.com', '']])).toBe(3);
    expect(detectHeaderRow([['1', '2'], ['3', '4']])).toBe(1);
  });
  it('makes unique variable names', () => {
    expect(toVariableName('Company Website', 'x')).toBe('company_website');
    expect(toVariableName('2024 revenue', 'x')).toBe('col_2024_revenue');
    expect(toVariableName('Établissement', 'x')).toBe('etablissement');
    expect(variableNames(['Email', 'email', '', 'E-mail'])).toEqual(['email', 'email_2', 'column_3', 'e_mail']);
  });
});

describe('local tables', () => {
  it('imports CSV, pads rows and writes cells', async () => {
    const repo = new MemoryLocalTables();
    const rec = await importCsv(repo, 'leads.csv', 'a,b\n1\n\n');
    expect(rec.name).toBe('leads');
    expect(rec.rows).toEqual([['a', 'b'], ['1', '']]);
    const t = new LocalTable(repo, rec);
    await t.write([{ row: 2, col: 3, value: 'x' }, { row: 4, col: 1, value: 'y' }]);
    expect(await t.readAll(10)).toEqual([['a', 'b', ''], ['1', '', 'x'], ['', '', ''], ['y', '', '']]);
    expect(await t.readRow(2, 4)).toEqual(['1', '', 'x', '']);
    await expect(importCsv(repo, 'e.csv', '\n\n')).rejects.toMatchObject({ code: 'INVALID_ACTION' });
  });
});
