/**
 * SheetsClient grid reads for the CRM sync engine (#76 hardening): the
 * current background style field wins over the deprecated one, and formula
 * cells are flagged so a formula showing blank is never treated as empty.
 * Fake fetch only; synthetic data.
 */
import { describe, expect, it } from 'vitest';
import { SheetsClient, type FetchFn } from '../../src/integrations/google-sheets/SheetsClient';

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
