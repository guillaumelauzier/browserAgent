/**
 * #338: the two workloads that need no browser: 1,000 imported contacts (local table and CRM queue) and 100 employer
 * pages (table job). Real product code over in-memory stores. Imported afresh for each cold run (workloads.perf.test.ts).
 */
import { suggestMapping } from '../../src/crm/schema';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { toCsv } from '../../src/integrations/table/csv';
import { importCsv, LocalTable, MemoryLocalTables } from '../../src/integrations/table/LocalTableStore';
import type { CellWrite } from '../../src/integrations/table/types';
import { MemoryJobRepository } from '../../src/jobs/JobRepository';
import { TableJobRunner } from '../../src/jobs/TableJobRunner';
import type { JobConfig, JobRecord } from '../../src/jobs/types';
import { FakeSheet } from '../integration/crmFakes';
import { makeEnv, syntheticSite, type CallView, type SitePage, type Wire } from './inferenceHarness';
import { CONTACT_HEADERS, contactsFixture, employersFixture } from './workloadFixtures';
import { grade, Waits, type Sample } from './workloadStats';

/** The owner's time to approve, modelled: long enough to show that it is kept out of active time. */
export const APPROVAL_MS = 10;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const gc = (globalThis as { gc?: () => void }).gc;

/** Heap held at the end of the run above a collected start. */
function heap() {
  if (!gc) return () => undefined;
  gc();
  const base = process.memoryUsage().heapUsed;
  return () => Math.max(0, process.memoryUsage().heapUsed - base) / 1_048_576;
}

/** CSV text → local table → suggested columns → duplicate check, as the Table tab does before a job is created. */
export async function importTable(): Promise<Sample> {
  const data = contactsFixture();
  const csv = toCsv(data.rows);
  const tables = new MemoryLocalTables();
  const unused = async () => { throw new Error('not used by this workload'); };
  const runner = new TableJobRunner({
    repo: new MemoryJobRepository(), tasks: {} as never, executeAction: unused, getSettings: unused, audit: unused, emit: () => undefined,
    openSource: async (ref) => new LocalTable(tables, { id: (ref as { tableId: string }).tableId, name: 'Contacts' }),
  });
  const used = heap();
  const t0 = performance.now();
  const record = await importCsv(tables, 'Contacts', csv);
  const source = { kind: 'local' as const, tableId: record.id, name: record.name };
  const seen = await runner.inspect(source);
  // Manual review needs one column to fill in; the others are the row's inputs.
  const preview = await runner.preview({
    source, headerRow: seen.headerRow, mode: 'manual', instruction: '', statusColumn: 'new', overwrite: false, reprocess: false,
    columns: seen.headers.map((header, i) => ({ index: i + 1, header, variable: seen.variables[i]!, role: header === 'Phone' ? ('output' as const) : ('input' as const) })),
    dedupeColumn: seen.headers.indexOf('LinkedIn') + 1,
  });
  const wallMs = performance.now() - t0;
  const memoryMb = used();
  const dup = new Map(preview.duplicates.map((d) => [d.row, d.of]));
  const expected = new Map(data.rows.slice(1).map((_, i) => [`row ${i + 2}`, String(data.sameProfile.get(i + 2) ?? 'keep')]));
  const actual = new Map(Array.from({ length: preview.total }, (_, i) => [`row ${i + 2}`, String(dup.get(i + 2) ?? 'keep')]));
  expected.set('columns', 'crm_id,name,linkedin,company,role,location,email,phone');
  actual.set('columns', seen.variables.join(','));
  // Nothing is written and nobody is asked, so there is no wait to subtract. The first result is the whole preview.
  return { wallMs, activeMs: wallMs, firstVerifiedMs: wallMs, approvalMs: 0, networkMs: 0, overlapMs: 0, modelCalls: 0, modelTokens: 0, tabs: 0, ...(memoryMb !== undefined && { memoryMb }), items: preview.total, ...grade(expected, actual) };
}

/** Worksheet rows → suggested mapping → identity check → review queue, as "Import from sheet" does in the CRM tab. */
export async function importCrm(): Promise<Sample> {
  const data = contactsFixture();
  const sheet = new FakeSheet(data.rows);
  const service = new CrmService({ store: new CrmStore(memoryArea()), transport: () => sheet, newId: () => 'unused' });
  const used = heap();
  const t0 = performance.now();
  const columns = suggestMapping({}, CONTACT_HEADERS);
  await service.configure({ sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' }, schema: { headerRow: 1, columns } });
  const { view, issues } = await service.importQueue();
  const wallMs = performance.now() - t0;
  const memoryMb = used();
  const expected = new Map(data.rows.slice(1).map((_, i) => {
    const row = i + 2;
    return [`row ${row}`, data.sameProfile.has(row) || data.sameId.has(row) ? 'duplicate' : data.noIdentity.has(row) ? 'invalid_profile_url' : 'queued'];
  }));
  const actual = new Map<string, string>([...view.queue.map((q) => [`row ${q.rowHint}`, 'queued'] as const), ...issues.map((i) => [`row ${i.row}`, i.problem] as const)]);
  expected.set('mapping', 'CRM ID,LinkedIn,Name,Company,Role,Location,Email,Phone');
  actual.set('mapping', [columns.crmId, columns.profileUrl, columns.name, columns.company, columns.role, columns.location, columns.email, columns.phone].join(','));
  if (sheet.log.some((l) => !l.startsWith('read'))) throw new Error('the import wrote to the sheet');
  return { wallMs, activeMs: wallMs, firstVerifiedMs: wallMs, approvalMs: 0, networkMs: 0, overlapMs: 0, modelCalls: 0, modelTokens: 0, tabs: 0, ...(memoryMb !== undefined && { memoryMb }), items: 1000, ...grade(expected, actual) };
}

/** Counts each write to each output cell. */
class CountedTable extends LocalTable {
  constructor(tables: MemoryLocalTables, private readonly writes: Map<string, number>, record: { id: string; name: string }) {
    super(tables, record);
  }
  override async write(cells: CellWrite[]) {
    for (const c of cells) if (c.col === 3 || c.col === 4) this.writes.set(`${c.row},${c.col}`, (this.writes.get(`${c.row},${c.col}`) ?? 0) + 1);
    await super.write(cells);
  }
}

/** The scripted model: opens the row's page, reads its text, copies what that text says, and finishes. */
function employerModel(c: CallView): Wire {
  if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'Record the employer facts of {{name}}', inputs: {}, constraints: [], success_criteria: [] } };
  if (c.purpose === 'plan') return { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Open {{website}} and remember the industry and the city' }] } };
  if (!c.tools.length) return 'Recorded.';
  const url = /"website":"([^"]*)"/.exec(c.user)?.[1] ?? '';
  if (!c.user.includes(`URL: ${url}\n`)) return { name: 'navigate', args: { url } };
  if (!/Industry: \w+\./.test(c.user)) return { name: 'extract_text', args: {} };
  const fact = (label: string) => new RegExp(`${label}: (\\w+)\\.`).exec(c.user)?.[1];
  for (const [key, label] of [['industry', 'Industry'], ['city', 'City']] as const) {
    const value = fact(label);
    if (value && !c.user.includes(`- ${key}: remembered`)) return { name: 'remember', args: { key, value } };
  }
  return { name: 'step_done', args: { evidence: 'Every fact on the page is recorded.' } };
}

/** A table job over 100 employer pages: open each page, record two facts, write and read back the row. */
export async function employerPages(): Promise<Sample> {
  const employers = employersFixture();
  const start = 'https://employers.example.test/';
  const page = (url: string, title: string, text: string): SitePage => ({ url, title, text, elements: [], headings: [title], links: [] });
  const site = syntheticSite({ [start]: page(start, 'Employers', 'Synthetic list'), ...Object.fromEntries(employers.map((e) => [e.url, page(e.url, e.name, e.text)])) }, start);
  let tabs = site.tabs.tabs.size;
  const env = makeEnv({
    site,
    decide: employerModel,
  });
  const tables = new MemoryLocalTables();
  const record = { id: 'tbl1', name: 'Employers', rows: [['Name', 'Website', 'Industry', 'City'], ...employers.map((e) => [e.name, e.url, '', ''])], createdAt: 0, updatedAt: 0 };
  await tables.put(record);
  const writes = new Map<string, number>();
  const jobs = new MemoryJobRepository();
  let firstDone = 0;
  let settled: (j: JobRecord) => void = () => undefined;
  const runner = new TableJobRunner({
    repo: jobs,
    openSource: async () => new CountedTable(tables, writes, record),
    tasks: env.orch,
    executeAction: (a) => env.controller.executeAction(a, { initiator: 'workflow' }),
    getSettings: async () => env.settings,
    audit: async () => undefined,
    emit: (j) => {
      tabs = Math.max(tabs, site.tabs.tabs.size);
      if (!firstDone && j.stats.done) firstDone = performance.now();
      if (!['preparing', 'running'].includes(j.status)) settled(j);
    },
  });
  env.orch.onUpdate((t) => runner.onTaskUpdate(t));
  const next = () => new Promise<JobRecord>((r) => (settled = r));
  const config: JobConfig = {
    source: { kind: 'local', tableId: 'tbl1', name: 'Employers' }, headerRow: 1, mode: 'agent',
    instruction: 'Open {{website}} and record the industry and the city.', statusColumn: 'new', overwrite: false, reprocess: false, tabId: 1,
    columns: [
      { index: 1, header: 'Name', variable: 'name', role: 'input' }, { index: 2, header: 'Website', variable: 'website', role: 'input' },
      { index: 3, header: 'Industry', variable: 'industry', role: 'output' }, { index: 4, header: 'City', variable: 'city', role: 'output' },
    ],
  };
  const waits = new Waits();
  const used = heap();
  const t0 = performance.now();
  let turn = next();
  const { id } = await runner.create(config);
  await turn;
  const asked = performance.now();
  await sleep(APPROVAL_MS);
  waits.add('approval', asked, performance.now());
  turn = next();
  await runner.approvePlan(id, true);
  const end = await turn;
  const t1 = performance.now();
  const memoryMb = used();
  if (end.status !== 'completed') throw new Error(`employer job ${end.status}: ${end.error ?? ''}`);
  if (env.env.approvalsAsked) throw new Error('an action asked for approval: its wait is not recorded');
  if (!firstDone) throw new Error('employer job: no row was done');
  const rows = (await tables.get('tbl1'))!.rows;
  const expected = new Map<string, string>();
  const actual = new Map<string, string>();
  employers.forEach((e, i) => {
    expected.set(e.url, [e.industry, e.city ?? '', e.city ? 'done' : 'needs review: no value for City'].join('|'));
    const status = rows[i + 1]?.[4] ?? '';
    if (status) actual.set(e.url, [rows[i + 1]![2], rows[i + 1]![3], status].join('|'));
  });
  const { approvalMs, activeMs } = waits.within(t0, t1);
  return {
    wallMs: t1 - t0, firstVerifiedMs: firstDone - t0, approvalMs, activeMs, modelCalls: env.model.calls.length,
    modelTokens: env.model.calls.reduce((n, c) => n + c.promptTokens + c.outputTokens + c.reasoningTokens, 0),
    tabs, ...(memoryMb !== undefined && { memoryMb }), items: employers.length, ...grade(expected, actual, writes),
  };
}
