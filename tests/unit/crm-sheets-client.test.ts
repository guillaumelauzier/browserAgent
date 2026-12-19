/** SheetsClient additions for the CRM (#71 hyperlinks, #76 formatting). Fake fetch only. */
import { describe, expect, it } from 'vitest';
import { SheetsClient, type FetchFn } from '../../src/integrations/google-sheets/SheetsClient';
import { sheetsClientTransport, classifyFailure } from '../../src/crm/transport';
import { AgentError } from '../../src/shared/types/results';

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const tokens = { getToken: async () => 'tok', invalidate: async () => undefined };

function fake(responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('unexpected request');
    return r;
  };
  return { calls, client: new SheetsClient(tokens, fetchFn, { sheets: 'https://sheets.test/v4', drive: 'https://drive.test' }, { sleep: async () => undefined, retries: 0 }) };
}

describe('SheetsClient CRM reads and formatting', () => {
  it('reads grid data with hyperlinks (cell, rich text) and backgrounds', async () => {
    const { calls, client } = fake([
      json({
        sheets: [
          {
            data: [
              {
                rowData: [
                  { values: [{ formattedValue: 'Ada Example', hyperlink: 'https://www.linkedin.com/in/ada-example' }, { formattedValue: 'x', userEnteredFormat: { backgroundColor: { red: 1, green: 0.8 } } }] },
                  { values: [{ formattedValue: 'Bo', textFormatRuns: [{ format: {} }, { format: { link: { uri: 'https://linkedin.com/in/bo' } } }] }] },
                  {},
                ],
              },
            ],
          },
        ],
      }),
    ]);
    const t = sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: "Bo's sheet" });
    const rows = await t.readRows(2, 5, 2);
    expect(rows).toEqual([
      [{ value: 'Ada Example', link: 'https://www.linkedin.com/in/ada-example' }, { value: 'x', background: { red: 1, green: 0.8, blue: 0 } }],
      [{ value: 'Bo', link: 'https://linkedin.com/in/bo' }, { value: '' }],
      [{ value: '' }, { value: '' }],
      [{ value: '' }, { value: '' }],
    ]);
    const u = new URL(calls[0]!.url);
    expect(u.pathname).toBe('/v4/spreadsheets/sid');
    expect(u.searchParams.get('ranges')).toBe("'Bo''s sheet'!A2:B5");
    expect(u.searchParams.get('includeGridData')).toBe('true');
    expect(u.searchParams.get('fields')).toContain('hyperlink');
    expect(calls[0]!.init.method).toBe('GET');
  });

  it('writes RAW values and sends background-only batchUpdate requests', async () => {
    const { calls, client } = fake([json({ totalUpdatedCells: 1 }), json({ replies: [] })]);
    const t = sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
    await t.writeValues([{ row: 4, col: 2, value: '=1+1' }]);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ valueInputOption: 'RAW', data: [{ range: "'Contacts'!B4", values: [['=1+1']] }] });
    await t.format([{ repeatCell: { range: { sheetId: 3 }, cell: {}, fields: 'userEnteredFormat.backgroundColor' } }]);
    expect(calls[1]!.url).toBe('https://sheets.test/v4/spreadsheets/sid:batchUpdate');
    expect(JSON.parse(String(calls[1]!.init.body)).requests).toHaveLength(1);
    await t.format([]);
    expect(calls).toHaveLength(2);
  });

  it('classifies failures: refusals are definite, timeouts and 5xx are uncertain', async () => {
    const { client } = fake([json({ error: { message: 'The caller does not have permission' } }, 403)]);
    const err = await client.batchUpdate('sid', [{ range: 'A1', values: [['x']] }]).catch((e: unknown) => e);
    expect(classifyFailure(err)).toEqual({ kind: 'permission_denied', definite: true });
    expect(classifyFailure(new AgentError('TIMEOUT', 't', true))).toEqual({ kind: 'uncertain', definite: false });
    expect(classifyFailure(new AgentError('DATA_SOURCE_ERROR', 'x', true, { status: 503 }))).toEqual({ kind: 'uncertain', definite: false });
    expect(classifyFailure(new AgentError('DATA_SOURCE_ERROR', 'x', true, { status: 429 }))).toEqual({ kind: 'rate_limited', definite: true });
    expect(classifyFailure(new AgentError('AUTH_REQUIRED', 'x', true))).toEqual({ kind: 'auth_required', definite: true });
  });
});
