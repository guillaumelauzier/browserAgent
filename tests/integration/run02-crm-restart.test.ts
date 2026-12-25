/**
 * RUN-02 (#373): the CRM workflow from selected rows to project worksheets,
 * with the worker stopped during each kind of external write.
 *
 * A restart is real here, not a flag: the old worker's request never returns,
 * and the next worker is a fresh copy of the modules over the same storage.
 * Expected cells come from the hand-written tables in `fixtures/run02/crm.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrmService as Service } from '../../src/crm/service';
import type { Selection } from '../../src/crm/selectedReview';
import type { SyncJob } from '../../src/crm/sync';
import { CONTACTS, EXPECTED_PROJECTS, EXPECTED_SOURCE, GREY, PROJECTS, RECORDED, personalDataIn, profileUrl, type ProjectTitle } from '../fixtures/run02/crm';
import { FakeSheet, profileCard, type FakeCell } from './crmFakes';

const SOURCE_HEADERS = ['URL', 'Name', 'Email Address', 'Phone', 'Notes'];
const PROJECT_HEADERS = ['Source row', '', '', 'URL', '', '', 'ICP fit', '', '', 'Reviewed'];
const SOURCE_ID = 7;
const ACCOUNT = 'synthetic-account-a';

type Effect = 'values' | 'format' | 'project';
/** Stop the worker at the nth call of `effect`, before or after Google applies it. */
interface Kill { effect: Effect; nth: number; applied: boolean }

/** Everything that outlives a worker: the workbook, extension storage and the connected account. */
class World {
  readonly source = new FakeSheet([SOURCE_HEADERS, ...CONTACTS.map((c) => [profileUrl(c.row), `Example ${c.row}`, '', '', `note ${c.row}`])], SOURCE_ID);
  readonly tabs = new Map<ProjectTitle, FakeSheet>(PROJECTS.map((p, i) => [p.title, new FakeSheet([
    PROJECT_HEADERS,
    ...RECORDED.filter((r) => r.project === p.title).map((r) => [String(r.row), '', '', profileUrl(r.row), '', '', r.fit]),
  ], SOURCE_ID + 1 + i)]));
  readonly storage: Record<string, unknown> = {};
  readonly audit: unknown[] = [];
  account = ACCOUNT;
  kill?: Kill;
  /** Requests that reached Google, and how often each cell was written. */
  requests = 0;
  readonly written = new Map<string, number>();
  private readonly calls: Record<Effect, number> = { values: 0, format: 0, project: 0 };
  private died!: () => void;
  readonly death = new Promise<void>((resolve) => { this.died = resolve; });
  private serial = 0;

  sheet(id: number): FakeSheet {
    const s = [this.source, ...this.tabs.values()].find((x) => x.sheetId === id);
    if (!s) throw new Error('unknown sheet');
    return s;
  }

  private async send(effect: Effect, cells: string[], apply: () => Promise<void>): Promise<void> {
    const k = this.kill;
    const stop = k?.effect === effect && ++this.calls[effect] === k.nth;
    if (!stop || k.applied) {
      this.requests++;
      await apply();
      for (const c of cells) this.written.set(c, (this.written.get(c) ?? 0) + 1);
    }
    if (!stop) return;
    this.kill = undefined;
    this.died();
    await new Promise<never>(() => undefined);
  }

  /** A new worker: fresh modules, no memory of the last one. */
  async boot(): Promise<Service> {
    vi.resetModules();
    const [{ CrmService }, { CrmStore }] = await Promise.all([import('../../src/crm/service'), import('../../src/crm/store')]);
    const area = {
      get: async (key: string) => (key in this.storage ? { [key]: structuredClone(this.storage[key]) } : {}),
      set: async (items: Record<string, unknown>) => { Object.assign(this.storage, structuredClone(items)); },
    };
    type FormatRequest = { repeatCell: { range: { sheetId: number; startRowIndex: number; startColumnIndex: number } } };
    type CellRequest = { updateCells: { start: { sheetId: number; rowIndex: number; columnIndex: number }; rows: [{ values: [{ userEnteredValue: { stringValue: string } }] }] } };
    const formatKey = (r: object) => {
      const { range } = (r as FormatRequest).repeatCell;
      return `format ${range.sheetId}:${range.startRowIndex + 1}:${range.startColumnIndex + 1}`;
    };
    return new CrmService({
      store: new CrmStore(area),
      newId: () => `id-${++this.serial}`,
      account: async () => this.account,
      audit: async (e) => { this.audit.push(e); },
      transport: (ref) => {
        const s = this.sheet(ref.sheetId);
        return {
          sheetId: s.sheetId,
          readRows: (from, to, last) => s.readRows(from, to, last),
          writeValues: (cells) => this.send('values', cells.map((c) => `value ${s.sheetId}:${c.row}:${c.col}`), () => s.writeValues(cells)),
          format: (requests) => this.send('format', requests.map(formatKey), () => s.format(requests)),
        };
      },
      workbook: () => ({
        listSheets: async () => [{ sheetId: SOURCE_ID, title: 'Contacts' }, ...[...this.tabs].map(([title, s]) => ({ sheetId: s.sheetId, title }))],
        addSheet: async () => { throw new Error('a worksheet must never be created'); },
        commitProjects: (requests) => this.send('project', requests.map((r) => {
          if ('repeatCell' in r) return formatKey(r);
          const { start } = (r as CellRequest).updateCells;
          return `value ${start.sheetId}:${start.rowIndex + 1}:${start.columnIndex + 1}`;
        }), async () => {
          for (const r of requests) {
            if ('repeatCell' in r) await this.sheet((r as FormatRequest).repeatCell.range.sheetId).format([r]);
            else {
              const { start, rows } = (r as CellRequest).updateCells;
              this.sheet(start.sheetId).cell(start.rowIndex + 1, start.columnIndex + 1).value = rows[0].values[0].userEnteredValue.stringValue;
            }
          }
        }),
      }),
    });
  }
}

async function configured(world: World): Promise<Service> {
  const service = await world.boot();
  await service.configure({
    sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: SOURCE_ID, sheetTitle: 'Contacts' },
    schema: { headerRow: 1, columns: { profileUrl: 'URL', email: 'Email Address', phone: 'Phone' } },
    taxonomy: { segments: PROJECTS.map((p) => ({ id: p.title, label: p.title, criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: [p.keyword] } }] })) },
    batchRows: 5,
  });
  await service.importQueue();
  return service;
}

async function preview(service: Service, projectTitles: ProjectTitle[]): Promise<SyncJob> {
  const view = await service.view();
  const input: Selection = { sheetKey: view.selectionKey!, confirmed: true, basis: 'consent', projectTitles, rows: view.queue.map((q) => ({ id: q.id, url: q.profileUrl!, row: q.rowHint })) };
  const { job } = await service.previewSelected(input, async (url) => {
    const c = CONTACTS.find((x) => profileUrl(x.row) === url)!;
    return profileCard(url, c);
  });
  return job;
}

const approvalsOf = (job: SyncJob) => job.plans.flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true })));

async function approve(service: Service, job: SyncJob): Promise<string> {
  await service.approve(job.id, approvalsOf(job), true);
  return job.id;
}

/** Every cell of a sheet as `value` or `GREY`, trailing blanks dropped. */
function cellsOf(sheet: FakeSheet): string[][] {
  const show = (c: FakeCell) => {
    const bg = c.backgroundStyle ?? c.background;
    if (!bg) return c.value;
    const hex = [bg.red, bg.green, bg.blue].map((v) => Math.round((v ?? 0) * 255).toString(16)).join('');
    return hex === 'e0e0e0' && !c.value ? GREY : `${c.value}#${hex}`;
  };
  return sheet.cells.map((r) => {
    const out = Array.from(r, (c) => show(c ?? { value: '' }));
    while (out.length && out[out.length - 1] === '') out.pop();
    return out;
  });
}

function expectSource(world: World): void {
  expect(cellsOf(world.source)).toEqual([SOURCE_HEADERS, ...EXPECTED_SOURCE.map(([row, email, phone]) => [profileUrl(row), `Example ${row}`, email, phone, `note ${row}`])]);
}

function expectProject(world: World, title: ProjectTitle): void {
  const rows = EXPECTED_PROJECTS[title].map(([row, fit, email, phone]) => {
    const out: string[] = [String(row), '', '', profileUrl(row), '', '', fit, '', '', '', email, phone];
    while (out[out.length - 1] === '') out.pop();
    return out;
  });
  expect(cellsOf(world.tabs.get(title)!), title).toEqual([[...PROJECT_HEADERS, 'Email Address', 'Phone'], ...rows]);
}

const expectUntouched = (world: World, title: ProjectTitle) => expect(world.tabs.get(title)!.cells, title).toHaveLength(1 + RECORDED.filter((r) => r.project === title).length);
const expectNoCellWrittenTwice = (world: World) => expect([...world.written].filter(([, n]) => n !== 1)).toEqual([]);

/** What an owner does next: resume what can continue, discard what cannot, then preview and approve what is left. */
async function finish(service: Service, job: SyncJob, titles: ProjectTitle[]): Promise<void> {
  const after = job.status === 'paused' ? await service.resume(job.id) : job;
  if (after.status !== 'completed') await service.cancel(after.id);
  const next = await preview(service, titles);
  expect((await service.run(await approve(service, next))).status).toBe('completed');
}

const ALL = PROJECTS.map((p) => p.title);

let world: World;
beforeEach(() => { world = new World(); });

describe('RUN-02 CRM workflow', () => {
  it('fills all 17 rows and five project worksheets exactly in one approved run, and a repeat writes nothing', async () => {
    const service = await configured(world);
    const approved = new Set<string>();
    const job = await preview(service, ALL);
    expect(world.requests).toBe(0);
    for (const p of job.plans) for (const c of p.changes) if (c.kind === 'fill') approved.add(`value ${SOURCE_ID}:${p.row}:${c.column}`);
    const done = await service.run(await approve(service, job));
    expect(done).toMatchObject({ status: 'completed', distribution: { state: 'verified' } });
    // Rows 9 and 14 fit no project; row 12 is the owner's hold in Atlas.
    expect(done.distribution!.projects.flatMap((p) => (p.withheld ?? []).map((w) => [p.title, w.source, w.kind]))).toEqual([['Atlas', 12, 'held']]);
    expect(done.distribution!.unassigned!.map((u) => u.source)).toEqual([9, 12, 14]);
    expectSource(world);
    for (const { title } of PROJECTS) expectProject(world, title);
    // Approved and actual source values are the same set of cells.
    expect([...world.written.keys()].filter((k) => k.startsWith(`value ${SOURCE_ID}:`)).sort()).toEqual([...approved].sort());
    expectNoCellWrittenTwice(world);

    const before = world.requests;
    expect((await service.run(await approve(service, await preview(service, ALL)))).status).toBe('completed');
    expect(world.requests).toBe(before);
    expect(world.audit.length).toBeGreaterThan(0);
    expect(personalDataIn(JSON.stringify(world.audit))).toEqual([]);
  });

  const kills = (['values', 'format', 'project'] as const).flatMap((effect) =>
    [true, false].map((applied) => ({ effect, applied, nth: effect === 'project' ? 1 : 2, titles: ['Atlas', 'Beacon'] as ProjectTitle[] })));
  const everywhere = [true, false].map((applied) => ({ effect: 'project' as const, applied, nth: 1, titles: ALL }));

  it.each([...kills, ...everywhere])('worker stopped during a $effect write for $titles (applied: $applied): reads back, never resends, ends exact', async ({ titles, ...kill }) => {
    const old = await configured(world);
    const id = await approve(old, await preview(old, titles));
    world.kill = kill;
    void old.run(id);
    await world.death;
    const sent = world.requests;

    const service = await world.boot();
    const job = (await service.view()).jobs.find((j) => j.id === id)!;
    expect(job.status).toBe('needs_reconciliation');
    await expect(service.resume(id)).rejects.toThrow();
    await expect(service.run(id)).rejects.toThrow();
    expect(world.requests).toBe(sent);

    const settled = await service.reconcile(id);
    expect(world.requests).toBe(sent);
    await finish(service, settled, titles);
    expectSource(world);
    for (const t of titles) expectProject(world, t);
    for (const t of ALL) if (!titles.includes(t)) expectUntouched(world, t);
    expectNoCellWrittenTwice(world);
  });

  it('holds everything while another Google account is connected after a restart', async () => {
    const titles: ProjectTitle[] = ['Atlas', 'Beacon'];
    const old = await configured(world);
    const id = await approve(old, await preview(old, titles));
    world.kill = { effect: 'project', nth: 1, applied: true };
    void old.run(id);
    await world.death;
    const sent = world.requests;
    const reads = world.source.log.length;

    world.account = 'synthetic-account-b';
    const service = await world.boot();
    await expect(service.reconcile(id)).rejects.toThrow(/account/i);
    await expect(service.resume(id)).rejects.toThrow(/account/i);
    await expect(preview(service, titles)).rejects.toThrow(/account/i);
    await expect(service.bindAccount()).rejects.toThrow(/unconfirmed/i);
    expect([world.requests, world.source.log.length]).toEqual([sent, reads]);

    world.account = ACCOUNT;
    expect((await service.reconcile(id)).status).toBe('completed');
    expect(world.requests).toBe(sent);
    for (const t of titles) expectProject(world, t);
  });

  it('refuses to replay an approval or a finished run', async () => {
    const service = await configured(world);
    const job = await preview(service, ['Atlas']);
    const id = await approve(service, job);
    await service.run(id);
    const sent = world.requests;
    const next = await world.boot();
    await expect(next.approve(id, approvalsOf(job), true)).rejects.toThrow();
    await expect(next.run(id)).rejects.toThrow();
    await expect(next.resume(id)).rejects.toThrow();
    expect(world.requests).toBe(sent);
  });
});
