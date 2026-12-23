import { describe, expect, it, vi } from 'vitest';
import { GoogleSheetTable, SheetsClient } from '../../src/integrations/google-sheets/SheetsClient';
import { rowSpans } from '../../src/integrations/table/a1';
import { LocalTable, MemoryLocalTables } from '../../src/integrations/table/LocalTableStore';
import { confirmRows, readRows, writeRows, type RowWrite, type TableLayout } from '../../src/scheduling';
import { AgentError } from '../../src/shared/types/results';

const layout: TableLayout = { headerRow: 1, headers: ['Id', 'Name', 'Email'], bindings: [{ key: 'var:id', role: 'input', index: 1, header: 'Id' }, { key: 'var:email', role: 'output', index: 3, header: 'Email' }] };
const row = (n: number): RowWrite => ({ row: n + 1, identity: [{ col: 1, value: `id-${n}` }], cells: [{ col: 3, value: `p${n}@example.test` }] });
const yes = async () => true;

/** A worksheet behind the real GoogleSheetTable and SheetsClient, with a fake fetch that counts requests. */
function sheet(count: number) {
  const values = [['Id', 'Name', 'Email'], ...Array.from({ length: count }, (_, i) => [`id-${i + 1}`, `Person ${i + 1}`, ''])];
  const log: string[] = [];
  const hooks: { onWrite?: () => Response | void } = {};
  const range = (r: string) => {
    const m = /!A(\d+):([A-Z]+)(\d+)$/.exec(r)!;
    const rows = values.slice(Number(m[1]) - 1, Number(m[3])).map((x) => [...x]);
    while (rows.length && rows.at(-1)!.every((c) => !c)) rows.pop(); // as Google does
    return { values: rows };
  };
  const json = (b: unknown, status = 200, headers = {}) => new Response(JSON.stringify(b), { status, headers });
  const fetchFn = async (url: string, init: RequestInit) => {
    const u = new URL(url);
    if (init.method === 'POST') {
      log.push('write');
      const { data } = JSON.parse(init.body as string) as { data: { range: string; values: string[][] }[] };
      const stop = hooks.onWrite?.();
      if (stop?.status === 429) return stop;
      for (const d of data) {
        const m = /!([A-Z])(\d+)$/.exec(d.range)!;
        values[Number(m[2]) - 1]![m[1]!.charCodeAt(0) - 65] = d.values[0]![0]!;
      }
      return stop ?? json({ totalUpdatedCells: data.length });
    }
    if (u.pathname.endsWith('values:batchGet')) {
      const ranges = u.searchParams.getAll('ranges');
      log.push(`batchGet ${ranges.length}`);
      return json({ valueRanges: ranges.map(range) });
    }
    log.push('get');
    return json(range(decodeURIComponent(u.pathname.split('/values/')[1]!)));
  };
  const client = new SheetsClient({ getToken: async () => 'token', invalidate: async () => undefined }, fetchFn, undefined, { sleep: async () => undefined });
  const source = new GoogleSheetTable(client, { kind: 'sheets', spreadsheetId: 'synthetic', spreadsheetTitle: 'Book', sheetId: 1, sheetTitle: 'People' });
  return { values, log, hooks, source, json };
}

describe('reading rows together', () => {
  it('joins following rows of one width into a range', () => {
    expect(rowSpans([{ row: 1, lastCol: 52 }, { row: 2, lastCol: 3 }, { row: 3, lastCol: 3 }, { row: 5, lastCol: 3 }, { row: 4, lastCol: 3 }])).toEqual([
      { from: 1, to: 1, lastCol: 52 }, { from: 2, to: 3, lastCol: 3 }, { from: 5, to: 5, lastCol: 3 }, { from: 4, to: 4, lastCol: 3 },
    ]);
  });

  it('gives the rows readRow gives, in the order asked, empty rows included', async () => {
    const s = sheet(5);
    s.values[3] = [];
    s.values[5] = ['', '', ''];
    const ask = [6, 2, 3, 4, 99, 1].map((r) => ({ row: r, lastCol: 4 }));
    const together = await s.source.readRows(ask);
    expect(s.log).toEqual(['batchGet 4']);
    const single = [];
    for (const a of ask) single.push(await s.source.readRow(a.row, a.lastCol));
    expect(together).toEqual(single);
  });

  it('never asks for more than 100 ranges in one request', async () => {
    const s = sheet(500);
    const ask = Array.from({ length: 150 }, (_, i) => ({ row: 2 + i * 2, lastCol: 3 }));
    const got = await readRows(s.source, ask);
    expect(s.log).toEqual(['batchGet 100', 'batchGet 50']);
    expect(got.map((r) => r[0])).toEqual(ask.map((a) => `id-${a.row - 1}`));
  });

  it('a 400 falls back to single rows; any other error is not repeated', async () => {
    const readRow = vi.fn(async (r: number) => [`${r}`]);
    const source = (status: number) => ({ ref: { kind: 'local' as const, tableId: 't', name: 't' }, readAll: async () => [], readRow, write: async () => undefined, readRows: async () => Promise.reject(new AgentError('DATA_SOURCE_ERROR', 'x', false, { status })) });
    const ask = [{ row: 1, lastCol: 1 }, { row: 2, lastCol: 1 }];
    expect(await readRows(source(400), ask)).toEqual([['1'], ['2']]);
    readRow.mockClear();
    await expect(readRows(source(429), ask)).rejects.toThrow('x');
    expect(readRow).not.toHaveBeenCalled();
  });
});

describe('writing rows together', () => {
  it('100 rows: one read, one write, one read-back, and a result for each row', async () => {
    const s = sheet(100);
    const rows = Array.from({ length: 100 }, (_, i) => row(i + 1));
    const r = await writeRows(s.source, layout, rows, yes);
    expect(r).toEqual(rows.map((x) => ({ row: x.row, state: 'written', sent: true })));
    expect(s.values.slice(1).map((v) => v[2])).toEqual(rows.map((x) => x.cells[0]!.value));
    expect(s.log).toEqual(['batchGet 2', 'write', 'batchGet 1']);
  });

  it('checks each row: a moved row and a filled cell are left alone, a row that already has the value is not sent again', async () => {
    const s = sheet(4);
    [s.values[1], s.values[2]] = [s.values[2]!, s.values[1]!]; // rows 2 and 3 were sorted
    s.values[3]![2] = 'typed by a person';
    s.values[4]![2] = 'p4@example.test';
    const before = structuredClone(s.values);
    expect(await writeRows(s.source, layout, [1, 2, 3, 4].map(row), yes)).toEqual([
      { row: 2, state: 'moved' }, { row: 3, state: 'moved' }, { row: 4, state: 'occupied', cols: [3] }, { row: 5, state: 'written', sent: false },
    ]);
    expect(s.values).toEqual(before);
    expect(s.log).not.toContain('write');
  });

  it('writes nothing when a used column moved', async () => {
    const s = sheet(2);
    for (const v of s.values) v.splice(1, 0, 'x');
    await expect(writeRows(s.source, layout, [row(1)], yes)).rejects.toMatchObject({ code: 'COLUMNS_CHANGED' });
    expect(s.log).not.toContain('write');
  });

  it('a write whose answer was lost is read back, never sent again', async () => {
    const s = sheet(3);
    s.hooks.onWrite = () => s.json({}, 503);
    const r = await writeRows(s.source, layout, [row(1), row(2)], yes);
    expect(r.map((x) => x.state)).toEqual(['written', 'written']);
    expect(s.log.filter((x) => x === 'write')).toHaveLength(1);
  });

  it('a write refused with 429 is uncertain per row and not repeated', async () => {
    const s = sheet(3);
    s.hooks.onWrite = () => s.json({}, 429);
    const r = await writeRows(s.source, layout, [row(1), row(2)], yes);
    expect(r.map((x) => x.state)).toEqual(['uncertain', 'uncertain']);
    expect(s.log.filter((x) => x === 'write')).toHaveLength(1);
    expect(await confirmRows(s.source, [row(1)])).toEqual([false]);
  });

  it('a row whose value does not stick is uncertain; the others are written', async () => {
    const tables = new MemoryLocalTables();
    await tables.put({ id: 't', name: 't', createdAt: 0, updatedAt: 0, rows: [['Id', 'Name', 'Email'], ['id-1', '', ''], ['id-2', '', '']] });
    const inner = new LocalTable(tables, { id: 't', name: 't' });
    const source = { ref: inner.ref, readAll: inner.readAll.bind(inner), readRow: inner.readRow.bind(inner), readRows: inner.readRows.bind(inner), write: (c: Parameters<LocalTable['write']>[0]) => inner.write(c.filter((x) => x.row !== 3)) };
    expect(await writeRows(source, layout, [row(1), row(2)], yes)).toEqual([{ row: 2, state: 'written', sent: true }, { row: 3, state: 'uncertain', reason: 'The table does not show the written values.' }]);
  });

  it('stops before the write when the authorization is revoked after the first read', async () => {
    const s = sheet(2);
    let asked = 0;
    await expect(writeRows(s.source, layout, [row(1)], async () => ++asked === 1)).rejects.toMatchObject({ code: 'PERMISSION_REQUIRED' });
    expect(s.log).toEqual(['batchGet 2']);
    expect(s.values[1]![2]).toBe('');
  });

  it.each([
    ['the same row twice', [row(1), row(1)], /twice/],
    ['a row without identity', [{ ...row(1), identity: [{ col: 1, value: ' ' }] }], /identifies/],
    ['an identity column that is written', [{ ...row(1), cells: [{ col: 1, value: 'x' }] }], /columns/],
    ['a row outside the table', [{ ...row(1), row: 5_001 }], /outside/],
    ['more rows than one table may have', Array.from({ length: 5_001 }, (_, i) => row(i + 1)), /At most 5000/],
  ])('refuses %s instead of splitting or guessing', async (_n, rows, why) => {
    const s = sheet(1);
    await expect(writeRows(s.source, layout, rows, yes)).rejects.toThrow(why);
    expect(s.log).toEqual([]);
  });
});
