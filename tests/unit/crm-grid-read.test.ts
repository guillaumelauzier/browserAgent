/**
 * SheetsClient grid reads for the CRM sync engine (#76 hardening): the
 * current background style field wins over the deprecated one, and formula
 * cells are flagged so a formula showing blank is never treated as empty.
 * Fake fetch only; synthetic data.
 */
import { describe, expect, it } from 'vitest';
import { hyperlinkFormulaUrl, SheetsClient, type FetchFn } from '../../src/integrations/google-sheets/SheetsClient';

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });

describe('SheetsClient.getGridData (#76)', () => {
  it('reads backgroundColorStyle first (deprecated backgroundColor as fallback) and flags formula cells', async () => {
    const urls: string[] = [];
    const fetchFn: FetchFn = async (url) => {
      urls.push(url);
      return json({
        sheets: [
          {
            data: [
              {
                rowData: [
                  {
                    values: [
                      { formattedValue: 'a', userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 1 }, backgroundColorStyle: { rgbColor: { red: 1, green: 1 } } } },
                      { formattedValue: 'b', userEnteredFormat: { backgroundColor: { red: 1 } } },
                      { userEnteredValue: { formulaValue: '=IF(FALSE,"x","")' } },
                      { formattedValue: 'Example', hyperlink: 'https://www.linkedin.com/in/example', userEnteredValue: { formulaValue: '=HYPERLINK("https://www.linkedin.com/in/example","Example")' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
    };
    const client = new SheetsClient({ getToken: async () => 'tok', invalidate: async () => undefined }, fetchFn, { sheets: 'https://sheets.test/v4', drive: 'https://drive.test' }, { sleep: async () => undefined, retries: 0 });
    const rows = await client.getGridData('SYNTHETIC-spreadsheet-EXAMPLE-id-0000', 'Contacts!A2:D2');
    expect(rows).toEqual([
      [
        { value: 'a', background: { red: 1, green: 1, blue: 0 } },
        { value: 'b', background: { red: 1, green: 0, blue: 0 } },
        { value: '', formula: true },
        { value: 'Example', link: 'https://www.linkedin.com/in/example', formula: true },
      ],
    ]);
    const fields = new URL(urls[0]!).searchParams.get('fields')!;
    expect(fields).toContain('userEnteredFormat.backgroundColorStyle.rgbColor');
    expect(fields).toContain('userEnteredFormat.backgroundColor,');
    expect(fields).toContain('userEnteredValue.formulaValue');
  });
});

describe('=HYPERLINK formula fallback (#76)', () => {
  it('extracts the literal URL of a HYPERLINK formula', () => {
    expect(hyperlinkFormulaUrl('=HYPERLINK("https://www.linkedin.com/in/synthetic-ada","Ada")')).toBe('https://www.linkedin.com/in/synthetic-ada');
    expect(hyperlinkFormulaUrl(' = hyperlink ( "https://example.com/a?b=1" ) ')).toBe('https://example.com/a?b=1');
    expect(hyperlinkFormulaUrl('=HYPERLINK("https://example.com/x";"Label, with ""quotes""")')).toBe('https://example.com/x');
  });

  it('returns nothing for computed, non-http or other formulas', () => {
    expect(hyperlinkFormulaUrl(undefined)).toBeUndefined();
    expect(hyperlinkFormulaUrl('')).toBeUndefined();
    expect(hyperlinkFormulaUrl('=HYPERLINK(A2,"Ada")')).toBeUndefined();
    expect(hyperlinkFormulaUrl('=HYPERLINK("https://example.com/"&A2,"Ada")')).toBeUndefined();
    expect(hyperlinkFormulaUrl('=HYPERLINK("javascript:alert(1)","x")')).toBeUndefined();
    expect(hyperlinkFormulaUrl('=HYPERLINK("mailto:synthetic@example.test","x")')).toBeUndefined();
    expect(hyperlinkFormulaUrl('=IF(TRUE,"https://example.com","")')).toBeUndefined();
  });

  it('getGridData uses the formula URL only when no other link is present; the formula text is never the value', async () => {
    const fetchFn: FetchFn = async () =>
      json({
        sheets: [
          {
            data: [
              {
                rowData: [
                  {
                    values: [
                      { formattedValue: 'Ada', userEnteredValue: { formulaValue: '=HYPERLINK("https://www.linkedin.com/in/synthetic-ada","Ada")' } },
                      { formattedValue: 'Bo', hyperlink: 'https://www.linkedin.com/in/synthetic-bo', userEnteredValue: { formulaValue: '=HYPERLINK("https://example.com/other","Bo")' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
    const client = new SheetsClient({ getToken: async () => 'tok', invalidate: async () => undefined }, fetchFn, { sheets: 'https://sheets.test/v4', drive: 'https://drive.test' }, { sleep: async () => undefined, retries: 0 });
    const rows = await client.getGridData('SYNTHETIC-spreadsheet-EXAMPLE-id-0000', 'Contacts!A2:B2');
    expect(rows).toEqual([
      [
        { value: 'Ada', link: 'https://www.linkedin.com/in/synthetic-ada', formula: true },
        { value: 'Bo', link: 'https://www.linkedin.com/in/synthetic-bo', formula: true },
      ],
    ]);
  });
});

describe('SheetsClient.getGridRanges (#76/#5 row-level reads)', () => {
  const cells = [
    { formattedValue: 'a', userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 1 }, backgroundColorStyle: { rgbColor: { red: 1, green: 1 } } } },
    { userEnteredValue: { formulaValue: '=IF(FALSE,"x","")' } },
    { formattedValue: 'Ada', userEnteredValue: { formulaValue: '=HYPERLINK("https://www.linkedin.com/in/synthetic-ada","Ada")' } },
    { formattedValue: 'Bo', textFormatRuns: [{ format: { link: { uri: 'https://example.test/one' } } }, { format: { link: { uri: 'https://www.linkedin.com/in/synthetic-bo' } } }] },
    { formattedValue: 'Cy', chipRuns: [{ chip: { richLinkProperties: { uri: 'https://www.linkedin.com/in/synthetic-cy' } } }] },
  ];
  const client = (fetchFn: FetchFn) => new SheetsClient({ getToken: async () => 'tok', invalidate: async () => undefined }, fetchFn, { sheets: 'https://sheets.test/v4', drive: 'https://drive.test' }, { sleep: async () => undefined, retries: 0 });

  it('sends every range in one GET with the worksheet properties in the field mask, and parses cells exactly like getGridData', async () => {
    const urls: string[] = [];
    const c = client(async (url) => {
      urls.push(url);
      const multi = new URL(url).searchParams.getAll('ranges').length > 1;
      return json({ sheets: [{ ...(multi && { properties: { sheetId: 7, title: 'Contacts', gridProperties: { rowCount: 50, columnCount: 26 } } }), data: multi ? [{ startRow: 0, rowData: [{ values: cells }] }, { startRow: 9 }] : [{ rowData: [{ values: cells }] }] }] });
    });
    const single = await c.getGridData('SYNTHETIC-spreadsheet-EXAMPLE-id-0000', "'Contacts'!A1:E1");
    const multi = await c.getGridRanges('SYNTHETIC-spreadsheet-EXAMPLE-id-0000', ["'Contacts'!A1:E1", "'Contacts'!A10:E12"]);
    expect(multi).toEqual({ sheetId: 7, title: 'Contacts', rowCount: 50, columnCount: 26, ranges: [{ startRow: 0, rows: single }, { startRow: 9, rows: [] }] });
    const u = new URL(urls[1]!);
    expect(u.searchParams.getAll('ranges')).toEqual(["'Contacts'!A1:E1", "'Contacts'!A10:E12"]);
    expect(u.searchParams.get('includeGridData')).toBe('true');
    const fields = u.searchParams.get('fields')!;
    expect(fields).toContain('properties(sheetId,title,gridProperties(rowCount,columnCount))');
    expect(fields).toContain(new URL(urls[0]!).searchParams.get('fields')!.replace(/^sheets\.data\(startRow,rowData\.values\(|\)\)$/g, ''));
  });

  it('a reply naming no worksheet or several leaves sheetId unset (the CRM transport then refuses it)', async () => {
    for (const sheets of [[], [{ data: [] }, { data: [] }]]) {
      const r = await client(async () => json({ sheets })).getGridRanges('SYNTHETIC-spreadsheet-EXAMPLE-id-0000', ["'Contacts'!A1:B1"]);
      expect(r.sheetId).toBeUndefined();
      expect(r.ranges).toEqual([{ rows: [] }]);
    }
  });
});
