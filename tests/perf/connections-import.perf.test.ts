/**
 * Connections export import (#358) with 1,000 and 10,000 synthetic rows:
 * reading the file, matching it to the worksheet, and writing it through the
 * verified sync against an in-memory worksheet (no network, no latency).
 *
 * `npm run bench:connections`; BENCH_OUT=<file.json> writes the raw results.
 * Counts are asserted; timings and heap are reported only. Not a live measurement.
 */
import { IDBFactory } from 'fake-indexeddb';
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { afterAll, describe, expect, it } from 'vitest';
import { inspectExport, readExport } from '../../src/crm/connections/exportFile';
import { ConnectionsImport, JOB_ROWS } from '../../src/crm/connections/importer';
import { ConnectionsStore } from '../../src/crm/connections/importStore';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { HEADER, NOTES, exportFile, person } from '../integration/connectionsFixtures';
import { FakeSheet, HEADERS } from '../integration/crmFakes';

const SAMPLES = 5;
const CHUNK_BYTES = 65_536;
const results: Record<string, unknown>[] = [];
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const round = (n: number, d = 1) => Number(n.toFixed(d));

/** Of every 100 rows: 1 without a link, 1 with a broken quote, 2 repeated, 96 distinct contacts. */
function synthetic(rows: number): string {
  const line = (i: number) => {
    const k = i % 100;
    if (k === 97) return `No,Link${i},,,Example Company,Engineer,01 Dec 2026`;
    if (k === 98) return `"Broken${i},Quote,https://www.linkedin.com/in/broken-${i},,,,`;
    return person(k === 99 ? i - 50 : k === 96 ? i - 51 : i);
  };
  return `${NOTES}${HEADER}\r\n${Array.from({ length: rows }, (_, i) => line(i)).join('\r\n')}\r\n`;
}

async function setup() {
  const sheet = new FakeSheet([HEADERS]);
  const store = new ConnectionsStore({ factory: new IDBFactory() });
  let n = 0;
  const service = new CrmService({ store: new CrmStore(memoryArea()), imports: store, transport: () => sheet, newId: () => `id${++n}` });
  await service.configure({ sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' }, schema: { headerRow: 1, columns: { name: 'Name', profileUrl: 'LinkedIn', company: 'Company', role: 'Role', email: 'Business email', source: 'Source' } } });
  return { sheet, store, imports: new ConnectionsImport({ service, store, newId: () => `imp${++n}` }) };
}

async function check(imports: ConnectionsImport, text: string) {
  const file = exportFile(text, { chunk: CHUNK_BYTES });
  global.gc?.();
  const base = process.memoryUsage().heapUsed;
  let peak = 0;
  const t0 = performance.now();
  const ins = await inspectExport(file);
  const { id } = await imports.begin({ sourceDate: { date: '2026-12-01', origin: 'owner' }, basis: 'legitimate_interest', confirmed: true });
  let batch = 0;
  const stats = await readExport(file, ins, ins.mapping, async (rows) => {
    await imports.rows(id, batch++, rows);
    peak = Math.max(peak, process.memoryUsage().heapUsed - base);
  });
  const preview = imports.finish(id, stats.rows);
  const ms = performance.now() - t0;
  return { preview, ms, peak, chunks: stats.chunks, batches: batch, bytes: new TextEncoder().encode(text).length };
}

describe('connections import', () => {
  it.each([1_000, 10_000])('%i rows: every row has one disposition; a second import has nothing to write', async (rows) => {
    const text = synthetic(rows);
    const distinct = rows * 0.96;
    const s = await setup();
    const measure = async (scenario: string, expected: Record<string, number>) => {
      const runs = [];
      for (let i = 0; i < SAMPLES; i++) runs.push(await check(s.imports, text));
      for (const r of runs) {
        expect(r.preview.summary.counts).toEqual({ new: 0, update: 0, unchanged: 0, ambiguous: 0, excluded: 0, duplicate: rows * 0.02, rejected: rows * 0.02, ...expected });
        expect(r.chunks).toBe(Math.ceil(r.bytes / CHUNK_BYTES));
      }
      const ms = median(runs.map((r) => r.ms));
      results.push({ scenario, rows, samples: SAMPLES, msMedian: round(ms), msMin: round(Math.min(...runs.map((r) => r.ms))), msMax: round(Math.max(...runs.map((r) => r.ms))), rowsPerSec: Math.round(rows / (ms / 1000)), peakHeapGrowthMB: round(Math.max(...runs.map((r) => r.peak)) / 1e6), fileKB: Math.round(runs[0]!.bytes / 1000), chunks: runs[0]!.chunks, batches: runs[0]!.batches, rejected: rows * 0.02, duplicate: rows * 0.02 });
      return runs.at(-1)!.preview;
    };

    const preview = await measure('parse + reconcile, empty worksheet', { new: distinct });
    s.sheet.log.length = 0;
    const t0 = performance.now();
    await s.imports.approve(preview.id, { newRows: true, fills: false });
    await s.imports.settled();
    const ms = performance.now() - t0;
    expect((await s.imports.status())!.record).toMatchObject({ status: 'completed', results: { written: distinct } });
    expect(s.sheet.cells).toHaveLength(distinct + 1);
    const writes = s.sheet.log.filter((l) => l.startsWith('write')).length;
    expect(writes).toBe(Math.floor(distinct / JOB_ROWS) * (JOB_ROWS / 100) + Math.ceil((distinct % JOB_ROWS) / 100));
    results.push({ scenario: 'approved write, in-memory worksheet', rows: distinct, samples: 1, ms: round(ms), rowsPerSec: Math.round(distinct / (ms / 1000)), writes, reads: s.sheet.log.filter((l) => l.startsWith('read')).length });

    await measure('same file again, filled worksheet', { unchanged: distinct });
    expect(s.sheet.log.filter((l) => l.startsWith('write'))).toHaveLength(writes);
  });

  afterAll(() => {
    const out = { benchmark: 'connections-import', note: 'synthetic, in-memory worksheet and storage; not a live measurement', sha: process.env.BENCH_SHA ?? 'working tree', node: process.version, cpu: `${cpus()[0]?.model} x${cpus().length}`, results };
    console.log(JSON.stringify(out, null, 2));
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, `${JSON.stringify(out, null, 2)}\n`);
  });
});
