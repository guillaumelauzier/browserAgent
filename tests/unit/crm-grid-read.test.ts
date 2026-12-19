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
