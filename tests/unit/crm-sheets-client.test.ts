/** SheetsClient additions for the CRM (#71 hyperlinks, #76 formatting). Fake fetch only. */
import { describe, expect, it } from 'vitest';
import { SheetsClient, type FetchFn } from '../../src/integrations/google-sheets/SheetsClient';
import { sheetsClientTransport, sheetsClientWorkbook, classifyFailure } from '../../src/crm/transport';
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
      json({ spreadsheetId: 'sid', sheets: [{ properties: { sheetId: 3, title: "Bo's sheet", index: 0, gridProperties: { rowCount: 1000, columnCount: 26 } } }] }),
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
    const u = new URL(calls[1]!.url);
    expect(u.pathname).toBe('/v4/spreadsheets/sid');
    expect(u.searchParams.get('ranges')).toBe("'Bo''s sheet'!A2:B5");
    expect(u.searchParams.get('includeGridData')).toBe('true');
    expect(u.searchParams.get('fields')).toContain('hyperlink');
    expect(calls[1]!.init.method).toBe('GET');
  });

  it('writes RAW values and sends background-only batchUpdate requests', async () => {
    const { calls, client } = fake([
      json({ spreadsheetId: 'sid', sheets: [{ properties: { sheetId: 3, title: 'Contacts', index: 0, gridProperties: { rowCount: 1000, columnCount: 26 } } }] }),
      json({ totalUpdatedCells: 1 }),
      json({ replies: [] }),
    ]);
    const t = sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
    await t.writeValues([{ row: 4, col: 2, value: '=1+1' }]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ valueInputOption: 'RAW', data: [{ range: "'Contacts'!B4", values: [['=1+1']] }] });
    await t.format([{ repeatCell: { range: { sheetId: 3 }, cell: {}, fields: 'userEnteredFormat.backgroundColor' } }]);
    expect(calls[2]!.url).toBe('https://sheets.test/v4/spreadsheets/sid:batchUpdate');
    expect(JSON.parse(String(calls[2]!.init.body)).requests).toHaveLength(1);
    await t.format([]);
    expect(calls).toHaveLength(3);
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

  it('ensureRows adds empty rows only when the grid is too short (#76 append)', async () => {
    const meta = (rowCount: number) => json({ spreadsheetId: 'sid', properties: { title: 'CRM' }, sheets: [{ properties: { sheetId: 3, title: 'Contacts', index: 0, gridProperties: { rowCount, columnCount: 26 } } }] });
    const { calls, client } = fake([meta(1000), meta(10), json({ replies: [] })]);
    const t = sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
    await t.ensureRows!(12);
    expect(calls).toHaveLength(1);
    await t.ensureRows!(12);
    expect(calls[2]!.url).toBe('https://sheets.test/v4/spreadsheets/sid:batchUpdate');
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ requests: [{ appendDimension: { sheetId: 3, dimension: 'ROWS', length: 2 } }] });
  });

  it('addSheet is one atomic batchUpdate with the chosen sheet ID and a literal-string header row (#76)', async () => {
    const { calls, client } = fake([json({ spreadsheetId: 'sid', sheets: [{ properties: { sheetId: 3, title: 'Contacts' } }] }), json({ replies: [] })]);
    const wb = sheetsClientWorkbook(client, 'sid');
    expect(await wb.listSheets()).toEqual([{ sheetId: 3, title: 'Contacts' }]);
    await wb.addSheet({ sheetId: 42, title: 'CRM 2027', headerRow: 1, headers: ['CRM ID', '=HYPERLINK("x")'] });
    const body = JSON.parse(String(calls[1]!.init.body)) as { requests: Record<string, unknown>[] };
    expect(calls[1]!.url).toBe('https://sheets.test/v4/spreadsheets/sid:batchUpdate');
    expect(body.requests).toEqual([
      { addSheet: { properties: { sheetId: 42, title: 'CRM 2027', gridProperties: { rowCount: 1000, columnCount: 26 } } } },
      { updateCells: { start: { sheetId: 42, rowIndex: 0, columnIndex: 0 }, rows: [{ values: [{ userEnteredValue: { stringValue: 'CRM ID' } }, { userEnteredValue: { stringValue: '=HYPERLINK("x")' } }] }], fields: 'userEnteredValue' } },
    ]);
  });
});

const meta = (sheets: { sheetId: number; title: string; rowCount?: number; columnCount?: number }[]) =>
  json({ spreadsheetId: 'sid', properties: { title: 'Synthetic CRM' }, sheets: sheets.map((s, i) => ({ properties: { sheetId: s.sheetId, title: s.title, index: i, gridProperties: { rowCount: s.rowCount ?? 1000, columnCount: s.columnCount ?? 26 } } })) });
const grid = (rowData: unknown[]) => json({ sheets: [{ data: [{ rowData }] }] });

describe('CRM transport: grid limits and renamed worksheets (#76 RISK-I/J)', () => {
  it('clamps reads to the grid size and returns cells outside the grid as empty', async () => {
    const { calls, client } = fake([meta([{ sheetId: 3, title: 'Contacts', rowCount: 4, columnCount: 3 }]), grid([{ values: [{ formattedValue: 'a' }] }])]);
    const t = sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
    const rows = await t.readRows(1, 2000, 52);
    expect(new URL(calls[1]!.url).searchParams.get('ranges')).toBe("'Contacts'!A1:C4");
    expect(rows).toHaveLength(2000);
    expect(rows[0]).toHaveLength(52);
    expect(rows[0]![0]).toEqual({ value: 'a' });
    expect(rows[1999]![51]).toEqual({ value: '' });
  });

  it('does not request rows that start below the grid', async () => {
    const { calls, client } = fake([meta([{ sheetId: 3, title: 'Contacts', rowCount: 10 }])]);
    const t = sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
    expect(await t.readRows(11, 12, 2)).toEqual([[{ value: '' }, { value: '' }], [{ value: '' }, { value: '' }]]);
    expect(calls).toHaveLength(1);
  });

  it('reads and writes a renamed worksheet by its current title (resolved by sheetId)', async () => {
    const { calls, client } = fake([meta([{ sheetId: 9, title: 'Other' }, { sheetId: 3, title: 'Renamed CRM' }]), grid([]), json({ totalUpdatedCells: 1 })]);
    const t = sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
    await t.readRows(1, 1, 2);
    expect(new URL(calls[1]!.url).searchParams.get('ranges')).toBe("'Renamed CRM'!A1:B1");
    await t.writeValues([{ row: 2, col: 1, value: 'x' }]);
    expect(JSON.parse(String(calls[2]!.init.body)).data[0].range).toBe("'Renamed CRM'!A2");
  });

  it('a write refused because the worksheet was renamed meanwhile is sent once more to the new title', async () => {
    const { calls, client } = fake([
      meta([{ sheetId: 3, title: 'Contacts' }]),
      json({ error: { code: 400, message: "Unable to parse range: 'Contacts'!A2", status: 'INVALID_ARGUMENT' } }, 400),
      meta([{ sheetId: 3, title: 'Contacts 2027' }]),
      json({ totalUpdatedCells: 1 }),
    ]);
    const t = sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
    await t.writeValues([{ row: 2, col: 1, value: 'x' }]);
    expect(calls).toHaveLength(4);
    expect(JSON.parse(String(calls[3]!.init.body)).data[0].range).toBe("'Contacts 2027'!A2");
  });

  it('a refused write is not resent when the title did not change, nor for a protected range', async () => {
    const protectedErr = json({ error: { code: 400, message: 'You are trying to edit a protected cell or object. Please contact the spreadsheet owner to remove protection if you need to edit.', status: 'INVALID_ARGUMENT' } }, 400);
    const { calls, client } = fake([meta([{ sheetId: 3, title: 'Contacts' }]), protectedErr]);
    const t = sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
    const err = await t.writeValues([{ row: 2, col: 1, value: 'x' }]).catch((e: unknown) => e);
    expect(calls).toHaveLength(2);
    expect(err).toMatchObject({ details: { status: 400, kind: 'protected_range' } });
    expect(classifyFailure(err)).toEqual({ kind: 'permission_denied', definite: true });

    const b = fake([meta([{ sheetId: 3, title: 'Contacts' }]), json({ error: { code: 400, message: 'Invalid value', status: 'INVALID_ARGUMENT' } }, 400), meta([{ sheetId: 3, title: 'Contacts' }])]);
    const t2 = sheetsClientTransport(b.client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
    await expect(t2.writeValues([{ row: 2, col: 1, value: 'x' }])).rejects.toMatchObject({ details: { status: 400, kind: 'bad_request' } });
    expect(b.calls.filter((c) => c.init.method === 'POST')).toHaveLength(1);
  });

  it('a deleted worksheet is reported as not found', async () => {
    const { client } = fake([meta([{ sheetId: 9, title: 'Other' }])]);
    const t = sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
    const err = await t.readRows(1, 1, 1).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'NOT_FOUND' });
    expect(classifyFailure(err)).toEqual({ kind: 'not_found', definite: true });
  });
});

describe('CRM grid cells: real API shapes (#76)', () => {
  it('reports formula cells and prefers backgroundColorStyle over the deprecated backgroundColor', async () => {
    const { calls, client } = fake([
      meta([{ sheetId: 3, title: 'Contacts' }]),
      grid([
        {
          values: [
            { userEnteredValue: { formulaValue: '=IF(B2="","",B2)' } },
            { formattedValue: 'x', userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 1 }, backgroundColorStyle: { rgbColor: { red: 0.8784314, green: 0.8784314, blue: 0.8784314 } } } },
          ],
        },
      ]),
    ]);
    const t = sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
    const [row] = await t.readRows(2, 2, 2);
    expect(row).toEqual([{ value: '', formula: true }, { value: 'x', background: { red: 0.8784314, green: 0.8784314, blue: 0.8784314 } }]);
    const fields = new URL(calls[1]!.url).searchParams.get('fields')!;
    for (const f of ['userEnteredValue.formulaValue', 'chipRuns.chip.richLinkProperties.uri', 'backgroundColorStyle.rgbColor', 'textFormat.link.uri']) expect(fields).toContain(f);
  });
});

describe('SheetsClient diagnostics (#76): stable kinds, fixed redacted messages', () => {
  const FREE_TEXT = 'Synthetic free text naming sheet Contacts row 0000';
  const err = (status: number, error: Record<string, unknown>, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify({ error: { code: status, message: FREE_TEXT, ...error } }), { status, headers: { 'content-type': 'application/json', ...headers } });
  const cases: [string, Response, Record<string, unknown>, string, RegExp][] = [
    ['API disabled', err(403, { status: 'PERMISSION_DENIED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED' }] }), { kind: 'api_disabled', reason: 'SERVICE_DISABLED' }, 'DATA_SOURCE_ERROR', /not enabled/],
    ['missing scope', err(403, { status: 'PERMISSION_DENIED', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] }), { kind: 'scope_insufficient' }, 'AUTH_REQUIRED', /reconnect/i],
    ['no access', err(403, { status: 'PERMISSION_DENIED' }), { kind: 'permission_denied' }, 'DATA_SOURCE_ERROR', /share it/],
    ['protected range (403)', err(403, { status: 'PERMISSION_DENIED', message: 'You are trying to edit a protected cell or object.' }), { kind: 'protected_range' }, 'DATA_SOURCE_ERROR', /protected/],
    ['quota', err(403, { errors: [{ reason: 'dailyLimitExceeded' }] }), { kind: 'quota' }, 'DATA_SOURCE_ERROR', /quota/],
    ['rate limit with Retry-After', err(429, { status: 'RESOURCE_EXHAUSTED' }, { 'retry-after': '120' }), { kind: 'rate_limit', retryAfterSec: 120 }, 'DATA_SOURCE_ERROR', /about 120 seconds/],
    ['not found', err(404, { status: 'NOT_FOUND' }), { kind: 'not_found' }, 'NOT_FOUND', /not found/],
    ['bad range', err(400, { status: 'INVALID_ARGUMENT' }), { kind: 'bad_request' }, 'DATA_SOURCE_ERROR', /rejected/],
  ];
  it.each(cases)('%s', async (_name, res, details, code, message) => {
    const { client } = fake([res]);
    const e = (await client.batchUpdate('sid', [{ range: 'A1', values: [['x']] }]).catch((x: unknown) => x)) as AgentError;
    expect(e).toBeInstanceOf(AgentError);
    expect(e.code).toBe(code);
    expect(e.details).toMatchObject(details);
    expect(e.message).toMatch(message);
    expect(e.message).not.toContain('Synthetic free text');
    expect(JSON.stringify(e.details)).not.toContain('Synthetic free text');
  });

  it('not signed in is its own kind', async () => {
    const client = new SheetsClient({ getToken: async () => Promise.reject(new AgentError('AUTH_REQUIRED', 'Connect your Google account (Data tab).', true)), invalidate: async () => undefined }, async () => json({}), undefined, { retries: 0 });
    await expect(client.getSpreadsheet('sid')).rejects.toMatchObject({ code: 'AUTH_REQUIRED', details: { kind: 'not_signed_in' } });
  });

  it('classifyFailure follows the diagnostic: a 403 quota means "wait", a 400 protected range means "no access"', () => {
    expect(classifyFailure(new AgentError('DATA_SOURCE_ERROR', 'x', true, { status: 403, kind: 'quota' }))).toEqual({ kind: 'rate_limited', definite: true });
    expect(classifyFailure(new AgentError('DATA_SOURCE_ERROR', 'x', false, { status: 400, kind: 'protected_range' }))).toEqual({ kind: 'permission_denied', definite: true });
    expect(classifyFailure(new AgentError('DATA_SOURCE_ERROR', 'x', false, { status: 403, kind: 'api_disabled' }))).toEqual({ kind: 'permission_denied', definite: true });
    expect(classifyFailure(new AgentError('DATA_SOURCE_ERROR', 'x', true, { kind: 'unavailable' }))).toEqual({ kind: 'uncertain', definite: false });
  });
});

describe('SheetsClient retries (#76): bounded, idempotent reads only', () => {
  function client(responses: (Response | Error)[], opts: { retries?: number; writeRetries?: number } = { retries: 2, writeRetries: 0 }) {
    const calls: { url: string; init: RequestInit }[] = [];
    const slept: number[] = [];
    const fetchFn: FetchFn = async (url, init) => {
      calls.push({ url, init });
      const r = responses.shift();
      if (!r) throw new Error('unexpected request');
      if (r instanceof Error) throw r;
      return r;
    };
    return { calls, slept, c: new SheetsClient(tokens, fetchFn, { sheets: 'https://sheets.test/v4', drive: 'https://drive.test' }, { ...opts, sleep: async (ms) => void slept.push(ms), now: () => Date.parse('2026-01-01T00:00:00Z') }) };
  }

  it('retries a read after 503 and 429, honouring a short Retry-After (seconds or HTTP date)', async () => {
    const { calls, slept, c } = client([
      json({}, 503),
      new Response('{}', { status: 429, headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:07 GMT' } }),
      json({ values: [['a']] }),
    ]);
    expect(await c.getValues('sid', 'A1')).toEqual([['a']]);
    expect(calls).toHaveLength(3);
    expect(slept).toEqual([500, 7000]);
  });

  it('stops after the bounded number of read retries', async () => {
    const { calls, c } = client([json({}, 503), json({}, 503), json({}, 503), json({ values: [] })]);
    await expect(c.getValues('sid', 'A1')).rejects.toMatchObject({ details: { status: 503, kind: 'unavailable' } });
    expect(calls).toHaveLength(3);
  });

  it('does not wait out a long Retry-After: reports it instead', async () => {
    const { calls, slept, c } = client([new Response('{}', { status: 429, headers: { 'retry-after': '3600' } })]);
    await expect(c.getValues('sid', 'A1')).rejects.toMatchObject({ details: { status: 429, kind: 'rate_limit', retryAfterSec: 3600 } });
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('never resends a write on 5xx, 429 or a network error (uncertain writes are reconciled by read-back)', async () => {
    for (const r of [() => json({}, 503), () => json({}, 429), () => new TypeError('network down')]) {
      const { calls, c } = client([r(), json({ totalUpdatedCells: 1 })]);
      await expect(c.batchUpdate('sid', [{ range: 'A1', values: [['x']] }])).rejects.toBeInstanceOf(AgentError);
      expect(calls).toHaveLength(1);
      const { calls: fc, c: c2 } = client([r(), json({ replies: [] })]);
      await expect(c2.batchUpdateSpreadsheet('sid', [{ appendDimension: {} }])).rejects.toBeInstanceOf(AgentError);
      expect(fc).toHaveLength(1);
    }
  });

  it('a 401 on a write refreshes the token once (the write was refused, not applied)', async () => {
    const { calls, c } = client([json({}, 401), json({ totalUpdatedCells: 1 })]);
    expect(await c.batchUpdate('sid', [{ range: 'A1', values: [['x']] }])).toEqual({ updatedCells: 1 });
    expect(calls).toHaveLength(2);
  });
});

describe('Spreadsheet links: gid (#76)', () => {
  it('marks the worksheet named by the gid of the pasted link, if it exists', async () => {
    const { client } = fake([meta([{ sheetId: 0, title: 'First' }, { sheetId: 1234, title: 'CRM' }]), meta([{ sheetId: 0, title: 'First' }])]);
    expect((await client.getSpreadsheet('sid', { gid: 1234 })).linkedSheetId).toBe(1234);
    expect((await client.getSpreadsheet('sid', { gid: 1234 })).linkedSheetId).toBeUndefined();
  });
});
