/**
 * PERF-12 (#174): a table job over a synthetic form, with the real orchestrator, BrowserController (policy and
 * approvals), WorkflowRunner and TableJobRunner. Only the page and the model are fakes. Shared with bench:inference.
 */
import { LocalTable, MemoryLocalTables } from '../../src/integrations/table/LocalTableStore';
import { MemoryJobRepository } from '../../src/jobs/JobRepository';
import { TableJobRunner } from '../../src/jobs/TableJobRunner';
import type { JobConfig } from '../../src/jobs/types';
import { MemoryWorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { MemoryWorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import { WorkflowRunner } from '../../src/workflows/WorkflowRunner';
import { element, makeEnv, syntheticSite, type RunOptions, type SitePage } from '../perf/inferenceHarness';

const ORIGIN = 'https://forms.example.test';
const FORM = `${ORIGIN}/contact`;
const THANKS = `${ORIGIN}/thanks`;

type Decide = RunOptions['decide'];

/** Fills Name and Email from the row's values, submits, and goes back to the form when a row starts elsewhere. */
export const rowModel: Decide = (c) => {
  if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'Send the form for {{name}}', inputs: {}, constraints: [], success_criteria: [] } };
  if (c.purpose === 'plan') return { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Fill in Name and Email, then click Submit', idempotent: false }] } };
  if (c.purpose === 'summary' || c.purpose === 'answer') return 'Sent the form.';
  const value = (k: string) => new RegExp(`"${k}":"([^"]*)"`).exec(c.user)?.[1] ?? '';
  const ref = (name: string) => new RegExp(`\\b(e\\d+)\\b[^\\n]*"${name}"`).exec(c.user)?.[1] ?? 'e1';
  if (c.user.includes(`URL: ${THANKS}\n`)) {
    // The page left by the row before, or this row's own result.
    if (!/click/i.test(c.user.split('RECENT HISTORY')[1] ?? c.user)) return { name: 'navigate', args: { url: FORM } };
    return { name: 'step_done', args: { evidence: 'The thank-you page is shown.' } };
  }
  if (!/"(Name|Full name)"[^\n]*value=/.test(c.user)) return { name: 'type_text', args: { ref: ref('(?:Name|Full name)'), text: value('name') } };
  if (!/"Email"[^\n]*value=/.test(c.user)) return { name: 'type_text', args: { ref: ref('Email'), text: value('email') } };
  return { name: 'click', args: { ref: ref('Submit') } };
};

export interface RepeatOptions {
  rows?: string[][];
  config?: Partial<JobConfig>;
  decide?: Decide;
}

export async function repeatJob(o: RepeatOptions = {}) {
  const page = (url: string, title: string, elements: SitePage['elements']): SitePage => ({ url, title, elements, text: title, headings: [title], links: [] });
  const pages: Record<string, SitePage> = {
    [FORM]: page(FORM, 'Synthetic Contact Form', [
      element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true }),
      element({ ref: 'e2', role: 'textbox', tag: 'input', type: 'email', name: 'Email', editable: true }),
      element({ ref: 'e3', role: 'button', tag: 'button', type: 'submit', name: 'Submit' }),
    ]),
    [THANKS]: page(THANKS, 'Synthetic Thanks', []),
  };
  const onSubmit: Record<string, string> = { [FORM]: THANKS };
  const submitted: { name: string; email: string }[] = [];
  const hooks: { beforeClick?: () => void } = {};
  const site = syntheticSite(pages, FORM, {
    onSubmit,
    reportNavigation: true,
    onClick: (name, f) => {
      hooks.beforeClick?.();
      if (name === 'Submit') submitted.push({ name: f.Name ?? f['Full name'] ?? '', email: f.Email ?? '' });
    },
  });
  let approve = () => true;
  let gate: Promise<void> | undefined;
  let open: (() => void) | undefined;
  const env = makeEnv({ site, decide: o.decide ?? rowModel, approve: () => approve() });
  const tables = new MemoryLocalTables();
  const rows = o.rows ?? [['Name', 'Email'], ['Ada Example', 'ada@example.test'], ['Ben Example', 'ben@example.test'], ['Cy Example', 'cy@example.test']];
  const table = { id: 'tbl1', name: 'People', rows, createdAt: 0, updatedAt: 0 };
  await tables.put(table);
  const runs = new MemoryWorkflowRunRepository();
  let dead = 0;
  const jobs = new MemoryJobRepository();
  const getSettings = async () => env.settings;
  const getTab = async (id: number) => site.tabs.get(id).catch(() => undefined);
  const make = () => {
    const workflows = new WorkflowRunner({
      definitions: new MemoryWorkflowDefinitionRepository(),
      runs,
      executeAction: async (a, opts) => {
        const r = await env.controller.executeAction(a, { initiator: 'workflow', ...opts });
        if (gate) await new Promise(() => void dead++); // the worker that asked is gone
        return r;
      },
      tasks: env.orch,
      getSettings,
      getTab,
      emit: () => undefined,
      sleep: async () => undefined,
    });
    const runner = new TableJobRunner({
      repo: jobs,
      openSource: async () => new LocalTable(tables, (await tables.get('tbl1'))!),
      tasks: env.orch,
      executeAction: (a) => env.controller.executeAction(a, { initiator: 'workflow' }),
      rows: workflows,
      tabUrl: async (id) => (await getTab(id))?.url,
      getSettings,
      audit: async () => undefined,
      emit: () => undefined,
    });
    workflows.onEnd((run) => runner.onRunEnd(run));
    return { workflows, runner };
  };
  let live = make();
  env.orch.onUpdate((t) => live.runner.onTaskUpdate(t));

  const config: JobConfig = {
    source: { kind: 'local', tableId: 'tbl1', name: 'People' },
    headerRow: 1,
    columns: [
      { index: 1, header: 'Name', variable: 'name', role: 'input' },
      { index: 2, header: 'Email', variable: 'email', role: 'input' },
    ],
    mode: 'agent',
    instruction: 'Type {{name}} into Name and {{email}} into Email, then click Submit.',
    statusColumn: 'new',
    overwrite: false,
    reprocess: false,
    repeatSteps: true,
    tabId: 1,
    ...o.config,
  };
  /** Waits until nothing changes any more (the job is done, or waits for the owner). */
  const settle = async () => {
    let same = 0;
    let last = '';
    for (let i = 0; i < 400 && same < 15; i++) {
      await new Promise((r) => setTimeout(r, 1));
      const j = (await jobs.list(5))[0];
      const fp = JSON.stringify([j?.status, j?.cursor, j?.log.length, env.actions.length, env.model.calls.length, submitted.length, (await runs.listRuns()).map((r) => [r.status, r.log.length])]);
      same = fp === last ? same + 1 : 0;
      last = fp;
    }
    return (await jobs.list(5))[0]!;
  };
  const start = async () => {
    const j = await live.runner.create(config);
    await settle();
    await live.runner.approvePlan(j.id, true);
    return settle();
  };
  return {
    ...env,
    site,
    pages,
    onSubmit,
    submitted,
    hooks,
    runs,
    jobs,
    start,
    settle,
    /** Decision and summary calls made for each table row (the template's two calls are not a row's). */
    rowCalls: () => env.model.calls.filter((c) => c.purpose !== 'interpret' && c.purpose !== 'plan').length,
    statuses: async () => (await tables.get('tbl1'))!.rows.slice(1).map((r) => r[2] ?? ''),
    get runner() {
      return live.runner;
    },
    get workflows() {
      return live.workflows;
    },
    /** A service-worker restart: new engines over the same stores. */
    /** The worker dies at the next result: the page has changed, nothing is recorded. */
    freeze: () => (gate = new Promise((r) => (open = r))),
    thaw: () => (open?.(), (gate = undefined)),
    approveWith: (fn: () => boolean) => (approve = fn),
    restart: async () => {
      live = make();
      await live.workflows.recover();
      await live.runner.recover();
    },
  };
}
