/**
 * Opt-in project routing within the bound workbook (#76, #360). No provider calls here.
 *
 * Each destination (a project worksheet) is resolved on its own: numeric sheet
 * ID, header map, qualifying ICP segment and rows. A contact may qualify for
 * several destinations, or for none (it is then listed as unassigned). A fit the
 * owner recorded in the worksheet always wins over the derived one.
 */
import { AgentError } from '../shared/types/results';
import { COLORS, sameColor, toSheetsRequests, type FormatOp } from './formatting';
import { identityKeysDisagree } from './identity';
import { rowHash, rowIdentityKeys } from './plan';
import type { ProjectAttribute } from './projectIcp';
import { detectHeaderDrift, type ColumnIndexes } from './schema';
import { profileUrlFromCell } from './profileUrl';
import { isEmptyCell, type SheetCell } from './types';
import type { CrmSheetsTransport, CrmWorkbook } from './transport';
import type { SyncJob, WriteIntent } from './sync';

/** One project worksheet and the ICP segment that qualifies a contact for it. */
export interface DestinationSpec {
  /** Exact worksheet title. The worksheet must exist: it is never created. */
  title: string;
  /** ICP segment label. Defaults to the worksheet title. */
  segment?: string;
}

/** Upper bound of destinations in one review. */
export const MAX_DESTINATIONS = 100;
const MAX_PLACEMENTS = 5_000;
const READ_CONCURRENCY = 4;
const MAX_SOURCE_SPANS = 50;
/** Bounds of one spreadsheets:batchUpdate. Google applies each batch whole or not at all. */
export const MAX_BATCH_REQUESTS = 2_000;
export const MAX_BATCH_CHARS = 1_500_000;

export interface Candidate {
  contactId: string;
  source: number;
  url: string;
  /** Labels of the matching ICP segments. */
  matches: string[];
  /** Segment label → the rules that matched. */
  evidence?: Record<string, string>;
  /** An explicit local assessment can hold a route even when the sheet lists a strong fit. */
  holds?: string[];
  /** Fingerprint of the mapped professional evidence used in a manual assessment. */
  sourceEvidence?: { fields: ProjectAttribute[]; hash: string };
  /** A blank from an owner-provided record stays uncoloured unless confirmed absent. */
  missing?: readonly ContactKey[];
  email?: string;
  phone?: string;
}

const fields = ['email', 'phone'] as const;
type ContactKey = (typeof fields)[number];

interface Route extends Omit<Candidate, 'evidence' | 'holds' | 'missing'> {
  row: number;
  sourceKeys?: string[];
  /** The recorded assessment read at preview ('' when there is none). */
  fit: string;
  append: boolean;
  /** Why the contact qualifies for this destination. */
  evidence?: string;
  /** Empty cells the write fills, and empty cells it greys out (when formatting is approved). */
  fills?: ContactKey[];
  greys?: ContactKey[];
}

/** A contact that is not written to a destination, and why. */
export interface Withheld {
  contactId: string;
  source: number;
  /** `held`: the owner's recorded assessment. `conflict`: the worksheet holds other values. */
  kind: 'held' | 'conflict';
  detail: string;
}

/** 1-based columns of one destination's table. */
interface Columns {
  source: number;
  url: number;
  fit: number;
  email: number;
  phone: number;
}

interface Destination {
  title: string;
  sheetId: number;
  /** Jobs stored before #360 have the table's offset instead of `columns`. */
  offset?: number;
  columns?: Columns;
  headersToAdd?: { key: ContactKey; column: number; value: string }[];
  segment?: string;
  routes: Route[];
  withheld?: Withheld[];
}

/** What a read of one destination showed after a write. Counts only. */
export interface DestinationReport {
  title: string;
  sheetId: number;
  expected: number;
  verified: number;
  notApplied: number;
  different: number;
}

export interface Distribution {
  projects: Destination[];
  state: 'preview' | 'pending' | 'verified' | 'conflict';
  /** Contacts that go to no destination. */
  unassigned?: { contactId: string; source: number }[];
  report?: DestinationReport[];
}

export interface ProjectAccess {
  list: CrmWorkbook['listSheets'];
  open: (title: string, sheetId: number) => CrmSheetsTransport;
  commit: (requests: object[]) => Promise<void>;
}

const STRONG = 'Strong candidate';
const HEADERS = { source: 'Source row', url: 'URL', fit: 'ICP fit', reviewed: 'Reviewed', email: 'Email Address', phone: 'Phone' } as const;
/** Columns read from a destination (A to Z), and the part of them always treated as the table. */
const WIDTH = 26;
const TABLE_WIDTH = 13;
const limit = 5001;
const WHITE = { red: 1, green: 1, blue: 1 };

function stop(why = 'Check project names, assessment headers, duplicate URLs and protected cells.'): never {
  throw new AgentError('INVALID_STATE', `${why} Refresh the preview.`, false);
}

/** Checks destinations at the boundary (panel input). Accepts the older plain list of titles. */
export function parseDestinations(input: unknown): DestinationSpec[] {
  if (!Array.isArray(input) || !input.length || input.length > MAX_DESTINATIONS) stop(`Name 1 to ${MAX_DESTINATIONS} project worksheets.`);
  const ok = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v === v.trim() && v.length <= 100;
  const out = input.map((d: unknown): DestinationSpec => {
    const { title, segment } = (typeof d === 'string' ? { title: d } : d ?? {}) as Record<string, unknown>;
    if (!ok(title) || (segment !== undefined && !ok(segment))) stop('Each destination needs an exact worksheet name, and optionally a segment name.');
    return { title, ...(segment !== undefined && segment !== title && { segment }) };
  });
  if (new Set(out.map((d) => d.title)).size !== out.length) stop('A project worksheet is named twice.');
  return out;
}

/** Applies a contact ID change (or a removal, when `to` returns undefined) to everything stored about it. */
export function mapDistributionContacts(d: Distribution, to: (contactId: string) => string | undefined): Distribution {
  const map = <T extends { contactId: string }>(list: readonly T[]): T[] => list.flatMap((x) => {
    const contactId = to(x.contactId);
    return contactId === undefined ? [] : [{ ...x, contactId }];
  });
  return {
    ...d,
    projects: d.projects.map((p) => ({ ...p, routes: map(p.routes), ...(p.withheld && { withheld: map(p.withheld) }) })),
    ...(d.unassigned && { unassigned: map(d.unassigned) }),
  };
}

const columnsOf = (p: Destination): Columns => {
  const at = p.offset ?? 0;
  return p.columns ?? { source: at + 1, url: at + 4, fit: at + 7, email: at + 11, phone: at + 12 };
};

/**
 * Finds the table's columns. The fixed layout from before #360 (starting in
 * column A or B) is recognized first, so notes to its right cannot change it.
 * Otherwise columns are found by header name, with the contact columns
 * defaulting to the two after "Reviewed".
 */
function resolveColumns(head: readonly SheetCell[], title: string): Columns {
  if (head.slice(0, TABLE_WIDTH).some((c) => c.formula)) stop(`"${title}" has a formula in its header row.`);
  for (const at of [0, 1]) {
    if (head[at]?.value === HEADERS.source && head[at + 3]?.value === HEADERS.url && head[at + 6]?.value === HEADERS.fit && head[at + 9]?.value === HEADERS.reviewed) {
      return { source: at + 1, url: at + 4, fit: at + 7, email: at + 11, phone: at + 12 };
    }
  }
  const find = (name: string, required: boolean): number => {
    const hits = head.flatMap((c, i) => (c.value === name ? [i + 1] : []));
    if (hits.length > 1 || (required && !hits.length)) stop(`"${title}" needs exactly one "${name}" header in row 1.`);
    return hits[0] ?? 0;
  };
  const reviewed = find(HEADERS.reviewed, true);
  const cols = {
    source: find(HEADERS.source, true),
    url: find(HEADERS.url, true),
    fit: find(HEADERS.fit, true),
    email: find(HEADERS.email, false) || reviewed + 1,
    phone: find(HEADERS.phone, false) || reviewed + 2,
  };
  const taken = fields.some((key) => !isEmptyCell(head[cols[key] - 1]) && (head[cols[key] - 1]!.value !== HEADERS[key] || head[cols[key] - 1]!.formula));
  if (taken || new Set(Object.values(cols)).size !== 5 || Math.max(...Object.values(cols)) > WIDTH) stop(`"${title}" has no free columns for ${HEADERS.email} and ${HEADERS.phone}.`);
  return cols;
}

interface ProjectData {
  grid: SheetCell[][];
  columns: Columns;
  /** Profile URL → row. */
  index: Map<string, number>;
  last: number;
}

async function readProject(t: CrmSheetsTransport, title: string, rowCount?: number): Promise<ProjectData> {
  const end = rowCount ? Math.min(rowCount, limit) : limit;
  const full = t.readRowSets ? (await t.readRowSets([{ from: 1, to: end }], WIDTH))[0]! : await t.readRows(1, end, WIDTH);
  const columns = resolveColumns(full[0] ?? [], title);
  // Anything right of the table is the owner's: it neither counts as data nor blocks a new row.
  const grid = full.map((cells) => cells.slice(0, Math.max(TABLE_WIDTH, ...Object.values(columns))));
  const index = new Map<string, number>();
  let last = 1;
  for (const [i, cells] of grid.entries()) {
    if (!i || cells.every(isEmptyCell)) continue;
    last = i + 1;
    const cell = cells[columns.url - 1];
    if (isEmptyCell(cell)) continue;
    const profile = profileUrlFromCell(cell);
    if (!profile.ok || index.has(profile.url) || cell?.formula) stop(`"${title}" row ${last} has a duplicate or unreadable profile URL.`);
    index.set(profile.url, last);
  }
  return { grid, columns, index, last };
}

/** Bound Sheets reads even when an owner configures a large workbook. */
async function readInGroups<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += READ_CONCURRENCY) {
    results.push(...await Promise.all(items.slice(i, i + READ_CONCURRENCY).map(read)));
  }
  return results;
}

export async function planProjects(access: ProjectAccess, source: number, destinations: readonly (string | DestinationSpec)[], candidates: readonly Candidate[]): Promise<Distribution> {
  const specs = parseDestinations(destinations);
  const sheets = await access.list();
  let placements = 0;
  const projects = await readInGroups(specs, async ({ title, segment = title }): Promise<Destination> => {
    const hits = sheets.filter((s) => s.title === title && s.sheetId !== source);
    if (hits.length !== 1) stop(`No single project worksheet is named "${title}".`);
    const { sheetId, rowCount } = hits[0]!;
    const data = await readProject(access.open(title, sheetId), title, rowCount);
    const { columns, grid, index } = data;
    let last = data.last;
    const routes: Route[] = [];
    const withheld: Withheld[] = [];
    for (const { evidence, holds, missing, ...c } of candidates) {
      const existing = index.get(c.url);
      const cells = existing ? grid[existing - 1] : undefined;
      const fit = cells?.[columns.fit - 1]?.value.trim() ?? '';
      const matched = c.matches.includes(segment);
      // A recorded assessment wins over taxonomy keywords, including a manual hold.
      if (holds?.includes(segment) || (fit ? fit !== STRONG : !matched)) {
        if (matched || (fit === STRONG && holds?.includes(segment))) withheld.push({ contactId: c.contactId, source: c.source, kind: 'held', detail: 'Your recorded assessment holds this contact back.' });
        continue;
      }
      if (cells?.[columns.fit - 1]?.formula) stop(`"${title}" row ${existing} has a formula in "${HEADERS.fit}".`);
      const clash = fields.filter((key) => {
        const cell = cells?.[columns[key] - 1];
        return c[key] && !cell?.formula && !isEmptyCell(cell) && cell!.value !== c[key];
      });
      if (clash.length) {
        withheld.push({ contactId: c.contactId, source: c.source, kind: 'conflict', detail: `The worksheet has another ${clash.join(' and ')} for this contact. Nothing is written.` });
        continue;
      }
      const row = existing ?? ++last;
      if (row > limit) stop(`"${title}" has no room below row ${limit}.`);
      const empty = (key: ContactKey) => isEmptyCell(cells?.[columns[key] - 1]);
      if (++placements > MAX_PLACEMENTS) stop(`Review at most ${MAX_PLACEMENTS} contact placements at a time.`);
      routes.push({
        ...c, row, fit, append: !existing,
        evidence: fit ? 'Your recorded assessment: Strong candidate' : evidence?.[segment] ?? `ICP segment "${segment}"`,
        fills: fields.filter((key) => c[key] && empty(key)),
        greys: fields.filter((key) => (!missing || missing.includes(key)) && !c[key] && empty(key) && isPlain(cells?.[columns[key] - 1])),
      });
    }
    const headersToAdd = fields.filter((key) => isEmptyCell(grid[0]?.[columns[key] - 1]))
      .map((key) => ({ key, column: columns[key], value: HEADERS[key] }));
    const project: Destination = { title, sheetId, columns, routes, headersToAdd, ...(segment !== title && { segment }), ...(withheld.length && { withheld }) };
    projectWrites(project, data, true, false);
    return project;
  });
  const routed = new Set(projects.flatMap((p) => p.routes.map((r) => r.contactId)));
  const unassigned = candidates.filter((c) => !routed.has(c.contactId)).map(({ contactId, source: from }) => ({ contactId, source: from }));
  return { projects, state: 'preview', ...(unassigned.length && { unassigned }) };
}

/** No colour, or white: the owner did not mark the cell. */
const isPlain = (c: SheetCell | undefined): boolean => !c?.background || sameColor(c.background, WHITE);

/**
 * The write of one destination, one group of requests per contact, rebuilt from
 * fresh cells. Refuses anything that differs from the approved preview.
 * `resumed`: an earlier batch of this write was confirmed, so the rows it
 * added are expected.
 */
function projectWrites(p: Destination, data: ProjectData, formatting: boolean, resumed: boolean): object[][] {
  const { grid, index } = data;
  const columns = columnsOf(p);
  const drift = (): never => stop(`"${p.title}" changed since the preview.`);
  if ((Object.keys(columns) as (keyof Columns)[]).some((k) => columns[k] !== data.columns[k])) drift();
  const groups: object[][] = [];
  let writes: object[] = [];
  let colors: FormatOp[] = [];
  const flush = () => {
    const group = [...writes, ...toSheetsRequests(colors, p.sheetId)];
    if (group.length) groups.push(group);
    writes = [];
    colors = [];
  };
  const put = (row: number, col: number, value: string) => {
    const cell = grid[row - 1]?.[col - 1];
    if (cell?.formula) stop(`"${p.title}" row ${row} has a formula where a value would go.`);
    if (cell?.value === value) return;
    if (!isEmptyCell(cell)) drift();
    writes.push({ updateCells: { start: { sheetId: p.sheetId, rowIndex: row - 1, columnIndex: col - 1 },
      rows: [{ values: [{ userEnteredValue: { stringValue: value } }] }], fields: 'userEnteredValue' } });
  };
  if (p.routes.length) {
    for (const key of fields) {
      if (isEmptyCell(grid[0]?.[columns[key] - 1])) {
        if (p.headersToAdd && !p.headersToAdd.some((header) => header.key === key)) drift();
        if (grid.slice(1).some((r) => !isEmptyCell(r[columns[key] - 1]))) stop(`"${p.title}" has data below an empty header where "${HEADERS[key]}" would go.`);
      }
      put(1, columns[key], HEADERS[key]);
    }
    flush();
  }
  let last = data.last;
  for (const r of p.routes) {
    const cells = grid[r.row - 1];
    const fit = cells?.[columns.fit - 1];
    const present = index.get(r.url) === r.row && !fit?.formula;
    if (r.append && !(resumed && present && fit?.value === STRONG)) {
      if (index.has(r.url) || r.row !== ++last || cells?.some((c) => !isEmptyCell(c) || c.background)) drift();
    } else if (!r.append && (!present || (fit?.value.trim() ?? '') !== r.fit)) drift();
    if (r.append) {
      put(r.row, columns.source, String(r.source));
      put(r.row, columns.url, r.url);
      put(r.row, columns.fit, STRONG);
    }
    for (const key of fields) {
      const column = columns[key];
      const cell = cells?.[column - 1];
      if (r[key]) {
        // A value that was already present was not approved as a fill.
        if (r.fills && !r.fills.includes(key) && cell?.value !== r[key]) drift();
        put(r.row, column, r[key]);
      }
      else if (formatting && (r.greys?.includes(key) ?? (isEmptyCell(cell) && isPlain(cell)))) {
        if (isEmptyCell(cell) && sameColor(cell?.background, COLORS.grey)) continue;
        if (!isEmptyCell(cell) || !isPlain(cell)) drift();
        colors.push({ contactId: r.contactId, row: r.row, column, key, action: 'apply', color: 'grey' });
      }
    }
    flush();
  }
  return groups;
}

/** Finds a destination by its numeric ID, so a renamed worksheet is followed and a replaced one is refused. */
function currentSheet(sheets: Awaited<ReturnType<ProjectAccess['list']>>, p: Destination, source: number) {
  const sheet = sheets.find((s) => s.sheetId === p.sheetId);
  if (!sheet || p.sheetId === source) stop(`The worksheet "${p.title}" no longer exists.`);
  return sheet;
}

/** Checks the profile link and the approved professional inputs against a fresh source row. */
export function matchesSourceEvidence(route: Route, row: readonly SheetCell[], indexes: ColumnIndexes, applied?: ReadonlyMap<number, SourceChange>): boolean {
  const url = profileUrlFromCell(row[(indexes.profileUrl ?? 0) - 1]);
  if (!url.ok || url.url !== route.url) return false;
  const keys = rowIdentityKeys(row, indexes);
  if (route.sourceKeys && (identityKeysDisagree(route.sourceKeys, keys) || !route.sourceKeys.every((key) => keys.includes(key)))) return false;
  const evidence = route.sourceEvidence;
  if (!evidence) return true;
  const original: string[] = [];
  for (const field of evidence.fields) {
    const column = indexes[field];
    const cell = column ? row[column - 1] : undefined;
    const change = column ? applied?.get(column) : undefined;
    if (change && (cell?.formula || cell?.value !== change.after)) return false;
    original.push((change?.before ?? cell?.value ?? '').trim().slice(0, 200));
  }
  return evidence.hash === rowHash(original);
}

type SourceChange = WriteIntent['rows'][number]['cells'][number];

/** Re-reads the approved source rows: each must still hold the same profile and the approved values. */
async function checkSource(source: CrmSheetsTransport, job: SyncJob, routes: readonly Route[]): Promise<void> {
  if (!routes.length) return;
  const spans = [{ from: job.headerRow, to: job.headerRow }];
  for (const row of [...new Set(routes.map((r) => r.source))].sort((a, b) => a - b)) {
    const last = spans.at(-1);
    if (last && last.from !== job.headerRow && row === last.to + 1 && row - last.from < 100) last.to = row;
    else spans.push({ from: row, to: row });
  }
  const rows = new Map<number, SheetCell[]>();
  for (let i = 0; i < spans.length; i += MAX_SOURCE_SPANS) {
    const chunk = spans.slice(i, i + MAX_SOURCE_SPANS);
    const sets = source.readRowSets ? await source.readRowSets(chunk, job.lastCol)
      : await readInGroups(chunk, (s) => source.readRows(s.from, s.to, job.lastCol));
    chunk.forEach(({ from, to }, j) => {
      for (let row = from; row <= to; row++) rows.set(row, sets[j]?.[row - from] ?? []);
    });
  }
  const header = rows.get(job.headerRow) ?? [];
  if (detectHeaderDrift(job.indexes, job.headerSnapshot, header.map((cell) => cell?.value ?? '')) ||
      Object.values(job.indexes).some((column) => column && header[column - 1]?.formula)) {
    stop('The source worksheet mapping changed after approval.');
  }
  // An approved source edit can change the evidence text before distribution.
  // Accept its exact read-back, using the original value for the preview hash.
  const verified = new Set(job.results.filter((r) => r.result === 'verified').map((r) => r.contactId));
  const mappedEvidence = new Set(routes.flatMap((r) => (r.sourceEvidence?.fields ?? []).map((field) => job.indexes[field])));
  const applied = new Map<number, Map<number, SourceChange>>();
  for (const intent of job.intents) {
    if (intent.kind !== 'values' || !['verified', 'partial', 'reconciled'].includes(intent.status)) continue;
    for (const row of intent.rows) {
      if (!verified.has(row.contactId)) continue;
      for (const change of row.cells) {
        if (!mappedEvidence.has(change.col)) continue;
        const cells = applied.get(row.row) ?? new Map<number, SourceChange>();
        cells.set(change.col, change);
        applied.set(row.row, cells);
      }
    }
  }
  for (const r of routes) {
    const row = rows.get(r.source)!;
    if (!matchesSourceEvidence(r, row, job.indexes, applied.get(r.source))) stop(`Source row ${r.source} has changed profile or classification evidence.`);
    for (const key of fields) {
      const cell = row[job.indexes[key]! - 1];
      if ((r[key] && (cell?.formula || cell?.value !== r[key])) || (job.approveFormatting && r.greys?.includes(key) && !isEmptyCell(cell))) {
        stop(`Source row ${r.source} changed since the preview.`);
      }
    }
  }
}

/**
 * The next batch of the approved write, or an empty list when nothing is left.
 * Source, worksheet IDs, headers, rows and formulas are read again for every
 * batch. A contact's cells are never split over two batches. `sent` collects
 * what was sent: a change that did not show up in the sheet is never sent again.
 */
export async function nextProjectBatch(access: ProjectAccess, source: CrmSheetsTransport, job: SyncJob, sent: Set<string>): Promise<object[]> {
  const { projects } = job.distribution!;
  const [sheets] = await Promise.all([access.list(), checkSource(source, job, projects.flatMap((p) => p.routes))]);
  const groups = (await readInGroups(projects, async (p) => {
    const sheet = currentSheet(sheets, p, source.sheetId);
    return projectWrites(p, await readProject(access.open(sheet.title, p.sheetId), sheet.title, sheet.rowCount), job.approveFormatting, sent.size > 0);
  })).flat();
  const batch: object[] = [];
  const added: string[] = [];
  let chars = 0;
  for (const group of groups) {
    const text = JSON.stringify(group);
    const size = text.length;
    if (sent.has(text)) stop('A project write did not show up in the worksheet.');
    if (batch.length && (batch.length + group.length > MAX_BATCH_REQUESTS || chars + size > MAX_BATCH_CHARS)) break;
    batch.push(...group);
    chars += size;
    added.push(text);
  }
  added.forEach((text) => sent.add(text));
  return batch;
}

/**
 * Reads every destination and reports what landed. Contacts are found by
 * profile URL, so rows the owner moved after the write still count. Read-only.
 */
export async function reportProjects(access: ProjectAccess, source: number, job: SyncJob): Promise<DestinationReport[]> {
  const sheets = await access.list();
  return readInGroups(job.distribution!.projects, async (p) => {
    const sheet = currentSheet(sheets, p, source);
    const { grid, columns, index } = await readProject(access.open(sheet.title, p.sheetId), sheet.title, sheet.rowCount);
    const report: DestinationReport = { title: sheet.title, sheetId: p.sheetId, expected: p.routes.length, verified: 0, notApplied: 0, different: 0 };
    const planned = columnsOf(p);
    if ((Object.keys(columns) as (keyof Columns)[]).some((key) => columns[key] !== planned[key])) {
      return { ...report, different: report.expected };
    }
    const header = p.routes.length && fields.some((key) => {
      const cell = grid[0]?.[columns[key] - 1];
      return cell?.value !== HEADERS[key] || cell?.formula;
    });
    for (const r of p.routes) {
      const row = index.get(r.url);
      const cells = row ? grid[row - 1] : undefined;
      const want: [number, string][] = [
        [columns.fit, r.append ? STRONG : r.fit],
        ...(r.append ? [[columns.source, String(r.source)], [columns.url, r.url]] as [number, string][] : []),
        ...fields.flatMap((key) => (r[key] ? [[columns[key], r[key]] as [number, string]] : [])),
      ];
      const wrong = want.filter(([col, value]) => {
        const cell = cells?.[col - 1];
        const actual = col === columns.fit && !r.append ? cell?.value.trim() : cell?.value;
        return actual !== value || cell?.formula;
      });
      const expectedGrey = job.approveFormatting ? r.greys ?? fields.filter((key) => {
        const cell = cells?.[columns[key] - 1];
        return !r[key] && isEmptyCell(cell) && isPlain(cell);
      }) : [];
      const unformatted = expectedGrey.map((key) => cells?.[columns[key] - 1]).filter((cell) =>
        !isEmptyCell(cell) || !sameColor(cell?.background, COLORS.grey));
      if (!cells) report.notApplied++;
      else if (wrong.some(([col]) => !isEmptyCell(cells[col - 1])) || unformatted.some((cell) => !isEmptyCell(cell) || !isPlain(cell))) report.different++;
      else if (wrong.length || unformatted.length || header) report.notApplied++;
      else report.verified++;
    }
    return report;
  });
}
