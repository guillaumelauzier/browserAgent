import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';
import { LocalTable, MemoryLocalTables } from '../../src/integrations/table/LocalTableStore';
import type { CellWrite, TableSource } from '../../src/integrations/table/types';
import { MemoryJobRepository } from '../../src/jobs/JobRepository';
import { TableJobRunner } from '../../src/jobs/TableJobRunner';
import type { JobConfig } from '../../src/jobs/types';
import { MemoryAuditLog } from '../../src/security/audit/AuditLog';
import type { BrowserAction } from '../../src/shared/types/actions';
import { AgentError, type PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type Settings, type SettingsPatch } from '../../src/shared/types/settings';
import { ok } from '../agent/helpers';

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

/**
 * Model for rows: reads the row's company from the VALUES block and, depending
 * on the company name, remembers an email, leaves it unset, fails, or asks.
 */
class RowModel implements ModelProvider {
  actorCalls = 0;
  plannerCalls = 0;
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const names = (req.tools ?? []).map((t) => t.name);
    const content = req.messages.at(-1)?.content;
    const last = typeof content === 'string' ? content : '';
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Find the contact email of {{company}}', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) {
      this.plannerCalls++;
      return reply('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: 'Find the email for {{company}} and remember it as email' }] });
    }
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Row summary.' } };
    this.actorCalls++;
    const company = /"company":"([^"]*)"/.exec(last)?.[1] ?? '';
    const remembered = /- email: remembered/.test(last);
    if (company.startsWith('Fail')) return reply('navigate', { url: 'https://fail.test/' });
    if (company.startsWith('Ask')) return reply('ask_user', { question: `Which email for ${company}?` });
    if (company.startsWith('None') || remembered) return reply('step_done', { evidence: remembered ? 'Remembered email' : 'No email on the site' });
    return reply('remember', { key: 'email', value: `info@${company.toLowerCase()}.test` });
  }
}

/** A table whose writes can be made to silently fail, to test read-back verification. */
class FlakyTable implements TableSource {
  dropWrites = false;
  /** Runs after each successful write (used to change the table mid-job). */
  onWrite?: (cells: CellWrite[]) => Promise<void>;
  constructor(private readonly inner: LocalTable) {}
  get ref() {
    return this.inner.ref;
  }
  readAll(n: number) {
    return this.inner.readAll(n);
  }
  /** Requests a source over the network would make. */
  requests = 0;
  readRow(r: number, c: number) {
    this.requests++;
    return this.inner.readRow(r, c);
  }
  /** Set to undefined for a source that reads rows one by one. */
  readRows: TableSource['readRows'] | undefined = async (rows) => {
    this.requests++;
    return this.inner.readRows(rows);
  };
  async write(cells: CellWrite[]) {
    if (this.dropWrites && cells.some((c) => c.col === 2)) return;
    await this.inner.write(cells);
    await this.onWrite?.(cells);
  }
}

async function setup(rows: string[][], opts: { settings?: SettingsPatch; navigate?: (a: BrowserAction) => void } = {}) {
  const tables = new MemoryLocalTables();
  const t = { id: 'tbl1', name: 'Leads', rows, createdAt: 0, updatedAt: 0 };
  await tables.put(t);
  const table = new FlakyTable(new LocalTable(tables, t));
  let settings: Settings = mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'supervised', ...opts.settings });
  const model = new RowModel();
  const taskRepo = new MemoryTaskRepository();
  const jobRepo = new MemoryJobRepository();
  const audit = new MemoryAuditLog();
  const actions: BrowserAction[] = [];
  const executeAction = async (a: BrowserAction) => {
    if (a.type === 'snapshot') {
      const snap: PageSnapshot = { url: 'https://site.test/', title: 'Site', documentId: 'd', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: [], truncated: 0, frames: [], headings: [] };
      return ok(a, 'not_applicable', snap);
    }
    actions.push(a);
    opts.navigate?.(a);
    if (a.type === 'navigate' && a.url.includes('fail.test')) throw new Error('browser crashed');
    return ok(a);
  };
  const make = () => {
    const orchestrator = new ExecutionOrchestrator({
      repo: taskRepo,
      executeAction,
      getProvider: async () => model,
      getSettings: async () => settings,
      getTab: async () => undefined,
      cancelApprovals: () => undefined,
      emit: () => undefined,
      keepAlive: () => () => undefined,
      sleep: async () => undefined,
    });
    const runner = new TableJobRunner({
      repo: jobRepo,
      openSource: async () => table,
      tasks: orchestrator,
      executeAction,
      getSettings: async () => settings,
      audit: (e) => audit.append(e),
      emit: () => undefined,
    });
    orchestrator.onUpdate((task) => runner.onTaskUpdate(task));
    return { orchestrator, runner };
  };
  const { orchestrator, runner } = make();
  /** Waits until tasks and the runner stop changing state. */
  const settle = async (r = runner, o = orchestrator) => {
    let last = '';
    for (let i = 0; i < 100; i++) {
      const tasks = await taskRepo.list(100);
      await Promise.all(tasks.map((x) => o.idle(x.id)));
      await r.idle();
      await new Promise((res) => setTimeout(res, 0));
      const fp = JSON.stringify([(await taskRepo.list(100)).map((x) => [x.id, x.status]), (await jobRepo.list(100)).map((j) => [j.id, j.status, j.cursor])]);
      if (fp === last) return;
      last = fp;
    }
    throw new Error('did not settle');
  };
  return { table, tables, model, taskRepo, jobRepo, audit, actions, orchestrator, runner, make, settle, setSettings: (p: SettingsPatch) => (settings = mergeSettings(settings, p)), cells: async () => (await tables.get('tbl1'))!.rows };
}

const cols = [
  { index: 1, header: 'Company', variable: 'company', role: 'input' as const },
  { index: 2, header: 'Email', variable: 'email', role: 'output' as const },
];
const cfg = (p: Partial<JobConfig> = {}): JobConfig => ({
  source: { kind: 'local', tableId: 'tbl1', name: 'Leads' },
  headerRow: 1,
  columns: cols,
  mode: 'agent',
  instruction: 'Find the contact email of {{company}}',
  statusColumn: 'new',
  overwrite: false,
  reprocess: false,
  ...p,
});

describe('TableJobRunner (agent mode)', () => {
  it('plans once, waits for approval, then processes rows, writes verified outputs and statuses', async () => {
    const s = await setup([['Company', 'Email', 'URL'], ['Acme', '', ''], ['Beta', 'keep@beta.test', ''], ['None Corp', '', ''], ['', '', ''], ['ACME ', '', '']]);
    const preview = await s.runner.preview(cfg({ dedupeColumn: 1 }));
    expect(preview).toMatchObject({ toProcess: 3, duplicates: [{ row: 6, of: 2 }], empty: 1 });

    const created = await s.runner.create(cfg({ dedupeColumn: 1 }));
    await s.settle();
    let job = await s.runner.get(created.id);
    expect(job.status).toBe('awaiting_plan_approval');
    expect(job.plan?.steps).toHaveLength(1);
    // Nothing written before approval.
    expect((await s.cells())[0]).toEqual(['Company', 'Email', 'URL']);

    await s.runner.approvePlan(job.id, true);
    await s.settle();
    job = await s.runner.get(job.id);
    expect(job.status).toBe('completed');
    expect(s.model.plannerCalls).toBe(1);
    const rows = await s.cells();
    expect(rows[0]).toEqual(['Company', 'Email', 'URL', 'Agent status']);
    expect(rows[1]).toEqual(['Acme', 'info@acme.test', '', 'done']);
    // Existing value kept (no overwrite).
    expect(rows[2]).toEqual(['Beta', 'keep@beta.test', '', 'done; kept existing Email']);
    expect(rows[3]![3]).toBe('needs review: no value for Email');
    expect(rows[5]![3]).toBe('skipped: duplicate of row 2');
    expect(job.stats).toMatchObject({ total: 3, done: 2, review: 1, errors: 0, duplicates: 1 });

    // Writes are audited without values.
    const writes = s.audit.entries.filter((e) => e.actionType === 'tableWrite');
    expect(writes.length).toBeGreaterThan(3);
    expect(JSON.stringify(writes)).not.toContain('info@acme.test');

    // A second run skips everything already handled.
    await expect(s.runner.create(cfg({ dedupeColumn: 1 }))).rejects.toMatchObject({ code: 'INVALID_ACTION' });
  });

  it('reads the header and the row in one request, with the results of reading them one by one', async () => {
    const run = async (together: boolean) => {
      const s = await setup([['Company', 'Email'], ['Acme', ''], ['Beta', 'keep@beta.test'], ['None Corp', '']], { settings: { executionMode: 'autonomous' } });
      if (!together) s.table.readRows = undefined;
      const { id } = await s.runner.create(cfg());
      await s.settle();
      const job = await s.runner.get(id);
      const audit = s.audit.entries.map((e) => [e.actionType, e.outcome, e.targetSummary]);
      return { status: job.status, stats: job.stats, log: job.log.map((l) => l.text), cells: await s.cells(), audit, requests: s.table.requests };
    };
    const { requests: after, ...batched } = await run(true);
    const { requests: before, ...single } = await run(false);
    expect(batched).toEqual(single);
    // One read less when a row starts and one less when it is finished; 3 rows.
    expect(before - after).toBe(6);
  });

  it('a row that cannot be read together with the header is read on its own', async () => {
    const s = await setup([['Company', 'Email'], ['Acme', '']], { settings: { executionMode: 'autonomous' } });
    s.table.readRows = async () => Promise.reject(new AgentError('DATA_SOURCE_ERROR', 'Range exceeds grid limits.', false, { status: 400 }));
    const { id } = await s.runner.create(cfg());
    await s.settle();
    expect((await s.runner.get(id)).status).toBe('completed');
    expect((await s.cells())[1]![1]).toBe('info@acme.test');
  });

  it('pauses after three consecutive failures; marks failed rows for retry on a later run', async () => {
    const s = await setup([['Company', 'Email'], ['Fail 1', ''], ['Fail 2', ''], ['Fail 3', ''], ['Acme', '']], { settings: { executionMode: 'autonomous' } });
    const job0 = await s.runner.create(cfg());
    await s.settle();
    const job = await s.runner.get(job0.id);
    expect(job.status).toBe('paused');
    expect(job.error).toMatch(/3 rows in a row failed/);
    expect(job.cursor).toBe(3);
    expect((await s.cells())[1]![2]).toMatch(/^error:/);
    await expect(s.runner.preview(cfg())).resolves.toMatchObject({ toProcess: 4 });
  });

  it('mirrors questions from the row task and continues after the answer', async () => {
    const s = await setup([['Company', 'Email'], ['Ask Co', '']], { settings: { executionMode: 'autonomous' } });
    const job0 = await s.runner.create(cfg());
    await s.settle();
    let job = await s.runner.get(job0.id);
    expect(job.status).toBe('awaiting_user');
    const task = await s.orchestrator.get(job.current!.taskId!);
    expect(task.pending).toMatchObject({ kind: 'question' });
    // After the user's answer, the model finishes the step without an email.
    const orig = s.model.complete.bind(s.model);
    s.model.complete = async (req) => ((req.tools ?? []).some((t) => t.name === 'remember') ? reply('step_done', { evidence: 'The user said there is none' }) : orig(req));
    await s.orchestrator.answer(task.id, 'There is none');
    await s.settle();
    job = await s.runner.get(job0.id);
    expect(job.status).toBe('completed');
    expect((await s.cells())[1]![2]).toBe('needs review: no value for Email');
  });

  it('only counts a row as done when the written values are read back', async () => {
    const s = await setup([['Company', 'Email'], ['Acme', '']], { settings: { executionMode: 'autonomous' } });
    s.table.dropWrites = true;
    const job0 = await s.runner.create(cfg());
    await s.settle();
    const job = await s.runner.get(job0.id);
    expect(job.rows[2]).toMatchObject({ outcome: 'error', note: expect.stringMatching(/could not be confirmed/) });
  });

  it('handles LinkedIn rows manually: never opens the profile, never runs the agent on it', async () => {
    const s = await setup([['Company', 'Email', 'Profile'], ['Acme', '', 'https://www.linkedin.com/in/someone'], ['Beta', '', '']], { settings: { executionMode: 'autonomous' } });
    const job0 = await s.runner.create(cfg({ urlColumn: 3 }));
    await s.settle();
    let job = await s.runner.get(job0.id);
    expect(job.status).toBe('awaiting_user');
    // The URL is kept only so the side panel can show it as a link the user clicks.
    expect(job.current?.manual).toMatchObject({ reason: 'linkedin', row: 2, url: 'https://www.linkedin.com/in/someone' });
    expect(job.current?.manual?.openError).toBeUndefined();
    expect(s.actions).toEqual([]);
    expect(s.model.actorCalls).toBe(0);

    await s.runner.submitManual(job.id, { values: { email: 'typed@acme.test', company: 'ignored' } });
    await s.settle();
    job = await s.runner.get(job0.id);
    expect(job.status).toBe('completed');
    const rows = await s.cells();
    expect(rows[1]).toEqual(['Acme', 'typed@acme.test', 'https://www.linkedin.com/in/someone', 'done (manual)']);
    expect(rows[2]![1]).toBe('info@beta.test');
  });

  it('stopping the job stops the row task and marks the row for a later run', async () => {
    const s = await setup([['Company', 'Email'], ['Ask Co', ''], ['Acme', '']], { settings: { executionMode: 'autonomous' } });
    const job0 = await s.runner.create(cfg());
    await s.settle();
    const taskId = (await s.runner.get(job0.id)).current!.taskId!;
    await s.runner.stop(job0.id);
    await s.settle();
    const job = await s.runner.get(job0.id);
    expect(job.status).toBe('stopped');
    expect((await s.orchestrator.get(taskId)).status).toBe('stopped');
    expect((await s.cells())[1]![2]).toBe('stopped');
    expect(job.rows[3]).toMatchObject({ outcome: 'pending' });
  });

  it('after a worker restart, pauses and settles a row whose task finished before the job recorded it', async () => {
    const s = await setup([['Company', 'Email'], ['Acme', ''], ['Beta', '']], { settings: { executionMode: 'autonomous' } });
    const job0 = await s.runner.create(cfg());
    await s.settle();
    // Rewind the job checkpoint to "row 2 running" while its task is already completed (crash between the two saves).
    const job = (await s.jobRepo.get(job0.id))!;
    const firstTask = job.rows[2]!.taskId!;
    Object.assign(job, { status: 'running', cursor: 0, current: { row: 2, taskId: firstTask }, stats: { ...job.stats, done: 0 } });
    job.rows[3] = { outcome: 'pending' };
    await s.jobRepo.put(job);
    const rows = (await s.tables.get('tbl1'))!;
    rows.rows[2] = ['Beta', '', ''];
    await s.tables.put(rows);

    const fresh = s.make();
    expect(await fresh.runner.recover()).toEqual([job0.id]);
    expect((await fresh.runner.get(job0.id)).status).toBe('paused');
    await fresh.runner.resume(job0.id);
    await s.settle(fresh.runner, fresh.orchestrator);
    const done = await fresh.runner.get(job0.id);
    expect(done.status).toBe('completed');
    // Row 2's values were already written: repeating the write is recognised as unchanged, not "kept existing".
    expect((await s.cells())[1]).toEqual(['Acme', 'info@acme.test', 'done']);
    expect((await s.cells())[2]![1]).toBe('info@beta.test');
  });
});

describe('TableJobRunner (manual mode and validation)', () => {
  it('opens each row page and records typed values or skips', async () => {
    const s = await setup([['Company', 'Email', 'URL'], ['Acme', '', 'https://acme.test'], ['Beta', '', 'beta.test']]);
    const job0 = await s.runner.create(cfg({ mode: 'manual', urlColumn: 3, instruction: '' }));
    await s.settle();
    let job = await s.runner.get(job0.id);
    expect(job.current?.manual).toMatchObject({ reason: 'manual_mode', url: 'https://acme.test/' });
    await s.runner.submitManual(job.id, { skip: true });
    await s.settle();
    job = await s.runner.get(job0.id);
    expect(job.current?.manual?.url).toBe('https://beta.test/');
    await s.runner.submitManual(job.id, { values: { email: 'b@beta.test' } });
    await s.settle();
    expect((await s.runner.get(job0.id)).status).toBe('completed');
    const rows = await s.cells();
    expect(rows[1]![3]).toBe('skipped: by user');
    expect(rows[2]).toEqual(['Beta', 'b@beta.test', 'beta.test', 'done (manual)']);
    expect(s.model.actorCalls + s.model.plannerCalls).toBe(0);
  });

  it('rejects invalid configurations and requires consent for agent mode', async () => {
    const s = await setup([['Company', 'Email'], ['Acme', '']]);
    await expect(s.runner.preview(cfg({ instruction: 'Find {{website}}' }))).rejects.toThrow(/website/);
    await expect(s.runner.preview(cfg({ columns: [{ ...cols[0]!, role: 'output' }] }))).rejects.toThrow(/input column/);
    await expect(s.runner.preview(cfg({ statusColumn: 1 }))).rejects.toThrow(/status column/);
    await expect(s.runner.preview(cfg({ columns: [cols[0]!, { ...cols[1]!, variable: 'bad name' }] }))).rejects.toThrow(/variable name/);
    s.setSettings({ privacy: { allowExternalModelText: false } });
    await expect(s.runner.create(cfg())).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
  });

  it('allows one active job at a time', async () => {
    const s = await setup([['Company', 'Email', 'URL'], ['Acme', '', '']]);
    await s.runner.create(cfg({ mode: 'manual', instruction: '' }));
    await s.settle();
    await expect(s.runner.create(cfg({ mode: 'manual', instruction: '', reprocess: true }))).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});

describe('TableJobRunner (column changes before writes, #14)', () => {
  /** Edits the stored table the way a user editing the sheet would. */
  const edit = async (s: Awaited<ReturnType<typeof setup>>, fn: (rows: string[][]) => string[][]) => {
    const t = (await s.tables.get('tbl1'))!;
    t.rows = fn(t.rows);
    await s.tables.put(t);
  };
  const insertCol = (at: number, header: string, fill: (r: number) => string) => (rows: string[][]) => rows.map((r, i) => [...r.slice(0, at - 1), i === 0 ? header : fill(i + 1), ...r.slice(at - 1)]);

  it('pauses before the next row when a column is inserted, then writes under the confirmed mapping', async () => {
    const s = await setup([['Company', 'Email'], ['Acme', ''], ['Beta', '']], { settings: { executionMode: 'autonomous' } });
    let inserted = false;
    s.table.onWrite = async (cells) => {
      if (!inserted && cells.some((c) => c.row === 2 && c.value === 'done')) {
        inserted = true;
        await edit(s, insertCol(2, 'Phone', (r) => `555-000${r}`));
      }
    };
    const job0 = await s.runner.create(cfg());
    await s.settle();
    let job = await s.runner.get(job0.id);
    expect(job.status).toBe('paused');
    expect(job.error).toMatch(/columns changed.*"Email" moved from column 2 to column 3/);
    expect(job.columnDrift?.entries.map((e) => [e.key, e.kind, e.suggested])).toEqual([
      ['var:email', 'moved', 3],
      ['status', 'moved', 4],
    ]);
    // Row 3 was never started and nothing was written into the inserted column.
    expect(job.rows[3]).toMatchObject({ outcome: 'pending' });
    expect(await s.taskRepo.list(10)).toHaveLength(1);
    expect(await s.cells()).toEqual([
      ['Company', 'Phone', 'Email', 'Agent status'],
      ['Acme', '555-0002', 'info@acme.test', 'done'],
      ['Beta', '555-0003', '', ''],
    ]);
    expect(s.audit.entries.some((e) => e.actionType === 'tableWrite' && e.outcome === 'blocked')).toBe(false);

    // Resuming without confirming the mapping pauses again, still without writing.
    await s.runner.resume(job0.id);
    await s.settle();
    expect((await s.runner.get(job0.id)).status).toBe('paused');
    expect((await s.cells())[2]).toEqual(['Beta', '555-0003', '', '']);

    await s.runner.remapColumns(job0.id, { 'var:email': 3, status: 4 });
    job = await s.runner.get(job0.id);
    expect(job.columnDrift).toBeUndefined();
    expect(job.status).toBe('paused');
    await s.runner.resume(job0.id);
    await s.settle();
    job = await s.runner.get(job0.id);
    expect(job.status).toBe('completed');
    expect(await s.cells()).toEqual([
      ['Company', 'Phone', 'Email', 'Agent status'],
      ['Acme', '555-0002', 'info@acme.test', 'done'],
      ['Beta', '555-0003', 'info@beta.test', 'done'],
    ]);
  });

  it('holds an in-flight row whose columns moved while its task ran, and writes it after remapping', async () => {
    const s = await setup([['Company', 'Email', 'Notes'], ['Acme', '', 'keep me']], { settings: { executionMode: 'autonomous' } });
    s.table.onWrite = async (cells) => {
      if (cells.some((c) => c.value === 'processing')) {
        s.table.onWrite = undefined;
        // Swap Email and Notes while the agent is working on the row.
        await edit(s, (rows) => rows.map((r) => [r[0]!, r[2]!, r[1]!, r[3] ?? '']));
      }
    };
    const job0 = await s.runner.create(cfg());
    await s.settle();
    let job = await s.runner.get(job0.id);
    expect(job.status).toBe('paused');
    expect(job.current).toMatchObject({ row: 2 });
    const taskId = job.current!.taskId!;
    expect((await s.orchestrator.get(taskId)).status).toBe('completed');
    // The result was not written into "Notes" (where Email used to be); its value is preserved.
    expect((await s.cells())[1]).toEqual(['Acme', 'keep me', '', 'processing']);
    expect(job.columnDrift?.entries).toEqual([expect.objectContaining({ key: 'var:email', kind: 'moved', suggested: 3 })]);
    const blocked = s.audit.entries.filter((e) => e.actionType === 'tableWrite' && e.outcome === 'blocked');
    expect(blocked).toHaveLength(0); // the check runs before the write is attempted in finishRow

    await s.runner.remapColumns(job0.id, { 'var:email': 3 });
    await s.runner.resume(job0.id);
    await s.settle();
    job = await s.runner.get(job0.id);
    expect(job.status).toBe('completed');
    expect((await s.cells())[1]).toEqual(['Acme', 'keep me', 'info@acme.test', 'done']);
    expect(await s.taskRepo.list(10)).toHaveLength(1); // the task was not re-run
  });

  it('refuses to start writing when a column was renamed before the plan was approved', async () => {
    const s = await setup([['Company', 'Email'], ['Acme', '']]);
    const job0 = await s.runner.create(cfg());
    await s.settle();
    await edit(s, (rows) => [['Company', 'Mail'], ...rows.slice(1)]);
    await s.runner.approvePlan(job0.id, true);
    await s.settle();
    let job = await s.runner.get(job0.id);
    expect(job.status).toBe('paused');
    expect(job.columnDrift?.entries).toEqual([expect.objectContaining({ key: 'var:email', kind: 'renamed', found: 'Mail' })]);
    // Not even the status header was written.
    expect(await s.cells()).toEqual([['Company', 'Mail'], ['Acme', '']]);

    // Confirming the renamed column as the same binding accepts the new header.
    await s.runner.remapColumns(job0.id, { 'var:email': 2 });
    job = await s.runner.get(job0.id);
    expect(job.config.columns.find((c) => c.variable === 'email')?.header).toBe('Mail');
    await s.runner.resume(job0.id);
    await s.settle();
    expect((await s.runner.get(job0.id)).status).toBe('completed');
    expect(await s.cells()).toEqual([['Company', 'Mail', 'Agent status'], ['Acme', 'info@acme.test', 'done']]);
  });

  it('keeps typed manual values when columns change, and writes them after remapping', async () => {
    const s = await setup([['Company', 'Email', 'URL'], ['Acme', '', 'https://acme.test']]);
    const job0 = await s.runner.create(cfg({ mode: 'manual', urlColumn: 3, instruction: '' }));
    await s.settle();
    await edit(s, insertCol(1, 'ID', (r) => String(r)));
    await s.runner.submitManual(job0.id, { values: { email: 'typed@acme.test' } });
    await s.settle();
    let job = await s.runner.get(job0.id);
    expect(job.status).toBe('paused');
    expect(job.current?.manualValues).toEqual({ email: 'typed@acme.test' });
    expect((await s.cells())[1]).toEqual(['2', 'Acme', '', 'https://acme.test', 'processing']);
    const d = job.columnDrift!;
    expect(d.suggestionComplete).toBe(true);
    await s.runner.remapColumns(job0.id, Object.fromEntries(d.entries.map((e) => [e.key, e.suggested!])));
    await s.runner.resume(job0.id);
    await s.settle();
    job = await s.runner.get(job0.id);
    expect(job.status).toBe('completed');
    expect(await s.cells()).toEqual([
      ['ID', 'Company', 'Email', 'URL', 'Agent status'],
      ['2', 'Acme', 'typed@acme.test', 'https://acme.test', 'done (manual)'],
    ]);
  });

  it('validates remaps and does not let skips write after drift', async () => {
    const s = await setup([['Company', 'Email', 'URL'], ['Acme', '', '']]);
    const job0 = await s.runner.create(cfg({ mode: 'manual', instruction: '' }));
    await s.settle();
    await expect(s.runner.remapColumns(job0.id, { 'var:email': 2 })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await edit(s, (rows) => rows.map((r) => [r[1]!, r[0]!, r[2]!, r[3] ?? '']));
    await expect(s.runner.submitManual(job0.id, { skip: true })).rejects.toMatchObject({ code: 'COLUMNS_CHANGED' });
    const job = await s.runner.get(job0.id);
    expect(job.status).toBe('paused');
    expect((await s.cells())[1]).toEqual(['', 'Acme', '', 'processing']);
    expect(s.audit.entries.filter((e) => e.actionType === 'tableWrite' && e.outcome === 'blocked')).toHaveLength(1);
    await expect(s.runner.remapColumns(job0.id, { nope: 1 })).rejects.toThrow(/Unknown column binding/);
    await expect(s.runner.remapColumns(job0.id, { 'var:company': 2 })).rejects.toThrow(/same column/);
    await expect(s.runner.remapColumns(job0.id, { 'var:email': 0 })).rejects.toThrow(/Invalid column/);
  });
});

/**
 * Runtime guard (owner decision 2026-12-19): LinkedIn is manual-only everywhere.
 * The runner's browser access goes through `executeAction`; here it is backed by
 * a fake tabs API that records every tab call, so any navigation, tab opening or
 * focusing caused by a LinkedIn row would show up.
 */
describe('TableJobRunner: LinkedIn rows are never navigated (manual-only)', () => {
  const PROFILE = 'https://www.linkedin.com/in/synthetic-example-0000';

  function fakeTabs() {
    const calls: { op: 'create' | 'update' | 'navigate' | 'focus' | 'script'; url?: string }[] = [];
    const executeAction = async (a: BrowserAction) => {
      if (a.type === 'navigate') calls.push({ op: 'navigate', url: a.url });
      else if (a.type === 'openTab') calls.push({ op: 'create', url: a.url });
      else if (a.type === 'switchTab') calls.push({ op: 'focus' });
      else if (['back', 'forward', 'reload'].includes(a.type)) calls.push({ op: 'update' });
      else calls.push({ op: 'script' });
      return ok(a);
    };
    return { calls, executeAction };
  }

  async function runWith(rows: string[][], config: Partial<JobConfig>) {
    const tables = new MemoryLocalTables();
    const t = { id: 'tbl1', name: 'Leads', rows, createdAt: 0, updatedAt: 0 };
    await tables.put(t);
    const table = new LocalTable(tables, t);
    const settings = mergeSettings(DEFAULT_SETTINGS, { executionMode: 'autonomous' });
    const tabs = fakeTabs();
    const jobRepo = new MemoryJobRepository();
    const tasks = {
      startPrepared: async () => {
        throw new Error('the agent must not run on a LinkedIn row');
      },
    };
    const runner = new TableJobRunner({
      repo: jobRepo,
      openSource: async () => table,
      tasks: tasks as unknown as ConstructorParameters<typeof TableJobRunner>[0]['tasks'],
      executeAction: tabs.executeAction,
      getSettings: async () => settings,
      audit: async () => undefined,
      emit: () => undefined,
    });
    const job = await runner.create(cfg({ mode: 'manual', ...config }));
    for (let i = 0; i < 20; i++) {
      await runner.idle();
      await new Promise((res) => setTimeout(res, 0));
    }
    return { runner, job: await runner.get(job.id), tabs, cells: async () => (await tables.get('tbl1'))!.rows };
  }

  it.each([
    ['page column', [['Company', 'Email', 'Profile'], ['Synthetic Co', '', PROFILE]], { urlColumn: 3 }],
    ['scheme-less page column', [['Company', 'Email', 'Profile'], ['Synthetic Co', '', 'linkedin.com/in/synthetic-example-0000']], { urlColumn: 3 }],
    ['regional subdomain', [['Company', 'Email', 'Profile'], ['Synthetic Co', '', 'https://fr.linkedin.com/in/synthetic-example-0000']], { urlColumn: 3 }],
    ['input column', [['Company', 'Email'], [PROFILE, '']], {}],
  ] as const)('%s: no tab is created, updated, navigated, focused or scripted; the row waits for the user', async (_name, rows, config) => {
    const s = await runWith(rows.map((r) => [...r]), config);
    expect(s.tabs.calls).toEqual([]);
    expect(s.job.status).toBe('awaiting_user');
    expect(s.job.current?.manual?.reason).toBe('linkedin');
    expect(s.job.current?.manual?.url).toMatch(/^https:\/\/([a-z]+\.)?linkedin\.com\/in\/synthetic-example-0000$/);
    expect(s.job.log.at(-1)?.text).toMatch(/not opened automatically/);

    // The user types the values: the row is written and marked manual, still without any tab call.
    await s.runner.submitManual(s.job.id, { values: { email: 'synthetic@example.test' } });
    await s.runner.idle();
    const done = await s.runner.get(s.job.id);
    expect(done.rows[2]).toMatchObject({ outcome: 'manual' });
    expect((await s.cells())[1]).toContain('synthetic@example.test');
    expect(s.tabs.calls).toEqual([]);
  });

  it('non-LinkedIn rows keep opening the page in the working tab', async () => {
    const s = await runWith([['Company', 'Email', 'Page'], ['Synthetic Co', '', 'https://example.test/contact']], { urlColumn: 3 });
    expect(s.tabs.calls).toEqual([{ op: 'navigate', url: 'https://example.test/contact' }]);
    expect(s.job.current?.manual?.reason).toBe('manual_mode');
  });

  it('a look-alike host is not treated as LinkedIn', async () => {
    const s = await runWith([['Company', 'Email', 'Page'], ['Synthetic Co', '', 'https://linkedin.com.example.test/in/x']], { urlColumn: 3 });
    expect(s.tabs.calls).toEqual([{ op: 'navigate', url: 'https://linkedin.com.example.test/in/x' }]);
    expect(s.job.current?.manual?.reason).toBe('manual_mode');
  });
});
