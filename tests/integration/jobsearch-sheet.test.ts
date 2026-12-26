/** Application statuses in the owner's Sheet (#364): the real engine and route on a fake spreadsheet. Nothing live. */
import { describe, expect, it } from 'vitest';
import { routeApplicationSheet } from '../../src/background/applicationSheetRoutes';
import { memoryArea } from '../../src/crm/store';
import { parseRows, SHEET_HEADERS, StatusSheet } from '../../src/jobsearch/application/statusSheet';
import type { ExportRow } from '../../src/jobsearch/application/submission';
import type { AuditEntry } from '../../src/shared/types/messages';
import { AgentError } from '../../src/shared/types/results';
import { FakeSheet } from './crmFakes';

const BOOK = 'synthetic-spreadsheet-0000001';
const URL = `https://docs.google.com/spreadsheets/d/${BOOK}/edit`;
const row = (id: string, over: Partial<Record<number, string>> = {}): ExportRow => {
  const cells = ['Example Robotics', 'Data Engineer', 'REQ-12', 'submitted', '2027-01-15', '2027-01-15', ''];
  for (const [i, v] of Object.entries(over)) cells[Number(i)] = v!;
  return { id, cells };
};

function world(titles: string[] = ['Private notes']) {
  const area = memoryArea();
  const tabs = new Map(titles.map((title, i) => [i + 1, { title, sheet: new FakeSheet([['untouched']], i + 1) }]));
  const state = { account: 'acct-a' as string | undefined, now: 1_800_000_000_000, addFault: undefined as 'lost' | 'late' | undefined, opened: 0 };
  const make = () => new StatusSheet({
    area, now: () => state.now, newSheetId: () => 77, account: async () => state.account,
    title: async () => 'My jobs',
    workbook: () => ({
      listSheets: async () => [...tabs].map(([sheetId, t]) => ({ sheetId, title: t.title })),
      addSheet: async (s) => {
        const fault = state.addFault;
        state.addFault = undefined;
        if (fault !== 'lost') {
          if (tabs.has(s.sheetId)) throw new AgentError('DATA_SOURCE_ERROR', 'taken', false, { status: 400 });
          tabs.set(s.sheetId, { title: s.title, sheet: new FakeSheet([[...s.headers]], s.sheetId) });
        }
        if (fault) throw new AgentError('TIMEOUT', 'no answer', true);
      },
    }),
    transport: ({ sheetId }) => tabs.get(sheetId)!.sheet,
  });
  const service = make();
  const send = async (rows: ExportRow[], s = service) => s.apply(rows, (await s.preview(rows)).hash);
  return { area, tabs, state, service, make, send, sheet: () => tabs.get(77)!.sheet, writes: () => tabs.get(77)!.sheet.log.filter((l) => l.startsWith('write')).length };
}

describe('the first export', () => {
  it('writes nothing before the approval, then adds its own worksheet and leaves the others alone', async () => {
    const w = world();
    expect(await w.service.link(URL)).toEqual({ spreadsheetTitle: 'My jobs' });
    const p = await w.service.preview([row('a'), row('b', { 1: '=HYPERLINK("x")' })]);
    expect(p).toMatchObject({ newWorksheet: true, unchanged: 0, notes: [], changes: [{ id: 'a', kind: 'add', row: 2 }, { id: 'b', kind: 'add', row: 3 }] });
    expect(w.tabs.has(77)).toBe(false);
    expect(await w.service.apply([row('a'), row('b', { 1: '=HYPERLINK("x")' })], p.hash)).toEqual({ confirmed: 2, total: 2, uncertain: false });
    expect(w.sheet().values(1)).toEqual([...SHEET_HEADERS]);
    expect(w.sheet().values(2)).toEqual(['Example Robotics', 'Data Engineer', 'REQ-12', 'submitted', '2027-01-15', '2027-01-15', '', 'a']);
    expect(w.sheet().cell(3, 2)).toEqual({ value: '=HYPERLINK("x")' }); // literal text
    expect(w.tabs.get(1)!.sheet.log).toEqual([]);
  });
  it('stops at a worksheet of that name it did not make', async () => {
    const w = world(['applications']);
    await w.service.link(URL);
    await expect(w.service.preview([row('a')])).rejects.toThrow('did not make');
  });
  it.each(['late', 'lost'] as const)('an unanswered request for the worksheet (%s) never makes two', async (fault) => {
    const w = world();
    await w.service.link(URL);
    w.state.addFault = fault;
    const first = w.send([row('a')]);
    if (fault === 'late') expect(await first).toMatchObject({ confirmed: 1 });
    else {
      await expect(first).rejects.toThrow('no answer');
      expect(await w.send([row('a')])).toMatchObject({ confirmed: 1 });
    }
    expect([...w.tabs.values()].filter((t) => t.title === 'Applications')).toHaveLength(1);
  });
});

describe('exporting again', () => {
  async function exported() {
    const w = world();
    await w.service.link(URL);
    await w.send([row('a'), row('b')]);
    return w;
  }
  it('updates the same row, wherever the owner moved it, and keeps their columns', async () => {
    const w = await exported();
    const s = w.sheet();
    s.cells = [[{ value: 'My notes' }, ...s.cells[0]!], [{ value: 'call them' }, ...s.cells[2]!], [{ value: '' }, ...s.cells[1]!]];
    const p = await w.service.preview([row('a', { 3: 'confirmed', 6: 'AB-7' }), row('b')]);
    expect(p.unchanged).toBe(1);
    expect(p.changes).toEqual([{ id: 'a', kind: 'update', row: 3, label: 'Data Engineer · Example Robotics', cells: [{ column: 'Status', col: 5, before: 'submitted', after: 'confirmed' }, { column: 'Reference', col: 8, before: '', after: 'AB-7' }] }]);
    await w.send([row('a', { 3: 'confirmed', 6: 'AB-7' }), row('b')]);
    expect(s.cells).toHaveLength(3);
    expect(s.values(2)[0]).toBe('call them');
    expect(s.values(3)[4]).toBe('confirmed');
  });
  it('marks cells edited in the Sheet, never clears one, and leaves formulas', async () => {
    const w = await exported();
    w.sheet().cell(2, 4).value = 'waiting';
    w.sheet().cell(2, 7).value = 'my own reference';
    w.sheet().cells[1]![1] = { value: 'x', formula: true };
    const p = await w.service.preview([row('a')]);
    expect(p.changes[0]!.cells).toEqual([{ column: 'Status', col: 4, before: 'waiting', after: 'submitted', edited: true }]);
    expect(p.notes).toEqual(['Data Engineer · Example Robotics: “Role” holds a formula and is not changed.']);
  });
  it('refuses when the Sheet or the applications changed after the preview', async () => {
    const w = await exported();
    const next = [row('a', { 3: 'confirmed' })];
    const { hash } = await w.service.preview(next);
    const before = w.writes();
    await expect(w.service.apply([row('a', { 3: 'rejected' })], hash)).rejects.toThrow('changed since you looked');
    w.sheet().cell(2, 4).value = 'edited meanwhile';
    await expect(w.service.apply(next, hash)).rejects.toThrow('changed since you looked');
    expect(w.writes()).toBe(before);
  });
  it('changes nothing for a repeated ID, and stops at a damaged header or a deleted worksheet', async () => {
    const w = await exported();
    w.sheet().cell(3, 8).value = 'a';
    expect(await w.service.preview([row('a', { 3: 'confirmed' })])).toMatchObject({ changes: [], notes: [expect.stringContaining('2 rows')] });
    w.sheet().cell(1, 4).value = 'State';
    await expect(w.service.preview([row('a')])).rejects.toThrow('“Status” header');
    w.tabs.delete(77);
    await expect(w.service.preview([row('a')])).rejects.toThrow('was deleted');
  });
});

describe('unclear writes and accounts', () => {
  it('a write that arrived without an answer is confirmed by reading', async () => {
    const w = world();
    await w.service.link(URL);
    await w.send([row('a')]);
    w.sheet().nextWriteFault = 'timeout_applied';
    expect(await w.send([row('a', { 3: 'confirmed' })])).toEqual({ confirmed: 1, total: 1, uncertain: false });
  });
  it('one that did not arrive blocks new writes for five minutes, also after a restart', async () => {
    const w = world();
    await w.service.link(URL);
    await w.send([row('a')]);
    w.sheet().nextWriteFault = 'timeout_not_applied';
    expect(await w.send([row('b')])).toEqual({ confirmed: 0, total: 1, uncertain: true });
    const restarted = w.make();
    await expect(restarted.preview([row('b')])).rejects.toThrow('may still arrive');
    w.state.now += 5 * 60_000;
    expect(await w.send([row('b')], restarted)).toMatchObject({ confirmed: 1 });
    expect(w.sheet().cells).toHaveLength(3);
  });
  it('a refused write leaves nothing pending', async () => {
    const w = world();
    await w.service.link(URL);
    await w.send([row('a')]);
    w.sheet().nextWriteFault = 'permission';
    await expect(w.send([row('b')])).rejects.toThrow('denied');
    expect((await w.service.preview([row('b')])).changes).toHaveLength(1);
  });
  it('another account, or none, is refused before anything is read', async () => {
    const w = world();
    await w.service.link(URL);
    for (const account of ['acct-b', undefined]) {
      w.state.account = account;
      await expect(w.service.preview([row('a')])).rejects.toThrow('account');
    }
    expect(await w.service.accountId()).toBe('acct-a');
  });
});

it('the route checks its input, and the audit log keeps counts only', async () => {
  const w = world();
  const audit: AuditEntry[] = [];
  const d = { service: w.service, audit: async (e: AuditEntry) => audit.push(e), now: () => 1 };
  await expect(routeApplicationSheet({ type: 'applicationSheetLink', url: 'https://example.test/' }, d)).rejects.toThrow('Google Sheets link');
  await routeApplicationSheet({ type: 'applicationSheetLink', url: URL }, d);
  const p = await w.service.preview([row('a')]);
  await routeApplicationSheet({ type: 'applicationSheetApply', rows: [row('a')], hash: p.hash }, d);
  await expect(routeApplicationSheet({ type: 'applicationSheetApply', rows: [row('b')], hash: p.hash }, d)).rejects.toThrow();
  expect(audit.map((e) => [e.outcome, e.action, e.errorCode])).toEqual([['success', { export: 'applications', confirmed: 1, total: 1, uncertain: false }, undefined], ['failure', { export: 'applications' }, 'INVALID_STATE']]);
  expect(JSON.stringify(audit)).not.toMatch(/Robotics|synthetic-spreadsheet/);
  for (const bad of [undefined, [], [{ id: 'a' }], [{ id: '', cells: row('a').cells }], [row('a'), row('a')], [{ id: 'a', cells: [1, 2, 3, 4, 5, 6, 7] }]]) expect(() => parseRows(bad)).toThrow(AgentError);
});
