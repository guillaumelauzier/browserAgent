import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { BrowserContext, Page, Request } from '@playwright/test';
import { overBudget } from '../../scripts/workload-budgets.mjs';
import type { TaskRecord } from '../../src/agent/types';
import { sheetBindingKey } from '../../src/crm/plan';
import type { CrmView } from '../../src/crm/service';
import type { SyncJob } from '../../src/crm/sync';
import type { Envelope } from '../../src/shared/types/messages';
import { applicationFixture, siteFixture, VIEWPORTS } from '../perf/workloadFixtures';
import { grade, resultRow, Waits, type Phase, type ResultRow, type RowInput, type Sample } from '../perf/workloadStats';
import { expect, FIXTURE, test } from './fixtures';

// #338, Chromium part of the five-workload baseline: 20 pages at three viewport sizes, 17 selected contact reviews and
// a 20-field application, through the built extension. `npm run bench:workloads` runs all of it. The normal E2E suite runs
// one cold pass of the contacts and the application, for the fixed limits of tests/perf/budgets/workloads.json (#372). Everything is served locally: synthetic pages, mock cards, mock Google and mock model.
// Cold is the first pass in a new browser profile with the extension just started; warm passes follow in that browser.

const BENCH = !!process.env.BENCH_E2E;
const PROFILES = BENCH ? 3 : 1;
const PHASES: readonly Phase[] = BENCH ? ['cold', 'warm'] : ['cold'];
/** The owner's time to approve, modelled: long enough to show that it is kept out of active time. */
const APPROVAL_MS = 10;
const MODEL_KEY = 'bench-key';
/** Requests the mock model server received: the count does not come from the extension. */
const modelRequests = async () => ((await (await fetch(`${FIXTURE}/mock-model/requests?key=${MODEL_KEY}`)).json()) as { count: number }).count;
const SHEET_ID = 'SYNTHETICbenchEXAMPLEsheet000000001';

const rows: ResultRow[] = [];
const samples = new Map<string, Sample[]>();
let userAgent = '';
const add = (key: string, phase: Phase, s: Sample) => samples.set(`${key}|${phase}`, [...(samples.get(`${key}|${phase}`) ?? []), s]);

function finish(row: Omit<RowInput, 'phase' | 'runtime' | 'samples'>) {
  const { targetP95Ms, ...rest } = row;
  for (const phase of PHASES) {
    rows.push(resultRow({ ...rest, phase, runtime: 'chromium', samples: samples.get(`${row.workload}|${phase}`) ?? [], ...(phase === 'warm' && targetP95Ms !== undefined && { targetP95Ms }) }));
    console.log(`BENCH ${JSON.stringify(rows.at(-1))}`);
    // The benchmark writes its file first; bench-workloads.mjs then applies the same limits.
    if (!BENCH) expect(overBudget({ rows: rows.slice(-1) })).toEqual([]);
  }
}

/**
 * Memory of the browser started by this worker: the proportional set size of its processes (shared pages are divided
 * among their users). Linux only; undefined elsewhere.
 */
function browserMemoryMb(): number | undefined {
  if (process.platform !== 'linux') return undefined;
  const parent = new Map<number, number>();
  for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number)) {
    try {
      parent.set(pid, Number(/\) \S (\d+)/.exec(readFileSync(`/proc/${pid}/stat`, 'utf8'))?.[1]));
    } catch { /* ended meanwhile */ }
  }
  const mine = (pid: number): boolean => { const p = parent.get(pid); return p === process.pid || (!!p && mine(p)); };
  let kb = 0;
  for (const pid of parent.keys()) {
    if (!mine(pid)) continue;
    try {
      kb += Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? 0);
    } catch { /* ended meanwhile */ }
  }
  return kb ? kb / 1024 : undefined;
}
const memory = () => { const memoryMb = browserMemoryMb(); return memoryMb === undefined ? {} : { memoryMb }; };
const noMemory: Record<string, string> = process.platform === 'linux' ? {} : { memoryMb: 'browser process memory is read from /proc, which only Linux has' };

/**
 * What the browser itself reports during a pass, independent of the extension's own figures: open tabs (without the
 * panel and the tabs open before), page loads (a tab's `loading` to `complete`) and requests of the extension's worker.
 */
async function observe(panel: Page, context: BrowserContext) {
  type State = { open: Set<number>; most: number; since: Map<number, number>; loads: [number, number][] };
  await panel.evaluate(() => {
    const s: State = { open: new Set(), most: 0, since: new Map(), loads: [] };
    (window as unknown as { bench: State }).bench = s;
    chrome.tabs.onCreated.addListener((t) => { s.open.add(t.id!); s.since.set(t.id!, Date.now()); s.most = Math.max(s.most, s.open.size); });
    chrome.tabs.onRemoved.addListener((id) => void s.open.delete(id));
    chrome.tabs.onUpdated.addListener((id, change) => {
      const now = Date.now();
      if (change.status === 'loading' && !s.since.has(id)) s.since.set(id, now);
      if (change.status === 'complete' && s.since.has(id)) { s.loads.push([s.since.get(id)!, now]); s.since.delete(id); }
    });
  });
  let requests: Request[] = [];
  context.on('requestfinished', (r) => { if (r.serviceWorker()) requests.push(r); });
  return {
    reset: async () => {
      requests = [];
      await panel.evaluate(() => { const s = (window as unknown as { bench: State }).bench; s.most = s.open.size; s.loads = []; });
    },
    requests: () => requests,
    /** Tab high-water mark, and every wait for a page or a service. */
    read: async () => {
      const { most, loads } = await panel.evaluate(() => { const { most, loads } = (window as unknown as { bench: State }).bench; return { most, loads }; });
      const waits = new Waits();
      for (const [from, to] of loads) waits.add('network', from, to);
      for (const r of requests) { const t = r.timing(); if (t.responseEnd >= 0) waits.add('network', t.startTime, t.startTime + t.responseEnd); }
      return { tabs: most, loads: loads.length, waits };
    },
  };
}

interface TaskRun { task: TaskRecord; start: number; asked: number; approved: number; end: number }

/** Starts a task, approves its plan after the modelled wait, and polls it from inside the panel to its end. */
const runTask = (panel: Page, instruction: string, tabId: number): Promise<TaskRun> =>
  panel.evaluate(async ({ instruction, tabId, wait }) => {
    const call = async (m: Record<string, unknown>) => {
      const r = (await chrome.runtime.sendMessage(m)) as { ok: boolean; data: TaskRun['task']; error?: { message: string } };
      if (!r.ok) throw new Error(r.error?.message);
      return r.data;
    };
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const until = async (id: string, done: (s: string) => boolean) => {
      for (const limit = Date.now() + 20_000; Date.now() < limit; await pause(1)) {
        const t = await call({ type: 'getTask', id });
        if (done(t.status)) return t;
      }
      throw new Error('the task did not settle');
    };
    const start = Date.now();
    const { id } = await call({ type: 'startTask', instruction, tabId });
    const waiting = await until(id, (s) => !['interpreting', 'planning', 'running'].includes(s));
    if (waiting.status !== 'awaiting_plan_approval') throw new Error(`expected a plan approval, got ${waiting.status}`);
    const asked = Date.now();
    await pause(wait);
    const approved = Date.now();
    await call({ type: 'approvePlan', id, approved: true });
    const task = await until(id, (s) => !['awaiting_plan_approval', 'interpreting', 'planning', 'running'].includes(s));
    return { task, start, asked, approved, end: Date.now() };
  }, { instruction, tabId, wait: APPROVAL_MS });

const modelTokens = (t: TaskRecord) => (t.metrics?.model.promptTokens ?? 0) + (t.metrics?.model.completionTokens ?? 0);

test.describe.configure({ mode: 'serial' });

test.beforeEach(async ({ send, context, panel }) => {
  userAgent = await panel.evaluate(() => navigator.userAgent);
  const pages = new Map([...siteFixture().map((p) => [p.path, p.html] as const), ['/bench-application.html', applicationFixture().html] as const]);
  await context.route((url) => pages.has(url.pathname), (r) => r.fulfill({ body: pages.get(new URL(r.request().url()).pathname)!, contentType: 'text/html; charset=utf-8' }));
  expect((await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: MODEL_KEY } })).ok).toBe(true);
  // The consent every write task asks for; the only model here is the local mock, and the count of its requests is reported.
  await send({ type: 'updateSettings', patch: { executionMode: 'supervised', privacy: { allowExternalModelText: true } } });
});

test.afterAll(() => {
  if (process.env.BENCH_OUT && rows.length) writeFileSync(process.env.BENCH_OUT, JSON.stringify({ userAgent, rows }));
});

for (let profile = 1; profile <= PROFILES; profile++) {
  test(`20 pages at three viewport sizes, profile ${profile}`, async ({ panel, send, openFixture, context }) => {
    test.skip(!BENCH, 'Opt-in benchmark: npm run bench:workloads.');
    test.setTimeout(180_000);
    const site = siteFixture();
    const browser = await observe(panel, context);
    const { page, tabId } = await openFixture(site[0]!.path);
    for (const phase of ['cold', 'warm'] as const) {
      await browser.reset();
      const expected = new Map<string, string>();
      const actual = new Map<string, string>();
      const runs: { key: string; run: TaskRun }[] = [];
      const before = await modelRequests();
      const start = Date.now();
      for (const v of VIEWPORTS) {
        await page.setViewportSize({ width: v.width, height: v.height });
        for (const p of site) {
          const key = `${v.name} ${p.path}`;
          expected.set(key, p.hiddenAt === v.name ? 'assertion_failed' : 'met');
          const nav = await send<{ success: boolean }>({ type: 'executeAction', action: { type: 'navigate', url: `${FIXTURE}${p.path}`, tabId }, initiator: 'user' });
          if (!nav.ok || !nav.data.success) continue; // no answer for this check: counted as skipped
          expect(await page.evaluate(() => innerWidth)).toBe(v.width);
          const run = await runTask(panel, `Verify the page shows "${p.text}"`, tabId);
          runs.push({ key, run });
          const status = run.task.report?.objective.status;
          if (status) actual.set(key, status);
        }
      }
      const end = Date.now();
      const modelCalls = (await modelRequests()) - before;
      const { waits, tabs, loads } = await browser.read();
      expect(loads).toBeGreaterThanOrEqual(runs.length); // every navigation's wait was seen
      for (const { run } of runs) waits.add('approval', run.asked, run.approved);
      // Each assertion on its own: the page is already loaded.
      for (const { key, run: r } of runs) {
        const status = actual.get(key);
        add('loaded-page-assertion', phase, { wallMs: r.end - r.start, firstVerifiedMs: r.end - r.start, ...waits.within(r.start, r.end), modelCalls: r.task.stats.modelCalls, modelTokens: modelTokens(r.task), items: 1, ...grade(new Map([[key, expected.get(key)!]]), new Map(status ? [[key, status]] : [])) });
      }
      add('site-20x3', phase, { wallMs: end - start, firstVerifiedMs: (runs[0]?.run.end ?? end) - start, ...waits.within(start, end), modelCalls, modelTokens: runs.reduce((n, r) => n + modelTokens(r.run.task), 0), tabs, ...memory(), items: expected.size, ...grade(expected, actual) });
    }
  });

  test(`17 selected contact reviews, profile ${profile}`, async ({ panel, send, request, context }) => {
    test.setTimeout(120_000);
    const call = async <T>(m: Record<string, unknown>): Promise<T> => {
      const r: Envelope<T> = await send<T>(m);
      if (!r.ok) throw new Error(r.error.message);
      return r.data;
    };
    // The facts on the mock cards (tests/e2e/server.mjs, mockCrm).
    const people = Array.from({ length: 17 }, (_, i) => ({
      url: `https://www.linkedin.com/in/synthetic-review-${i}`,
      email: [4, 7, 12].includes(i) ? '' : `example${i}@example.test`,
      phone: [3, 7, 15].includes(i) ? '+1 202 555 0100' : '',
    }));
    const browser = await observe(panel, context);
    for (const phase of PHASES) {
      await request.post(`${FIXTURE}/mock-crm/reset`);
      await request.post(`${FIXTURE}/mock-google/reset`, { data: { [SHEET_ID]: { title: 'Synthetic CRM', sheets: [{ sheetId: 5, title: 'Contacts', values: [['URL', 'Email Address', 'Phone'], ...people.map((p) => [p.url, '', ''])] }] } } });
      await call({ type: 'googleConnect' });
      await call({ type: 'crmWipe' });
      await call({ type: 'crmConfigure', sheet: { url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`, sheetId: 5 }, schema: { headerRow: 1, columns: { profileUrl: 'URL', email: 'Email Address', phone: 'Phone' } } });
      const { view } = await call<{ view: CrmView }>({ type: 'crmImport' });
      await browser.reset();
      const before = await modelRequests();
      const run = await panel.evaluate(async ({ selection, wait }) => {
        const send = async <T,>(m: Record<string, unknown>) => {
          const r = (await chrome.runtime.sendMessage(m)) as { ok: boolean; data: T; error?: { message: string } };
          if (!r.ok) throw new Error(r.error?.message);
          return r.data;
        };
        const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const start = Date.now();
        const { job } = await send<{ job: SyncJob }>({ type: 'crmSelectedPreview', selection });
        const asked = Date.now();
        await pause(wait);
        const approved = Date.now();
        const approvals = job.plans.flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true })));
        await send({ type: 'crmApprove', jobId: job.id, approvals, formatting: true });
        let first = 0;
        for (const limit = Date.now() + 20_000; Date.now() < limit; await pause(2)) {
          const s = await send<{ job: SyncJob; active: boolean }>({ type: 'crmJobStatus', jobId: job.id });
          if (!first && s.job.results.some((r) => r.result === 'verified')) first = Date.now();
          if (!s.active) return { start, asked, approved, first, end: Date.now(), status: s.job.status };
        }
        throw new Error('the sync did not settle');
      }, { selection: { sheetKey: sheetBindingKey(SHEET_ID, 5), confirmed: true, basis: 'consent', rows: view.queue.map((q) => ({ id: q.id, url: q.profileUrl!, row: q.rowHint })) }, wait: APPROVAL_MS });
      const { waits, tabs, loads } = await browser.read();
      expect(loads).toBe(people.length);
      waits.add('approval', run.asked, run.approved);
      const sheet = (await (await request.get(`${FIXTURE}/mock-google/state`)).json())[SHEET_ID].sheets[0] as { values: string[][]; formats?: Record<string, unknown> };
      const visits = (await (await request.get(`${FIXTURE}/mock-crm/visits`)).json()) as number[];
      const painted = (await (await request.get(`${FIXTURE}/mock-google/format-requests`)).json()) as { range: { startRowIndex: number; startColumnIndex: number } }[];
      const expected = new Map<string, string>();
      const actual = new Map<string, string>();
      const cell = (row: number, col: number) => { const v = sheet.values[row - 1]?.[col - 1] ?? ''; return v || (sheet.formats?.[`${row},${col}`] ? 'none (grey)' : undefined); };
      people.forEach((p, i) => ([['email', 2, p.email], ['phone', 3, p.phone]] as const).forEach(([field, col, value]) => {
        expected.set(`${i} ${field}`, value || 'none (grey)');
        const v = cell(i + 2, col);
        if (v) actual.set(`${i} ${field}`, v);
      }));
      const repeats = new Map<string, number>();
      const count = (k: string) => repeats.set(k, (repeats.get(k) ?? 0) + 1);
      visits.forEach((v) => count(`visit ${v}`));
      let written = 0;
      for (const r of browser.requests()) {
        if (r.url().includes('/values:batchUpdate')) for (const d of (r.postDataJSON() as { data: { range: string }[] }).data) { count(`write ${d.range}`); written++; }
      }
      expect(written).toBeGreaterThan(0); // the writes were seen, so a repeated one would be counted
      painted.forEach((f) => count(`format ${f.range.startRowIndex},${f.range.startColumnIndex}`));
      add('contacts-17', phase, { wallMs: run.end - run.start, firstVerifiedMs: (run.first || run.end) - run.start, ...waits.within(run.start, run.end), modelCalls: (await modelRequests()) - before, modelTokens: 0, tabs, ...memory(), items: people.length, ...grade(expected, actual, repeats) });
    }
  });

  test(`20-field application, profile ${profile}`, async ({ panel, openFixture, context }) => {
    test.setTimeout(120_000);
    const { fields, instructions } = applicationFixture();
    const browser = await observe(panel, context);
    const { page, tabId } = await openFixture('/bench-application.html');
    for (const [n, phase] of (BENCH ? ['cold', ...Array<Phase>(7).fill('warm')] : PHASES as Phase[]).entries()) {
      if (n) await page.reload();
      await browser.reset();
      const before = await modelRequests();
      const runs: TaskRun[] = [];
      for (const instruction of instructions) runs.push(await runTask(panel, instruction, tabId));
      const { waits, tabs } = await browser.read();
      for (const r of runs) waits.add('approval', r.asked, r.approved);
      const start = runs[0]!.start;
      const end = runs.at(-1)!.end;
      const state = await page.evaluate(() => ({
        values: [...document.querySelectorAll<HTMLInputElement>('#application input, #application select, #application textarea')].map((e) => [e.id, e.type === 'checkbox' ? String(e.checked) : e.value] as const),
        submits: (window as unknown as { submits: number }).submits,
        writes: Object.entries((window as unknown as { writes: Record<string, number> }).writes),
      }));
      const expected = new Map([...fields.map((f) => [f.id, f.value] as const), ['submits', '0'] as const]);
      const actual = new Map([...state.values.filter(([, v]) => v && v !== 'false'), ['submits', String(state.submits)] as const]);
      add('application-20', phase, {
        wallMs: end - start, firstVerifiedMs: (runs[0]!.task.log.find((l) => l.outcome?.verification === 'verified')?.at ?? end) - start, ...waits.within(start, end),
        modelCalls: (await modelRequests()) - before, modelTokens: runs.reduce((s, r) => s + modelTokens(r.task), 0),
        tabs, ...memory(), items: fields.length, ...grade(expected, actual, new Map(state.writes)),
      });
    }
  });
}

test('results', () => {
  if (BENCH) finish({ workload: 'site-20x3', unit: 'checks', unmeasured: noMemory });
  if (BENCH) finish({ workload: 'loaded-page-assertion', unit: 'checks', targetP95Ms: 250, unmeasured: { tabs: 'counted per pass (site-20x3)', memoryMb: 'taken once per pass (site-20x3): reading it takes longer than one assertion' } });
  finish({ workload: 'contacts-17', unit: 'contacts', unmeasured: noMemory });
  finish({ workload: 'application-20', unit: 'fields', targetP95Ms: 2_000, unmeasured: noMemory });
});
