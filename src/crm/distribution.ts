/** Opt-in project routing within the bound workbook. No provider calls here. */
import { AgentError } from '../shared/types/results';
import { COLORS, sameColor, toSheetsRequests, type FormatOp } from './formatting';
import { profileUrlFromCell } from './profileUrl';
import { isEmptyCell, type SheetCell } from './types';
import type { CrmSheetsTransport, CrmWorkbook } from './transport';
import type { SyncJob } from './sync';

export interface Candidate {
  contactId: string;
  source: number;
  url: string;
  matches: string[];
  email?: string;
  phone?: string;
}
interface Route extends Candidate {
  row: number;
  fit: string;
  append: boolean;
}
interface Destination {
  title: string;
  sheetId: number;
  offset: number;
  routes: Route[];
}
export interface Distribution {
  projects: Destination[];
  state: 'preview' | 'pending' | 'verified' | 'conflict';
}
export interface ProjectAccess {
  list: CrmWorkbook['listSheets'];
  open: (title: string, sheetId: number) => CrmSheetsTransport;
  commit: (requests: object[]) => Promise<void>;
}
const fields = ['email', 'phone'] as const;
const headers = ['Email Address', 'Phone'];
const limit = 5001;
function stop(): never {
  throw new AgentError('INVALID_STATE', 'Check project names, assessment headers, duplicate URLs and protected cells. Refresh the preview.', false);
}

async function readProject(t: CrmSheetsTransport, rowCount?: number) {
  const end = rowCount ? Math.min(rowCount, limit) : limit;
  const grid = t.readRowSets ? (await t.readRowSets([{ from: 1, to: end }], 13))[0]! : await t.readRows(1, end, 13);
  const head = grid[0] ?? [];
  const offset = head.findIndex(c => c.value === 'Source row');
  if ((offset !== 0 && offset !== 1) || head[offset + 3]?.value !== 'URL' ||
      head[offset + 6]?.value !== 'ICP fit' || head[offset + 9]?.value !== 'Reviewed' ||
      head.some(c => c.formula)) stop();
  const index = new Map<string, number>();
  let last = 1;
  for (const [i, cells] of grid.entries()) {
    if (!i || cells.every(isEmptyCell)) continue;
    last = i + 1;
    const cell = cells[offset + 3];
    if (isEmptyCell(cell)) continue;
    const profile = profileUrlFromCell(cell);
    if (!profile.ok || index.has(profile.url) || cell?.formula) stop();
    index.set(profile.url, last);
  }
  return { grid, offset, index, last };
}

export async function planProjects(access: ProjectAccess, source: number, titles: string[], candidates: Candidate[]): Promise<Distribution> {
  if (!Array.isArray(titles) || !titles.length || titles.length > 2 || new Set(titles).size !== titles.length ||
      titles.some(t => typeof t !== 'string' || !t.trim() || t !== t.trim())) stop();
  const sheets = await access.list();
  const projects = await Promise.all(titles.map(async title => {
    const hits = sheets.filter(s => s.title === title && s.sheetId !== source);
    if (hits.length !== 1) stop();
    const { sheetId } = hits[0]!;
    const data = await readProject(access.open(title, sheetId), hits[0]!.rowCount);
    const { offset, grid, index } = data;
    let last = data.last;
    const routes: Route[] = [];
    for (const c of candidates) {
      const existing = index.get(c.url);
      const cell = existing && grid[existing - 1]?.[offset + 6];
      const fit = cell ? cell.value.trim() : '';
      // A recorded assessment wins over taxonomy keywords, including a manual hold.
      if (fit ? fit !== 'Strong candidate' : !c.matches.includes(title)) continue;
      if (cell && cell.formula) stop();
      const row = existing ?? ++last;
      if (row > limit) stop();
      routes.push({ ...c, row, fit, append: !existing });
    }
    const project = { title, sheetId, offset, routes };
    requests(project, data, true, false);
    return project;
  }));
  if (new Set(projects.map(p => p.sheetId)).size !== projects.length) stop();
  return { projects, state: 'preview' };
}

function requests(p: Destination, data: Awaited<ReturnType<typeof readProject>>, formatting: boolean, verify: boolean) {
  const { offset, grid, index } = data;
  if (offset !== p.offset) stop();
  const writes: object[] = [];
  const colors: FormatOp[] = [];
  const put = (row: number, col: number, value: string) => {
    const cell = grid[row - 1]?.[col - 1];
    if (cell?.formula) stop();
    if (cell?.value === value) return;
    if (cell?.link) stop();
    if (verify || !isEmptyCell(cell)) stop();
    writes.push({ updateCells: { start: { sheetId: p.sheetId, rowIndex: row - 1, columnIndex: col - 1 },
      rows: [{ values: [{ userEnteredValue: { stringValue: value } }] }], fields: 'userEnteredValue' } });
  };
  if (p.routes.length) headers.forEach((h, i) => {
    const col = offset + 11 + i;
    if (isEmptyCell(grid[0]?.[col - 1]) && grid.slice(1).some(r => !isEmptyCell(r[col - 1]))) stop();
    put(1, col, h);
  });
  let last = data.last;
  for (const r of p.routes) {
    const cells = grid[r.row - 1];
    const fit = cells?.[offset + 6];
    if (r.append && !verify) {
      if (index.has(r.url) || r.row !== ++last || cells?.some(c => !isEmptyCell(c) || c.background)) stop();
    } else if (index.get(r.url) !== r.row || fit?.formula || (fit?.value.trim() ?? '') !== (r.append ? 'Strong candidate' : r.fit)) stop();
    if (r.append) {
      put(r.row, offset + 1, String(r.source));
      put(r.row, offset + 4, r.url);
      put(r.row, offset + 7, 'Strong candidate');
    }
    fields.forEach((key, i) => {
      const column = offset + 11 + i;
      const cell = cells?.[column - 1];
      if (r[key]) {
        put(r.row, column, r[key]);
      } else if (formatting && isEmptyCell(cell) && !sameColor(cell?.background, COLORS.grey)) {
        if (cell?.background && !sameColor(cell.background, { red: 1, green: 1, blue: 1 })) return;
        if (verify) stop();
        colors.push({ contactId: r.contactId, row: r.row, column, key, action: 'apply', color: 'grey' });
      }
    });
  }
  return writes.concat(toSheetsRequests(colors, p.sheetId));
}

/** Rebuild requests from fresh cells. One numeric-ID batch for all destinations. */
export async function projectRequests(access: ProjectAccess, source: CrmSheetsTransport, job: SyncJob, verify: boolean) {
  const sheets = await access.list();
  const projects = job.distribution!.projects;
  const spans = [...new Set(projects.flatMap(p => p.routes.map(r => r.source)))].map(from => ({ from, to: from }));
  const rows = new Map<number, SheetCell[]>();
  if (spans.length) {
    const sets = source.readRowSets ? await source.readRowSets(spans, job.lastCol)
      : await Promise.all(spans.map(s => source.readRows(s.from, s.to, job.lastCol)));
    spans.forEach((s, i) => rows.set(s.from, sets[i]?.[0] ?? []));
  }
  return (await Promise.all(projects.map(async p => {
    const sheet = sheets.find(s => s.title === p.title && p.sheetId === s.sheetId);
    if (p.sheetId === source.sheetId || !sheet) stop();
    for (const r of p.routes) {
      const row = rows.get(r.source)!;
      const url = profileUrlFromCell(row[job.indexes.profileUrl! - 1]);
      if (!url.ok || url.url !== r.url) stop();
      for (const key of fields) {
        const cell = row[job.indexes[key]! - 1];
        if (r[key] && (cell?.formula || cell?.value !== r[key])) stop();
      }
    }
    return requests(p, await readProject(access.open(p.title, p.sheetId), sheet.rowCount), job.approveFormatting, verify);
  }))).flat();
}
