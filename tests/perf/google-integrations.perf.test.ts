/**
 * Google integrations benchmark (#174 performance programme, #5 Session 03):
 * Google Drive delivery verification, the Master Register gate, CRM sync to
 * Google Sheets, multi-project Drive polling and local storage, measured on the
 * real DriveClient and SheetsClient (behind the production read ports of
 * src/research/verification/drivePorts.ts for research), deliveryReceipt,
 * registerGate, CrmSyncEngine and IndexedDB/CRM stores, with fake fetch and synthetic ids only.
 *
 * SYNTHETIC, Linux container, FAKE FETCH, MODELLED latency. Every request is
 * answered by an in-memory fake; nothing reaches Google. "modelledSerialMs" is
 * the request mix times the fixed LATENCY table below; "modelledWallMs" (d) is
 * measured with real sleeps scaled by SLEEP_SCALE. Storage times (e) are
 * fake-indexeddb / in-memory chrome.storage in Node: relative only. None of
 * these numbers is a live or Apple Silicon measurement.
 *
 * `npm run bench:google`; BENCH_OUT=<file.json> writes the raw results in the
 * `npm run perf:compare` format and BENCH_SHA=<sha> labels them.
 *
 * Gate (owner decision): request counts and rows read must stay at or below
 * ./budgets/google-integrations.json. Times are printed, never asserted.
 * Read-only toward Session 02 code: it is only called, never changed.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { IDBFactory } from 'fake-indexeddb';
import { afterAll, describe, expect, it } from 'vitest';
import { DriveClient, DOC_MIME, FOLDER_MIME } from '../../src/integrations/google-drive/DriveClient';
import { SheetsClient } from '../../src/integrations/google-sheets/SheetsClient';
import { GoogleAuth, type IdentityApi, type TokenStrategy } from '../../src/integrations/google-sheets/GoogleAuth';
import { verifyDelivery, type DeliveryReceipt, type VerifyDeliveryInput } from '../../src/research/orchestration/deliveryReceipt';
import { runRegisterGate } from '../../src/research/orchestration/registerGate';
import { CrmSyncEngine, type ContactProposal, type CrmJobRepo } from '../../src/crm/sync';
import { sheetsClientTransport } from '../../src/crm/transport';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { DEFAULT_SCHEMA } from '../../src/crm/schema';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { IndexedDbAuditLog } from '../../src/security/audit/AuditLog';
import { IndexedDbLoopRepository } from '../../src/research/loop/LoopRepository';
import { createDriveReadPort, createSheetsReadPort, createVerificationRun, type VerificationRun } from '../../src/research/verification/drivePorts';
import { baselineFolder } from '../../src/research/orchestration/deliveryReceipt';
import { ChangeTokenStore, planChangeCheck, type WatchedAssignment } from '../../src/research/verification/changeHints';
import { checkBudgets, formatBudgetReport, parseBudgets, type BenchRow } from './googleBudgets';

export const MODE = 'synthetic, Linux container, fake fetch, modelled latency';

/** Modelled latency per request kind (ms). Fixed so that runs compare; not measured on Google. */
const LATENCY = { driveMeta: 80, driveList: 150, driveExport: 250, driveChanges: 150, sheetsMeta: 100, sheetsValues: 150, sheetsGrid: 200, sheetsWrite: 250, sheetsFormat: 250 } as const;
/** Extra modelled ms per row returned by a values or grid read. */
const PER_ROW_MS = { sheetsValues: 0.1, sheetsGrid: 0.4 } as const;
/** Real sleep = modelled ms × SLEEP_SCALE; only scenario (d) sleeps, to measure concurrency. */
const SLEEP_SCALE = 0.05;

type Kind = keyof typeof LATENCY;

/* ------------------------------------------------------------------ */
/* Counters                                                            */
/* ------------------------------------------------------------------ */

interface Counter {
  byKind: Partial<Record<Kind, number>>;
  modelledMs: number;
  tokenFetches: number;
  /** chrome.storage reads made by the real GoogleAuth to serve those tokens (#174 Google perf PR-1). */
  tokenReads: number;
  gridRowsRead: number;
  gridSpans: number[];
  valueRowsRead: number;
  cellsWritten: number;
}
const newCounter = (): Counter => ({ byKind: {}, modelledMs: 0, tokenFetches: 0, tokenReads: 0, gridRowsRead: 0, gridSpans: [], valueRowsRead: 0, cellsWritten: 0 });
const total = (c: Pick<Counter, 'byKind'>) => Object.values(c.byKind).reduce((a, b) => a + (b ?? 0), 0);
const snapshot = (c: Counter): Counter => ({ ...c, byKind: { ...c.byKind }, gridSpans: [...c.gridSpans] });
/** after − before, for counters shared by consecutive phases (CRM preview, then run). */
function since(before: Counter, after: Counter): Counter {
  const byKind: Partial<Record<Kind, number>> = {};
  for (const [k, v] of Object.entries(after.byKind) as [Kind, number][]) {
    const d = v - (before.byKind[k] ?? 0);
    if (d) byKind[k] = d;
  }
  return {
    byKind,
    modelledMs: after.modelledMs - before.modelledMs,
    tokenFetches: after.tokenFetches - before.tokenFetches,
    tokenReads: after.tokenReads - before.tokenReads,
    gridRowsRead: after.gridRowsRead - before.gridRowsRead,
    gridSpans: after.gridSpans.slice(before.gridSpans.length),
    valueRowsRead: after.valueRowsRead - before.valueRowsRead,
    cellsWritten: after.cellsWritten - before.cellsWritten,
  };
}
function count(c: Counter, kind: Kind, extraMs = 0) {
  c.byKind[kind] = (c.byKind[kind] ?? 0) + 1;
  c.modelledMs += LATENCY[kind] + extraMs;
}

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * The real GoogleAuth (one per counter, as the background worker has one), with a
 * synthetic token strategy and in-memory storage areas that count their reads:
 * `tokenReads` is how often serving a token touched chrome.storage.
 */
const auths = new WeakMap<Counter, GoogleAuth>();
function countedArea(c: Counter) {
  const data: Record<string, unknown> = {};
  return {
    get: async (key: string) => {
      c.tokenReads++;
      return key in data ? { [key]: data[key] } : {};
    },
    set: async (items: Record<string, unknown>) => void Object.assign(data, items),
    remove: async (key: string) => void delete data[key],
  };
}
const syntheticStrategy: TokenStrategy = {
  method: 'test',
  acquire: async (scopes) => ({ token: 'synthetic-token', expiresAt: Date.now() + 3_600_000, scopes }),
  invalidate: async () => undefined,
};
const noIdentity = { getRedirectURL: () => 'https://example.test/' } as unknown as IdentityApi;
function tokenSource(c: Counter) {
  let auth = auths.get(c);
  if (!auth) auths.set(c, (auth = new GoogleAuth({ identity: noIdentity, session: countedArea(c), local: countedArea(c), strategy: syntheticStrategy })));
  const a = auth;
  return {
    getToken: (scopes: string[], interactive?: boolean) => {
      c.tokenFetches++;
      return a.getToken(scopes, interactive);
    },
    invalidate: (token: string) => a.invalidate(token),
  };
}

/* ------------------------------------------------------------------ */
/* Fake Drive v3 (files.get, files.list, files.export)                */
/* ------------------------------------------------------------------ */

interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  modifiedTime: string;
  version: string;
  text?: string;
  trashed?: boolean;
}
const meta = ({ text: _t, ...f }: FakeFile) => f;

class FakeDrive {
  readonly files = new Map<string, FakeFile>();
  /** Requests in flight now / at most (#174 Google perf PR-2: the Drive lane allows 6). */
  inFlight = 0;
  maxInFlight = 0;
  /** The user-wide changes feed (#174 hint): one entry per add; tokens are positions. */
  readonly changeLog: string[] = [];
  add(f: FakeFile) {
    this.files.set(f.id, f);
    this.changeLog.push(f.id);
  }
  fetch(c: Counter, realSleep = false) {
    return async (url: string): Promise<Response> => {
      this.inFlight++;
      this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
      try {
        return await this.answer(c, url, realSleep);
      } finally {
        this.inFlight--;
      }
    };
  }
  private async answer(c: Counter, url: string, realSleep: boolean): Promise<Response> {
    {
      const u = new URL(url);
      const path = u.pathname;
      let kind: Kind;
      let res: Response;
      if (path.endsWith('/changes/startPageToken') || path.endsWith('/changes')) {
        // changes.getStartPageToken / changes.list (one page of up to pageSize changes).
        kind = 'driveChanges';
        const from = Number(/^SyntheticToken-(\d+)$/.exec(u.searchParams.get('pageToken') ?? '')?.[1] ?? this.changeLog.length);
        const size = Number(u.searchParams.get('pageSize') ?? 100);
        const ids = path.endsWith('/startPageToken') ? [] : this.changeLog.slice(from, from + size);
        const end = from + ids.length;
        const changes = ids.map((id) => ({ changeType: 'file', fileId: id, removed: false, file: meta(this.files.get(id)!) }));
        res = path.endsWith('/startPageToken')
          ? json({ startPageToken: `SyntheticToken-${this.changeLog.length}` })
          : json({ changes, ...(end < this.changeLog.length ? { nextPageToken: `SyntheticToken-${end}` } : { newStartPageToken: `SyntheticToken-${end}` }) });
      } else if (path.endsWith('/export') || u.searchParams.get('alt') === 'media') {
        kind = 'driveExport';
        res = new Response(this.files.get(decodeURIComponent(path.split('/')[4] ?? ''))?.text ?? '', { status: 200 });
      } else if (/\/files\/[^/]+$/.test(path)) {
        kind = 'driveMeta';
        const f = this.files.get(decodeURIComponent(path.split('/').pop() ?? ''));
        res = f ? json(meta(f)) : json({ error: { message: 'not found' } }, 404);
      } else {
        kind = 'driveList';
        const q = u.searchParams.get('q') ?? '';
        const parent = /'([^']+)' in parents/.exec(q)?.[1];
        const after = /modifiedTime > '([^']+)'/.exec(q)?.[1];
        const out = [...this.files.values()].filter((f) => parent && f.parents.includes(parent) && !f.trashed && (!after || f.modifiedTime > after)).map(meta);
        // Pages as Drive does: pageSize files per page (default 100, at most 1,000), then nextPageToken.
        const size = Math.min(1000, Number(u.searchParams.get('pageSize') ?? 100) || 100);
        const from = Number(u.searchParams.get('pageToken') ?? 0);
        const page = out.slice(from, from + size);
        res = json({ files: page, ...(from + size < out.length && { nextPageToken: String(from + size) }) });
      }
      count(c, kind);
      if (realSleep) await sleep(LATENCY[kind] * SLEEP_SCALE);
      return res;
    }
  }
}
/**
 * The production read port (#199 drivePorts) over the real DriveClient, as the loop engine wires it.
 * `run`: one verification pass (#174 Google perf PR-2): parent-folder metadata reused within it, never the verified file.
 */
const driveClient = (d: FakeDrive, c: Counter, realSleep = false, run?: VerificationRun) =>
  createDriveReadPort(new DriveClient(tokenSource(c), d.fetch(c, realSleep), { drive: 'https://drive.example.test/drive/v3', upload: 'https://drive.example.test/upload' }, { sleep: async () => undefined }), run ? { run } : {});

/* ------------------------------------------------------------------ */
/* Fake Sheets v4 (values.get, spreadsheets.get, batchUpdate)          */
/* ------------------------------------------------------------------ */

const colNum = (s: string) => [...s].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const A1 = /!([A-Z]+)(\d+):([A-Z]+)(\d+)$/;

class FakeSheet {
  constructor(
    readonly rows: string[][],
    readonly title = 'Contacts',
    readonly sheetId = 7,
  ) {}
  fetch(c: Counter) {
    return async (url: string, init?: RequestInit): Promise<Response> => {
      const u = new URL(url);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && u.pathname.endsWith('values:batchUpdate')) {
        const body = JSON.parse(String(init?.body)) as { data: { range: string; values: string[][] }[] };
        for (const d of body.data) {
          const m = /!([A-Z]+)(\d+)$/.exec(d.range);
          if (!m) throw new Error(`fake sheet: unexpected write range ${d.range}`);
          const r = Number(m[2]) - 1;
          while (this.rows.length <= r) this.rows.push([]);
          (this.rows[r] as string[])[colNum(m[1] ?? 'A') - 1] = d.values[0]?.[0] ?? '';
          c.cellsWritten++;
        }
        count(c, 'sheetsWrite');
        return json({ totalUpdatedCells: body.data.length });
      }
      if (method === 'POST') {
        count(c, 'sheetsFormat');
        return json({});
      }
      if (u.pathname.includes('/values/')) {
        const m = A1.exec(decodeURIComponent(u.pathname.split('/values/')[1] ?? ''));
        if (!m) throw new Error('fake sheet: unexpected values range');
        const vals = this.rows.slice(Number(m[2]) - 1, Number(m[4]));
        c.valueRowsRead += vals.length;
        count(c, 'sheetsValues', vals.length * PER_ROW_MS.sheetsValues);
        return json({ values: vals });
      }
      if (u.searchParams.get('includeGridData') === 'true') {
        // One or more `ranges` of this worksheet (CRM row-level reads send several): one `data` entry each.
        let rowsRead = 0;
        const data = u.searchParams.getAll('ranges').map((range) => {
          const m = A1.exec(range);
          if (!m) throw new Error('fake sheet: unexpected grid range');
          const from = Number(m[2]) - 1;
          const to = Number(m[4]);
          const lastCol = colNum(m[3] ?? 'A');
          rowsRead += to - from;
          c.gridSpans.push(to - from);
          return { startRow: from, rowData: this.rows.slice(from, to).map((r) => ({ values: Array.from({ length: lastCol }, (_, i) => ({ formattedValue: r[i] ?? '' })) })) };
        });
        c.gridRowsRead += rowsRead;
        count(c, 'sheetsGrid', rowsRead * PER_ROW_MS.sheetsGrid);
        return json({ sheets: [{ properties: { sheetId: this.sheetId, title: this.title, gridProperties: { rowCount: Math.max(1000, this.rows.length + 10), columnCount: 26 } }, data }] });
      }
      count(c, 'sheetsMeta');
      return json({
        spreadsheetId: 'SyntheticSheet0000',
        properties: { title: 'Synthetic' },
        sheets: [{ properties: { sheetId: this.sheetId, title: this.title, index: 0, gridProperties: { rowCount: Math.max(1000, this.rows.length + 10), columnCount: 26 } } }],
      });
    };
  }
}
const sheetsClient = (s: FakeSheet, c: Counter) =>
  new SheetsClient(tokenSource(c), s.fetch(c), { sheets: 'https://sheets.example.test/v4', drive: 'https://drive.example.test/drive/v3' }, { sleep: async () => undefined, retries: 0, writeRetries: 0 });

/* ------------------------------------------------------------------ */
/* Fixtures (synthetic ids only)                                       */
/* ------------------------------------------------------------------ */

const T0 = Date.parse('2026-06-01T00:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const docText = (marker: string, evidence: string[]) => `# Report ${marker}\n\n## Summary\n${'Synthetic findings text. '.repeat(20)}\n\n## Evidence\n${evidence.join('\n')}\n`;
const folder = (id: string, parent: string): FakeFile => ({ id, name: id, mimeType: FOLDER_MIME, parents: [parent], modifiedTime: iso(T0 - 1e9), version: '1' });

interface Delivery {
  assignmentId: string;
  fileId: string;
  evidenceIds: string[];
}
const ids = (p: string) => ({ root: `SyntheticRoot-${p}-0000`, lvl1: `SyntheticLvl1-${p}-0000`, lvl2: `SyntheticLvl2-${p}-0000` });

/** Project p: authorized root → level 1 → level 2, n delivered files in level 2 (3-level tree). */
function buildTree(d: FakeDrive, p: string, n: number): Delivery[] {
  const f = ids(p);
  d.add(folder(f.root, 'SyntheticTop0000'));
  d.add(folder(f.lvl1, f.root));
  d.add(folder(f.lvl2, f.lvl1));
  return Array.from({ length: n }, (_, i) => {
    const assignmentId = `ASG-${p}-${String(i).padStart(3, '0')}`;
    const evidenceIds = [`EV-${p}-${i}-a`, `EV-${p}-${i}-b`];
    const fileId = `SyntheticFile-${p}-${String(i).padStart(4, '0')}`;
    d.add({ id: fileId, name: `${assignmentId}.md`, mimeType: DOC_MIME, parents: [f.lvl2], modifiedTime: iso(T0 + 60_000), version: '5', text: docText(assignmentId, evidenceIds) });
    return { assignmentId, fileId, evidenceIds };
  });
}

/** reported: the researcher reported the fileId (ancestry walk to the root); otherwise the folder is searched. */
function verifyInput(p: string, a: Delivery, folderId: string, reported: boolean): VerifyDeliveryInput {
  return {
    projectId: `P-${p}`,
    waveId: 'W1',
    assignment: { assignmentId: a.assignmentId, agentId: 'R1', expectedFile: `${a.assignmentId}.md`, driveFolderId: folderId, evidenceIds: a.evidenceIds },
    ...(reported && { report: { assignmentId: a.assignmentId, status: 'published' as const, fileId: a.fileId, evidenceIds: a.evidenceIds } }),
    dispatchedAt: T0,
    baseline: { folderIds: [folderId], takenAt: T0, files: {}, truncated: false },
    authorizedFolderIds: [folderId],
    receipts: [],
    now: () => T0 + 120_000,
  };
}

/* ------------------------------------------------------------------ */
/* Results                                                             */
/* ------------------------------------------------------------------ */

const rows: BenchRow[] = [];
function googleRow(scenario: string, c: Counter, extra: Record<string, unknown> = {}): BenchRow {
  const row: BenchRow = { scenario, requests: total(c), byKind: { ...c.byKind }, tokenFetches: c.tokenFetches, tokenReads: c.tokenReads, modelledSerialMs: Math.round(c.modelledMs), ...extra };
  rows.push(row);
  return row;
}
async function timeIt(n: number, f: () => Promise<unknown>) {
  const s: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await f();
    s.push(performance.now() - t);
  }
  s.sort((a, b) => a - b);
  return { p50Ms: +(s[Math.floor(n / 2)] ?? 0).toFixed(2), p95Ms: +(s[Math.floor(n * 0.95)] ?? 0).toFixed(2), samples: n };
}

describe(`Google integrations benchmark (${MODE})`, () => {
  it('(a) Drive verification of 1 and 20 reported deliveries in a 3-level tree', async () => {
    for (const n of [1, 20]) {
      for (const reported of [true, false]) {
        const d = new FakeDrive();
        const deliveries = buildTree(d, 'a', n);
        const c = newCounter();
        const dc = driveClient(d, c);
        // Reported id: the authorized folder is the root, two folders above the file. Folder search: the file's own folder.
        const folderId = reported ? ids('a').root : ids('a').lvl2;
        let verified = 0;
        for (const x of deliveries) if ((await verifyDelivery(dc, verifyInput('a', x, folderId, reported))).status === 'verified') verified++;
        expect(verified).toBe(n);
        googleRow(`a.verify.${n}.${reported ? 'reportedId' : 'folderSearch'}`, c, { deliveries: n, verified, requestsPerDelivery: total(c) / n });
      }
    }
  });

  it('(a3) 20 reported deliveries verified in one verification run (per-run parent-folder memo, #174 Google perf PR-2)', async () => {
    const d = new FakeDrive();
    const deliveries = buildTree(d, 'a3', 20);
    const c = newCounter();
    const run = createVerificationRun();
    const dc = driveClient(d, c, false, run);
    let verified = 0;
    for (const x of deliveries) if ((await verifyDelivery(dc, verifyInput('a3', x, ids('a3').root, true))).status === 'verified') verified++;
    expect(verified).toBe(20);
    // Owner rule: the verified file is never cached. Its metadata is read twice (before and after the content) and its content once, every time.
    expect(c.byKind.driveExport).toBe(20);
    expect(run.folders.size).toBe(2);
    googleRow('a.verify.20.reportedId.runMemo', c, { deliveries: 20, verified, requestsPerDelivery: total(c) / 20, memoHits: run.stats.hits });
  });

  it('(a2) 20 reported deliveries in one tree verified concurrently (identical folder reads in flight are shared)', async () => {
    const d = new FakeDrive();
    const deliveries = buildTree(d, 'a2', 20);
    const c = newCounter();
    // No sleeps: the fake answers in microtasks, so the overlap (and the count) is deterministic.
    const dc = driveClient(d, c);
    const all = await Promise.all(deliveries.map((x) => verifyDelivery(dc, verifyInput('a2', x, ids('a2').root, true))));
    expect(all.every((r) => r.status === 'verified')).toBe(true);
    // The content of every file is still read by its own request (owner rule: never shared).
    expect(c.byKind.driveExport).toBe(20);
    googleRow('a.verify.20.reportedId.concurrent', c, { deliveries: 20, verified: all.length, requestsPerDelivery: total(c) / 20 });

    // The same 20 checks as one verification run (#174 Google perf PR-2): folder metadata is also reused once it has arrived.
    const c2 = newCounter();
    const run = createVerificationRun();
    const dc2 = driveClient(d, c2, false, run);
    const all2 = await Promise.all(deliveries.map((x) => verifyDelivery(dc2, verifyInput('a2', x, ids('a2').root, true))));
    expect(all2.every((r) => r.status === 'verified')).toBe(true);
    expect(c2.byKind.driveExport).toBe(20);
    googleRow('a.verify.20.reportedId.concurrent.runMemo', c2, { deliveries: 20, verified: all2.length, requestsPerDelivery: total(c2) / 20, memoHits: run.stats.hits });
  });

  it('(b) Master Register gate on a 500-row register (20 receipts, 100 library rows)', async () => {
    const d = new FakeDrive();
    const deliveries = buildTree(d, 'b', 20);
    const setup = driveClient(d, newCounter());
    const receipts: DeliveryReceipt[] = [];
    for (const x of deliveries) {
      const r = await verifyDelivery(setup, verifyInput('b', x, ids('b').root, true));
      if (r.status === 'verified') receipts.push(r.receipt);
    }
    expect(receipts).toHaveLength(20);
    const library = 'SyntheticLibrary0000';
    d.add(folder(library, 'SyntheticTop0000'));
    const register: string[][] = [['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at', 'project_id']];
    for (const r of receipts) for (const ev of r.evidenceIds) register.push([ev, r.assignmentId, 'W1', r.fileId, 'integrated', iso(T0 + 600_000), 'P-b']);
    for (let k = 0; register.length < 501; k++) {
      const fileId = `SyntheticHist-${String(k).padStart(5, '0')}`;
      const isLibrary = k < 100;
      if (isLibrary) d.add({ id: fileId, name: `h${k}`, mimeType: DOC_MIME, parents: [library], modifiedTime: iso(T0 - 1e8), version: '2' });
      register.push([`EV-old-${k}`, `ASG-old-${k}`, 'W0', fileId, isLibrary ? 'library' : 'integrated', iso(T0 - 1e8), 'P-b']);
    }
    const sheet = new FakeSheet(register, 'Register');
    for (const [libraryFolderIds, withRun] of [[[library], false], [[], false], [[library], true]] as const) {
      const c = newCounter();
      const gate = await runRegisterGate({
        projectId: 'P-b',
        waveId: 'W1',
        receipts,
        requireContentVerification: true,
        drive: { registerSpreadsheetId: 'SyntheticRegister0000', registerRange: 'Register!A1:G501', libraryFolderIds: [...libraryFolderIds] },
        sheets: createSheetsReadPort(sheetsClient(sheet, c)),
        drivePort: driveClient(d, c, false, withRun ? createVerificationRun() : undefined),
      });
      expect(gate.open).toBe(true);
      googleRow(`b.registerGate.500rows${libraryFolderIds.length ? '' : '.noLibraryFolders'}${withRun ? '.runMemo' : ''}`, c, { registerRows: 500, receipts: receipts.length, libraryRowsInRegister: 100, valueRowsRead: c.valueRowsRead });
    }
  });

  it('(c) CRM sync of 50 and 500 rows, 10% changed', async () => {
    for (const n of [50, 500]) {
      const cols = Object.values(DEFAULT_SCHEMA.columns);
      const lastVerified = cols.indexOf('Last verified');
      const sheetRows: string[][] = [cols];
      for (let i = 0; i < n; i++) {
        const r = cols.map(() => '');
        r[0] = `CRM-${i}`;
        r[2] = `Synthetic Person ${i}`;
        r[3] = 'Example Co';
        r[lastVerified] = '2026-01-01';
        sheetRows.push(r);
      }
      const sheet = new FakeSheet(sheetRows);
      const c = newCounter();
      const store = new CrmStore(memoryArea());
      let storeSaves = 0;
      const repo: CrmJobRepo = {
        getJob: (id) => store.getJob(id),
        putJob: async (j) => {
          storeSaves++;
          await store.putJob(j);
        },
        getOwned: () => store.getOwned(),
        putOwned: (l) => store.putOwned(l),
      };
      let id = 0;
      const sheetRef = { spreadsheetId: 'SyntheticCrm0000', sheetId: 7 };
      const engine = new CrmSyncEngine({ repo, transport: sheetsClientTransport(sheetsClient(sheet, c), { ...sheetRef, sheetTitle: 'Contacts' }), now: () => T0, newId: () => `id${id++}`, batchRows: 25, sheet: sheetRef });
      // Every 10th contact, spread over the sheet, has a new "Last verified" value.
      const proposals: ContactProposal[] = Array.from({ length: n }, (_, i) => ({ contactId: `crm:crm-${i}`, keys: [`crm:crm-${i}`], values: { lastVerified: i % 10 === 0 ? '2026-06-01' : '2026-01-01' } }));
      const job = await engine.preview(DEFAULT_SCHEMA, proposals);
      const preview = snapshot(c);
      googleRow(`c.crmSync.${n}rows.preview`, preview, { sheetRows: n, changedRows: job.plans.length, gridRowsRead: preview.gridRowsRead });
      const approvals = job.plans.flatMap((p) => p.changes.filter((x) => x.kind !== 'unchanged').map((x) => ({ contactId: p.contactId, key: x.key, approved: true, allowOverwrite: true })));
      await engine.approve(job.id, approvals, { formatting: false });
      const savesBeforeRun = storeSaves;
      const done = await engine.run(job.id);
      const run = since(preview, c);
      const verified = done.results.filter((r) => r.result === 'verified').length;
      expect(verified).toBe(n / 10);
      expect(run.cellsWritten).toBe(n / 10);
      googleRow(`c.crmSync.${n}rows.run`, run, {
        changedRows: job.plans.length,
        verified,
        cellsWritten: run.cellsWritten,
        gridRowsRead: run.gridRowsRead,
        readbackSpans: run.gridSpans.join(','),
        storeSavesTotal: storeSaves,
        storeSavesDuringRun: storeSaves - savesBeforeRun,
      });
    }
  });

  it('(d) 3 projects × 16 researchers polling listFolder: nothing delivered, all delivered', async () => {
    const d = new FakeDrive();
    const PROJECTS = 3;
    const RESEARCHERS = 16;
    const OLD_FILES = 30;
    const plan: { p: string; folderId: string; a: Delivery }[] = [];
    for (let p = 0; p < PROJECTS; p++) {
      const root = `SyntheticRoot-d${p}-0000`;
      d.add(folder(root, 'SyntheticTop0000'));
      for (let r = 0; r < RESEARCHERS; r++) {
        const folderId = `SyntheticSub-d${p}-r${r}-0000`;
        d.add(folder(folderId, root));
        for (let k = 0; k < OLD_FILES; k++) d.add({ id: `SyntheticOld-d${p}-${r}-${k}-0000`, name: `old ${k}`, mimeType: DOC_MIME, parents: [folderId], modifiedTime: iso(T0 - 1e8), version: '1' });
        const assignmentId = `ASG-d${p}-${r}`;
        plan.push({ p: `d${p}`, folderId, a: { assignmentId, fileId: `SyntheticFile-d${p}-${r}-0000`, evidenceIds: [`EV-d${p}-${r}`] } });
      }
    }
    // Today's shape: projects in parallel, researchers within a project in sequence.
    const tick = async (scenario: string, expected: 'missing' | 'verified') => {
      const c = newCounter();
      const dc = driveClient(d, c, true);
      const statuses: Record<string, number> = {};
      const t = performance.now();
      await Promise.all(
        Array.from({ length: PROJECTS }, async (_, p) => {
          for (const x of plan.filter((y) => y.p === `d${p}`)) {
            const r = await verifyDelivery(dc, verifyInput(x.p, x.a, x.folderId, false));
            statuses[r.status] = (statuses[r.status] ?? 0) + 1;
          }
        }),
      );
      const wall = (performance.now() - t) / SLEEP_SCALE;
      expect(statuses).toEqual({ [expected]: PROJECTS * RESEARCHERS });
      googleRow(scenario, c, { researchers: PROJECTS * RESEARCHERS, statuses, modelledWallMs: Math.round(wall), requestsPerMinuteAt5sPoll: Math.round((total(c) * 60_000) / Math.max(5_000, wall)) });
    };
    await tick('d.poll.nothingDelivered', 'missing');
    for (const x of plan) d.add({ id: x.a.fileId, name: `${x.a.assignmentId}.md`, mimeType: DOC_MIME, parents: [x.folderId], modifiedTime: iso(T0 + 60_000), version: '3', text: docText(x.a.assignmentId, x.a.evidenceIds) });
    await tick('d.poll.allDelivered', 'verified');
    // The same 48 checks in one unbounded Promise.all: no concurrency limit exists today.
    // #174 Google perf PR-2: the Drive lane of the request scheduler keeps at most 6 of them in flight (owner decision).
    const c = newCounter();
    const dc = driveClient(d, c, true);
    d.maxInFlight = 0;
    const t = performance.now();
    const all = await Promise.all(plan.map((x) => verifyDelivery(dc, verifyInput(x.p, x.a, x.folderId, false))));
    expect(all.every((r) => r.status === 'verified')).toBe(true);
    expect(d.maxInFlight).toBeLessThanOrEqual(6);
    googleRow('d.poll.allDelivered.unboundedParallel', c, { researchers: PROJECTS * RESEARCHERS, modelledWallMs: Math.round((performance.now() - t) / SLEEP_SCALE), checksStartedAtOnce: PROJECTS * RESEARCHERS, maxInFlight: d.maxInFlight });
  });

  it('(f) Drive discovery: baseline listing of a folder holding 900 files (#174 Google perf PR-2)', async () => {
    const d = new FakeDrive();
    const folderId = 'SyntheticCrowded-f-0000';
    d.add(folder(folderId, 'SyntheticTop0000'));
    for (let k = 0; k < 900; k++) d.add({ id: `SyntheticOld-f-${k}-0000`, name: `old ${k}`, mimeType: DOC_MIME, parents: [folderId], modifiedTime: iso(T0 - 1e8), version: '1' });
    // Production port: DRIVE_DISCOVERY_PAGE_SIZE (1,000). The pageSize100 row is the same listing at the previous page size (base of this PR).
    for (const pageSize of [undefined, 100]) {
      const c = newCounter();
      const port = pageSize ? createDriveReadPort(new DriveClient(tokenSource(c), d.fetch(c), { drive: 'https://drive.example.test/drive/v3', upload: 'https://drive.example.test/upload' }, { sleep: async () => undefined }), { listLimits: { pageSize } }) : driveClient(d, c);
      const b = await baselineFolder(port, [folderId], T0);
      expect(b.ok).toBe(true);
      if (b.ok) {
        expect(Object.keys(b.baseline.files)).toHaveLength(900);
        expect(b.baseline.truncated).toBe(false);
      }
      googleRow(`f.discovery.baseline.900files${pageSize ? `.pageSize${pageSize}` : ''}`, c, { filesListed: 900 });
    }
  });

  it('(d2) the same 3 × 16 poll with the Drive changes feed as a hint (full listing every 5th check)', async () => {
    const d = new FakeDrive();
    const PROJECTS = 3;
    const RESEARCHERS = 16;
    const plan: { p: string; folderId: string; a: Delivery }[] = [];
    const watched = new Map<string, WatchedAssignment[]>();
    for (let p = 0; p < PROJECTS; p++) {
      const root = `SyntheticRoot-e${p}-0000`;
      d.add(folder(root, 'SyntheticTop0000'));
      for (let r = 0; r < RESEARCHERS; r++) {
        const folderId = `SyntheticSub-e${p}-r${r}-0000`;
        d.add(folder(folderId, root));
        for (let k = 0; k < 30; k++) d.add({ id: `SyntheticOld-e${p}-${r}-${k}-0000`, name: `old ${k}`, mimeType: DOC_MIME, parents: [folderId], modifiedTime: iso(T0 - 1e8), version: '1' });
        const assignmentId = `ASG-e${p}-${r}`;
        plan.push({ p: `e${p}`, folderId, a: { assignmentId, fileId: `SyntheticFile-e${p}-${r}-0000`, evidenceIds: [`EV-e${p}-${r}`] } });
        watched.set(`e${p}`, [...(watched.get(`e${p}`) ?? []), { assignmentId, folderIds: [folderId] }]);
      }
    }
    // One port and one token store for the whole run, as the background keeps them; tokens are per project.
    const store = new ChangeTokenStore(memoryArea());
    const c = newCounter();
    const dc = driveClient(d, c);
    const tick = async (): Promise<{ modes: string[]; statuses: Record<string, number> }> => {
      const modes: string[] = [];
      const statuses: Record<string, number> = {};
      // Projects one after another here, so that DriveClient's in-flight GET sharing (identical feed reads of
      // projects checked at the same moment) does not lower the count: these are the hint's own numbers.
      for (let p = 0; p < PROJECTS; p++) {
        const pid = `e${p}`;
        const hint = await planChangeCheck({ projectId: pid, accountId: 'SyntheticAccount0000', assignments: watched.get(pid)! }, { port: dc, store });
        modes.push(hint.mode);
        // The hint only chooses what to check: each named assignment still goes through the unchanged verifyDelivery.
        for (const x of plan.filter((y) => y.p === pid && hint.assignmentIds.includes(y.a.assignmentId))) {
          const r = await verifyDelivery(dc, verifyInput(x.p, x.a, x.folderId, false));
          statuses[r.status] = (statuses[r.status] ?? 0) + 1;
        }
        await hint.commit();
      }
      return { modes, statuses };
    };
    const measure = async (scenario: string, expectMode: string, expectStatuses: Record<string, number>, extra: Record<string, unknown> = {}) => {
      const before = snapshot(c);
      const r = await tick();
      expect(new Set(r.modes)).toEqual(new Set([expectMode]));
      expect(r.statuses).toEqual(expectStatuses);
      return googleRow(scenario, since(before, c), { researchers: PROJECTS * RESEARCHERS, statuses: r.statuses, ...extra });
    };
    // Check 1: no token yet, full listing (3 start tokens + 48 listings), all missing.
    const full = await measure('d2.changes.firstFullTick', 'full', { missing: PROJECTS * RESEARCHERS });
    // Checks 2-5: hint ticks. Idle: one changes.list per project and nothing else.
    const idle = await measure('d2.changes.idleHintTick', 'hint', {});
    // One researcher delivers: only that assignment is verified (list, meta, export) in a hint tick.
    const x = plan[5]!;
    d.add({ id: x.a.fileId, name: `${x.a.assignmentId}.md`, mimeType: DOC_MIME, parents: [x.folderId], modifiedTime: iso(T0 + 60_000), version: '3', text: docText(x.a.assignmentId, x.a.evidenceIds) });
    await measure('d2.changes.oneDeliveryHintTick', 'hint', { verified: 1 });
    await measure('d2.changes.idleHintTick.2', 'hint', {});
    // Check 5 is still a hint; check 6 is the owner's full listing (every 5th check).
    await measure('d2.changes.idleHintTick.3', 'hint', {});
    await measure('d2.changes.everyFifthFullTick', 'full', { missing: PROJECTS * RESEARCHERS - 1, verified: 1 });
    // Steady state over a 5-check cycle while idle: 1 full + 4 hint ticks, versus 5 × 48 listings without the feed.
    expect(full.requests).toBe(PROJECTS * (1 + RESEARCHERS));
    expect(idle.requests).toBe(PROJECTS);
    const kinds = (r: BenchRow) => r.byKind as Partial<Record<Kind, number>>;
    const cycleKinds: Partial<Record<Kind, number>> = {};
    for (const [k, v] of [...Object.entries(kinds(full)), ...Object.entries(kinds(idle)).map(([k2, v2]) => [k2, 4 * (v2 ?? 0)] as const)]) cycleKinds[k as Kind] = (cycleKinds[k as Kind] ?? 0) + (v ?? 0);
    rows.push({ scenario: 'd2.changes.idleFiveCheckCycle', requests: Number(full.requests) + 4 * Number(idle.requests), byKind: cycleKinds, withoutFeedRequests: 5 * PROJECTS * RESEARCHERS });
  });

  it('(e) storage: audit recent(100) at 10k, CRM putJob at 10k captures, loop addEvent at 2k events', async () => {
    const db = await openDatabase('google-bench', new IDBFactory());
    const audit = new IndexedDbAuditLog(async () => db, 10_000);
    const entry = (i: number) => ({ timestamp: T0 + i, executionId: `x${i % 50}`, initiator: 'user' as const, actionType: 'click' as const, action: { type: 'click' as const }, risk: 'low' as const, outcome: 'success' as const });
    {
      const tx = db.transaction('audit', 'readwrite');
      for (let i = 0; i < 10_000; i++) tx.objectStore('audit').add(entry(i));
      await new Promise((r) => (tx.oncomplete = r));
    }
    const recent = await audit.recent(100);
    expect(recent).toHaveLength(100);
    rows.push({ scenario: 'e.storage.auditRecent100of10k', ...(await timeIt(30, () => audit.recent(100))) });
    rows.push({ scenario: 'e.storage.auditAppendAtCap', ...(await timeIt(30, () => audit.append(entry(99_999) as never))) });

    const loop = new IndexedDbLoopRepository(async () => db);
    {
      const tx = db.transaction('loopEvents', 'readwrite');
      for (let i = 0; i < 2_000; i++) tx.objectStore('loopEvents').put({ id: `e${i}`, projectId: 'P1', at: T0 + i, level: 'info', message: 'synthetic event' });
      await new Promise((r) => (tx.oncomplete = r));
    }
    let ev = 0;
    rows.push({ scenario: 'e.storage.loopAddEventAt2kEvents', ...(await timeIt(30, () => loop.addEvent({ id: `n${ev++}`, projectId: 'P1', at: T0 + 10_000 + ev, level: 'info', message: 'synthetic' } as never))) });

    // CRM: one chrome.storage.local blob (in-memory area here) holding 10k synthetic captures.
    const area = memoryArea();
    const store = new CrmStore(area);
    const state = await store.load();
    state.captures = Array.from({ length: 10_000 }, (_, i) => ({ contactId: `crm:crm-${i}`, fields: { name: `Synthetic ${i}`, company: 'Example Co' }, provenance: {}, capturedAt: T0, expiresAt: T0 + 1e10 }) as never);
    await store.save(state);
    const blobBytes = JSON.stringify(area.data).length;
    rows.push({
      scenario: 'e.storage.crmPutJobAt10kCaptures',
      blobBytes,
      ...(await timeIt(20, () => store.putJob({ id: 'j', createdAt: T0, updatedAt: T0, status: 'ready', plans: [], results: [], intents: [], approvals: [], issues: [], duplicates: [], cursor: 0 } as never))),
    });
    rows.push({ scenario: 'e.storage.crmColdLoadAt10kCaptures', blobBytes, ...(await timeIt(10, () => new CrmStore(area).load())) });
    rows.push({ scenario: 'e.storage.crmLookupByContactIdWarm', ...(await timeIt(200, async () => (await store.load()).captures.find((x) => x.contactId === 'crm:crm-9999'))) });
  });

  it('request counts and rows read stay within tests/perf/budgets/google-integrations.json (times are not gated)', () => {
    const budgets = parseBudgets(JSON.parse(readFileSync(new URL('./budgets/google-integrations.json', import.meta.url), 'utf8')));
    const report = checkBudgets(rows, budgets);
    console.log(formatBudgetReport(report));
    expect(report.unbudgeted).toEqual([]);
    expect(report.violations).toEqual([]);
  });
});

afterAll(() => {
  // Printed for the CI log: counts and modelled times side by side; times are informational only.
  for (const r of rows) {
    const t = ['modelledSerialMs', 'modelledWallMs', 'p50Ms', 'p95Ms'].filter((k) => typeof r[k] === 'number').map((k) => `${k}=${String(r[k])}`);
    console.log(`BENCH ${r.scenario}${typeof r.requests === 'number' ? ` requests=${r.requests}` : ''} ${t.join(' ')}`);
  }
  const env = { mode: MODE, node: process.version, platform: `${process.platform} ${process.arch}`, cpu: cpus()[0]?.model ?? 'unknown', cpus: cpus().length, sha: process.env.BENCH_SHA ?? 'unset', at: new Date().toISOString() };
  // perf:compare directions for metrics its defaults do not classify.
  const directions = {
    '(^|\\.)(statuses\\..+|verified|cellsWritten|deliveries|researchers|receipts|registerRows|sheetRows|changedRows|libraryRowsInRegister|samples|blobBytes|checksStartedAtOnce|filesListed|memoHits|readbackSpans)$': 'none',
    '(^|\\.)(byKind\\..+|tokenFetches|tokenReads|gridRowsRead|valueRowsRead|storeSaves.*|requestsPerDelivery|requestsPerMinuteAt5sPoll|maxInFlight)$': 'lower',
  };
  const out = { mode: MODE, env, assumptions: { latencyMs: LATENCY, perRowMs: PER_ROW_MS, sleepScale: SLEEP_SCALE }, directions, rows };
  if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, `${JSON.stringify(out, null, 2)}\n`);
});
