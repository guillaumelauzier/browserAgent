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
import type { PageSnapshot } from '../../src/shared/types/results';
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
  constructor(private readonly inner: LocalTable) {}
  get ref() {
    return this.inner.ref;
  }
  readAll(n: number) {
    return this.inner.readAll(n);
  }
  readRow(r: number, c: number) {
    return this.inner.readRow(r, c);
  }
  async write(cells: CellWrite[]) {
    if (this.dropWrites && cells.some((c) => c.col === 2)) return;
    await this.inner.write(cells);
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

  it('handles LinkedIn rows manually: opens the profile, never runs the agent on it', async () => {
    const s = await setup([['Company', 'Email', 'Profile'], ['Acme', '', 'https://www.linkedin.com/in/someone'], ['Beta', '', '']], { settings: { executionMode: 'autonomous' } });
    const job0 = await s.runner.create(cfg({ urlColumn: 3 }));
    await s.settle();
    let job = await s.runner.get(job0.id);
    expect(job.status).toBe('awaiting_user');
    expect(job.current?.manual).toMatchObject({ reason: 'linkedin', row: 2, url: 'https://www.linkedin.com/in/someone' });
    expect(s.actions).toEqual([{ type: 'navigate', url: 'https://www.linkedin.com/in/someone' }]);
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
