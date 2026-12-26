/**
 * #372: long and mixed work in the installed extension, on synthetic pages and local mocks: a stopped worker, two
 * projects at once, a slow model provider, and Stop. One pass runs with the normal E2E suite and must keep the fixed
 * limits of tests/perf/budgets/workloads.json. `npm run bench:workloads` repeats it and records the times.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import type { BrowserContext, Page } from '@playwright/test';
import { overBudget } from '../../scripts/workload-budgets.mjs';
import type { CapabilityOverview, CapabilityRunView } from '../../src/capabilities/types';
import type { JobRecord } from '../../src/jobs/types';
import type { ProjectProfile } from '../../src/projects/types';
import type { Envelope } from '../../src/shared/types/messages';
import { grade, resultRow, Waits, type ResultRow, type Sample } from '../perf/workloadStats';
import { expect, FIXTURE, FIXTURE_LOCALHOST, test } from './fixtures';

const REPEAT = process.env.BENCH_E2E ? 5 : 1;
/** In the pages and the table, and never needed for the work: it must not be sent or stored. */
const PRIVATE = 'SYNTHETIC-PRIVATE-7Q2';
const rows: ResultRow[] = [];
let userAgent = '';

const noMemory = 'taken by the five workloads of the same browser';
function finish(workload: string, unit: string, samples: Sample[]) {
  // The first pass is in a new browser profile; the others follow in the same one.
  for (const [phase, some] of [['cold', samples.slice(0, 1)], ['warm', samples.slice(1)]] as const) {
    if (!some.length) continue;
    rows.push(resultRow({ workload, phase, runtime: 'chromium', unit, samples: some, unmeasured: { memoryMb: noMemory } }));
    console.log(`BENCH ${JSON.stringify(rows.at(-1))}`);
  }
  // The benchmark writes its file first; bench-workloads.mjs then applies the same limits.
  if (!process.env.BENCH_E2E) expect(overBudget({ rows: rows.filter((r) => r.workload === workload) })).toEqual([]);
}
test.beforeEach(async ({ panel }) => {
  userAgent = await panel.evaluate(() => navigator.userAgent);
});
test.afterAll(() => {
  if (process.env.BENCH_SCENARIOS_OUT && rows.length) writeFileSync(process.env.BENCH_SCENARIOS_OUT, JSON.stringify({ userAgent, rows }));
});

type Send = <T>(m: Record<string, unknown>) => Promise<Envelope<T>>;
const caller = (send: Send) => async <T,>(m: Record<string, unknown>): Promise<T> => {
  const r = await send<T>(m);
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
};
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, limitMs = 40_000): Promise<T> {
  for (const end = Date.now() + limitMs; Date.now() < end; await pause(15)) {
    const v = await read();
    if (done(v)) return v;
  }
  throw new Error('it did not settle');
}

/* ---- Project runs ---- */

const html = (title: string, extra = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>${extra}</head><body><h1>${title}</h1><p>${PRIVATE}</p></body></html>`;
/** Truth: the first page has a missing script, the second answers 404, the rest are fine. */
const DEFECTS = ['Page files are missing', 'Page answers with an error'];
const sitePages = (site: string, n: number) => Array.from({ length: n }, (_, i) => `/bench-run/${site}-${i + 1}.html`);

interface Site { name: string; origin: string; paths: string[]; delayMs?: number }

test.describe('project runs', () => {
  const setUp = async (send: Send, context: BrowserContext, projects: Site[]) => {
    const call = caller(send);
    const loads = new Map<string, number>();
    const waits = new Waits();
    await context.route((u) => u.pathname.startsWith('/bench-run/'), async (r) => {
      const { pathname, origin } = new URL(r.request().url());
      const p = projects.find((x) => x.paths.includes(pathname) && x.origin === origin);
      if (!p) return r.fulfill({ status: 404, body: '' });
      loads.set(origin + pathname, (loads.get(origin + pathname) ?? 0) + 1);
      const from = Date.now();
      await pause(p.delayMs ?? 0);
      const i = p.paths.indexOf(pathname);
      await r.fulfill({ status: i === 1 ? 404 : 200, contentType: 'text/html; charset=utf-8', body: html(`${p.name} ${i + 1}`, i === 0 ? `<script src="/bench-run/${p.name}-missing.js"></script>` : '') });
      waits.add('network', from, Date.now());
    });
    const started: (Site & { id: string; tab: Page })[] = [];
    for (const p of projects) {
      const saved = await call<ProjectProfile>({
        type: 'projectSave', active: true,
        config: { name: `Bench ${p.name}`, roles: [], icp: [], worksheets: [], limits: { maxPages: 20, maxActions: 40, maxMinutes: 5, maxModelCalls: 0 }, environments: [{ id: 'test', label: 'Test', kind: 'test', sites: [{ origin: p.origin }], excludedPaths: [], allow: ['observe', 'navigate'] }] },
      });
      const tab = await context.newPage();
      await tab.goto(`${p.origin}/index.html`);
      started.push({ ...p, id: saved.id, tab });
    }
    const start = async (p: Site & { id: string }, panel: Page) => {
      const tabId = await panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))!.id!, `${p.origin}/`);
      const r = await call<{ preview: { plan: { id: string; digest: string } } }>({ type: 'capabilityReview', capability: 'quick_smoke', projectId: p.id, environmentId: 'test', startUrls: p.paths.map((x) => p.origin + x), settings: { watchSeconds: 1 } });
      const { id, digest } = r.preview.plan;
      await call({ type: 'capabilityStart', planId: id, digest, tabId });
      return id;
    };
    const view = async (planId: string) => (await call<CapabilityOverview>({ type: 'capabilityOverview' })).runs.find((r) => r.planId === planId)!;
    return { projects: started, loads, waits, start, view };
  };
  /** What a run must end with: every page done, and exactly the two known defects on its own pages. */
  const judge = (p: { name: string; paths: string[] }, v: CapabilityRunView, expected: Map<string, string>, actual: Map<string, string>) => {
    p.paths.forEach((path, i) => {
      expected.set(`${p.name} ${path}`, 'completed');
      const item = v.items[i];
      if (item && item.state !== 'waiting') actual.set(`${p.name} ${path}`, item.state);
    });
    DEFECTS.forEach((title, i) => {
      expected.set(`${p.name} ${title}`, p.paths[i]!);
      const f = v.defects.find((d) => d.title === title);
      if (f) actual.set(`${p.name} ${title}`, f.routes.join());
    });
    expected.set(`${p.name} other findings`, '0');
    actual.set(`${p.name} other findings`, String(v.defects.length - DEFECTS.filter((t) => v.defects.some((d) => d.title === t)).length));
  };
  const done = (v: CapabilityRunView) => v.endedAt !== undefined;
  const stored = (panel: Page) => panel.evaluate(async () => {
    const all = [JSON.stringify(await chrome.storage.local.get())];
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((ok, no) => { const r = indexedDB.open(name!); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
      for (const s of db.objectStoreNames) all.push(JSON.stringify(await new Promise((ok, no) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); })));
      db.close();
    }
    return all.join('\n');
  });

  test('a stopped worker continues: nothing lost, no finished page loaded again', async ({ context, panel, send }) => {
    test.setTimeout(40_000 * REPEAT);
    const p = { name: 'restart', origin: FIXTURE, paths: sitePages('restart', 4) };
    const w = await setUp(send, context, [p]);
    const samples: Sample[] = [];
    const recovery: number[] = [];
    for (let i = 0; i < REPEAT; i++) {
      w.loads.clear();
      const from = Date.now();
      const planId = await w.start(w.projects[0]!, panel);
      const partial = await until(() => w.view(planId), (v) => v.items[1]!.state === 'completed');
      const first = Date.now();
      // The first results are there while the rest is still open.
      expect(partial.status).toBe('running');
      expect(partial.defects.map((d) => d.title)).toEqual(expect.arrayContaining(DEFECTS));
      const cdp = await context.newCDPSession(panel);
      await cdp.send('ServiceWorker.enable');
      await cdp.send('ServiceWorker.stopAllWorkers');
      await cdp.detach();
      const stoppedAt = Date.now();
      await until(() => w.view(planId), (v) => v.items[2]!.state === 'completed');
      recovery.push(Date.now() - stoppedAt);
      const v = await until(() => w.view(planId), done);
      const end = Date.now();
      const expected = new Map<string, string>();
      const actual = new Map<string, string>();
      judge(p, v, expected, actual);
      // Only the page that was cut off may be read a second time.
      const finished = new Map([...w.loads].filter(([url]) => !url.endsWith(p.paths[2]!)));
      expect(w.loads.get(p.origin + p.paths[2]!)).toBeLessThanOrEqual(2);
      samples.push({ wallMs: end - from, firstVerifiedMs: first - from, ...w.waits.within(from, end), modelCalls: 0, modelTokens: 0, tabs: 1, items: p.paths.length, ...grade(expected, actual, finished) });
    }
    console.log(`BENCH restart: next page after the stop, ms: ${recovery.join(', ')}`);
    finish('run-after-restart', 'pages', samples);
    expect(await stored(panel)).not.toContain(PRIVATE);
  });

  test('two projects at once: each run keeps to its own pages and findings, and a slow site does not hold the other', async ({ context, panel, send }) => {
    test.setTimeout(40_000 * REPEAT);
    const fast = { name: 'fast', origin: FIXTURE, paths: sitePages('fast', 3) };
    const slow = { name: 'slow', origin: FIXTURE_LOCALHOST, paths: sitePages('slow', 3), delayMs: 1_500 };
    const w = await setUp(send, context, [fast, slow]);
    const samples: Sample[] = [];
    for (let i = 0; i < REPEAT; i++) {
      w.loads.clear();
      const from = Date.now();
      const [a, b] = [await w.start(w.projects[1]!, panel), await w.start(w.projects[0]!, panel)];
      let first = 0;
      const quick = await until(() => w.view(b), (v) => { if (!first && v.items[0]!.state === 'completed') first = Date.now(); return done(v); });
      // Started last and finished first.
      expect((await w.view(a)).endedAt).toBeUndefined();
      const late = await until(() => w.view(a), done);
      const end = Date.now();
      const expected = new Map<string, string>();
      const actual = new Map<string, string>();
      judge(slow, late, expected, actual);
      judge(fast, quick, expected, actual);
      expect([quick.projectId, late.projectId]).toEqual([w.projects[0]!.id, w.projects[1]!.id]);
      expect(JSON.stringify(quick)).not.toContain('slow');
      expect(JSON.stringify(late)).not.toContain('fast');
      samples.push({ wallMs: end - from, firstVerifiedMs: first - from, ...w.waits.within(from, end), modelCalls: 0, modelTokens: 0, tabs: 2, items: 6, ...grade(expected, actual, w.loads) });
    }
    finish('two-projects', 'pages', samples);
    expect(await stored(panel)).not.toContain(PRIVATE);
  });
});

/* ---- A table job on a slow model provider ---- */

test.describe('slow provider', () => {
  /** Stands before the mock model and answers late. It sees everything the extension sends to a provider. */
  let provider: Server;
  let requests: { from: number; to: number; body: string; cutOff?: true }[] = [];
  const stopDelayMs = 5_000;
  let delayMs = 0;
  test.beforeAll(async () => {
    provider = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c)).on('end', () => void (async () => {
        const body = Buffer.concat(parts).toString();
        const seen: (typeof requests)[number] = { from: Date.now(), to: Date.now(), body };
        res.on('close', () => { if (!res.writableFinished) seen.cutOff = true; });
        if (req.method === 'POST') {
          const delay = delayMs;
          if (delay === stopDelayMs) {
            // Establish a dedicated, unfinished response before signalling readiness.
            // JSON whitespace starts the body without delivering the answer. Stop
            // must close this response, even if the browser reuses other sockets.
            res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
            res.write(' ');
          }
          requests.push(seen);
          await pause(delay);
          if (res.destroyed) return;
        }
        const r = await fetch(FIXTURE + req.url!, { method: req.method!, ...(req.method === 'POST' && { body, headers: { 'content-type': 'application/json' } }) });
        const text = await r.text();
        if (!res.destroyed) {
          if (!res.headersSent) res.writeHead(r.status, { 'content-type': 'application/json' });
          res.end(text);
        }
        seen.to = Date.now();
      })().catch(() => res.destroy()));
    });
    await new Promise<void>((ok) => provider.listen(0, '127.0.0.1', ok));
  });
  test.afterAll(() => new Promise<void>((ok) => { provider.closeAllConnections(); provider.close(() => ok()); }));

  const PAGES = [['contact.html', 'Fixture: Contact'], ['results.html', 'Fixture: Results'], ['canvas.html', 'Fixture: Canvas'], ['form-controls.html', 'Fixture: Form controls']] as const;
  /** Starts the job and approves its plan. The third column is not part of the job. */
  const startJob = async (send: Send, tabId: number) => {
    const call = caller(send);
    await call({ type: 'updateProvider', patch: { baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, model: 'mock-model', apiKey: 'bench-slow' } });
    await call({ type: 'updateSettings', patch: { executionMode: 'supervised', privacy: { allowExternalModelText: true } } });
    const { id: tableId } = await call<{ id: string }>({ type: 'tableImport', name: 'Bench', text: ['url,title,Private note', ...PAGES.map(([p]) => `${FIXTURE}/${p},,${PRIVATE}`)].join('\n') });
    const { id } = await call<JobRecord>({
      type: 'jobCreate',
      config: {
        source: { kind: 'local', tableId, name: 'Bench' }, headerRow: 1, mode: 'agent', instruction: 'SHEETROW: open {{url}} and remember its page title as title', statusColumn: 'new', overwrite: false, reprocess: false, tabId,
        columns: [{ index: 1, header: 'url', variable: 'url', role: 'input' }, { index: 2, header: 'title', variable: 'title', role: 'output' }, { index: 3, header: 'Private note', variable: 'private_note', role: 'ignore' }],
      },
    });
    const job = async () => (await call<JobRecord[]>({ type: 'jobsList' })).find((j) => j.id === id)!;
    const table = async () => (await call<{ csv: string }>({ type: 'tableExport', id: tableId })).csv.trim().split(/\r?\n/).slice(1).map((l) => l.split(','));
    await until(job, (j) => j.status === 'awaiting_plan_approval');
    const asked = Date.now();
    await call({ type: 'jobApprovePlan', id, approved: true });
    return { id, job, table, asked, approved: Date.now(), call };
  };

  test('results arrive row by row, and waiting for the provider is told apart from local time', async ({ send, openFixture }) => {
    test.setTimeout(60_000 * REPEAT);
    const { tabId } = await openFixture('/index.html');
    delayMs = 250;
    const samples: Sample[] = [];
    for (let i = 0; i < REPEAT; i++) {
      requests = [];
      const from = Date.now();
      const j = await startJob(send, tabId);
      await until(j.job, (r) => r.stats.done >= 1);
      const first = Date.now();
      const early = await j.table();
      expect([early[0]![1], early[0]![3], early[3]![3] ?? '']).toEqual([PAGES[0][1], 'done', '']);
      const last = await until(j.job, (r) => !['preparing', 'awaiting_plan_approval', 'running'].includes(r.status));
      const end = Date.now();
      expect(last.status).toBe('completed');
      const table = await j.table();
      const expected = new Map(PAGES.map(([p, title]) => [p as string, `${title}|done`]));
      const actual = new Map(PAGES.flatMap(([p], n) => (table[n]?.[3] ? [[p as string, `${table[n][1]}|${table[n][3]}`] as const] : [])));
      const waits = new Waits();
      for (const r of requests) waits.add('network', r.from, r.to);
      waits.add('approval', j.asked, j.approved);
      expect(requests.filter((r) => r.body.includes(PRIVATE))).toEqual([]);
      const tokens = requests.reduce((n, r) => n + Math.ceil(r.body.length / 3.5), 0);
      samples.push({ wallMs: end - from, firstVerifiedMs: first - from, ...waits.within(from, end), modelCalls: requests.length, modelTokens: tokens, tabs: 1, items: PAGES.length, ...grade(expected, actual) });
    }
    finish('slow-provider-job', 'rows', samples);
  });

  test('Stop ends the wait for a slow answer, keeps what is done and starts nothing more', async ({ send, openFixture }) => {
    test.setTimeout(60_000 * REPEAT);
    const { tabId } = await openFixture('/index.html');
    const samples: Sample[] = [];
    for (let i = 0; i < REPEAT; i++) {
      requests = [];
      delayMs = 0;
      const j = await startJob(send, tabId);
      delayMs = 100;
      await until(j.job, (r) => r.stats.done >= 1);
      delayMs = stopDelayMs;
      const before = requests.length;
      await until(async () => requests.length, (n) => n > before);
      // Pin the delayed POST and the count before Stop. Looking up the last
      // request after Stop could grade a different call and hide an extra POST.
      const waiting = requests[before]!;
      expect(waiting.cutOff).toBeUndefined();
      const sent = before + 1;
      const from = Date.now();
      await j.call({ type: 'jobStop', id: j.id });
      await until(j.job, (r) => r.status === 'stopped');
      const end = Date.now();
      const kept = await j.table();
      delayMs = 0;
      await pause(700);
      const expected = new Map([['the waiting request', 'cut off'], ['first row', `${PAGES[0][1]}|done`], ['requests after Stop', '0'], ['table after Stop', JSON.stringify(kept)], ['last row', '']]);
      const table = await j.table();
      const actual = new Map([['the waiting request', waiting.cutOff ? 'cut off' : 'still open'], ['first row', `${table[0]![1]}|${table[0]![3]}`], ['requests after Stop', String(requests.length - sent)], ['table after Stop', JSON.stringify(table)], ['last row', table[3]![3] ?? '']]);
      // Log only the check names. Never print request bodies or table contents.
      const mismatches = [...expected.keys()].filter(key => expected.get(key) !== actual.get(key));
      if (mismatches.length) console.error('stop-slow-job mismatches:', mismatches);
      samples.push({ wallMs: end - from, activeMs: end - from, firstVerifiedMs: end - from, approvalMs: 0, networkMs: 0, overlapMs: 0, modelCalls: 0, modelTokens: 0, tabs: 1, items: 1, ...grade(expected, actual) });
    }
    finish('stop-slow-job', 'stops', samples);
    // Far below the five seconds the provider would have taken.
    for (const s of samples) expect(s.wallMs).toBeLessThan(2_500);
  });
});
