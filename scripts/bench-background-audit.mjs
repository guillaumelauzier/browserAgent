// Opt-in measurement (#347): the installed extension checks 12 synthetic pages
// one after the other in the open tab, and several at once in background tabs.
// Chromium is started without Playwright, which would make every tab report
// itself as visible: hidden tabs have slower timers and are not drawn.
// Loopback only; says nothing about a live site.
//   npm run bench:background-audit [-- quick_smoke|ux_audit]
// BENCH_REPS (3), BENCH_WATCH (3 seconds per page), BENCH_OUT=<file.json>.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';

const ROOT = resolve(import.meta.dirname, '..');
const EXTENSION = join(ROOT, 'dist-e2e');
const FIXTURE = 'http://127.0.0.1:4173';
const DEBUG = 'http://127.0.0.1:9333';
const KINDS = process.argv[2] ? [process.argv[2]] : ['quick_smoke', 'ux_audit'];
const REPS = Number(process.env.BENCH_REPS ?? 3);
const WATCH = Number(process.env.BENCH_WATCH ?? 3);
const PAGES = ['index', 'icons', 'results', 'ux-audit', 'contact', 'form-controls', 'country-select', 'routine', 'add-remove', 'ocr', 'slow-save', 'does-not-exist'].map((p) => `${FIXTURE}/${p}.html`);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length / 2) - 1];
const targets = async () => (await fetch(`${DEBUG}/json/list`)).json();

/** Runs code in one page or worker. Nothing is attached to the pages that are checked. */
async function attach(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  const waiting = new Map();
  let last = 0;
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    waiting.get(d.id)?.(d.result);
  };
  return {
    close: () => ws.close(),
    run: async (expression) => {
      const id = ++last;
      const r = await new Promise((done) => {
        waiting.set(id, done);
        ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
      });
      if (!r || r.exceptionDetails) throw new Error(r?.exceptionDetails.exception?.description ?? 'The browser gave no answer.');
      return r.result.value;
    },
  };
}

/** Chromium has extensions of its own; ours has a side panel. */
async function openPanel() {
  for (let i = 0; i < 60; i++) {
    await wait(500);
    for (const t of (await targets().catch(() => [])).filter((x) => x.type === 'service_worker')) {
      const worker = await attach(t);
      const url = await worker.run("chrome.runtime.getManifest().side_panel && chrome.runtime.getURL('sidepanel/index.html')").catch(() => undefined);
      if (url) await worker.run(`chrome.tabs.create({ url: ${JSON.stringify(url)} }).then(() => 1)`);
      worker.close();
      if (!url) continue;
      await wait(1_500);
      return attach((await targets()).find((x) => x.url === url));
    }
  }
  throw new Error('The extension did not start. Run "npm run build:e2e" first.');
}

const profile = mkdtempSync(join(tmpdir(), 'bia-bench-'));
const server = spawn(process.execPath, [join(ROOT, 'tests/e2e/server.mjs')], { env: { ...process.env, PORT: '4173' }, stdio: 'ignore' });
const browser = spawn(chromium.executablePath(), [
  '--remote-debugging-port=9333', `--user-data-dir=${profile}`, `--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`,
  '--no-first-run', '--no-proxy-server', ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), 'about:blank',
], { stdio: 'ignore' });
const gone = new Promise((r) => browser.once('exit', r));

try {
  const panel = await openPanel();
  const send = async (message) => {
    const r = await panel.run(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);
    if (!r.ok) throw new Error(r.error.message);
    return r.data;
  };
  const tabId = await panel.run(`chrome.tabs.create({ url: ${JSON.stringify(PAGES[0])}, active: true }).then((t) => t.id)`);
  await wait(1_000);
  const project = await send({
    type: 'projectSave', active: true,
    config: {
      name: 'Synthetic site', roles: [], icp: [], worksheets: [], limits: { maxPages: 50, maxActions: 200, maxMinutes: 10, maxModelCalls: 0 },
      environments: [{ id: 'test', label: 'Test', kind: 'test', sites: [{ origin: FIXTURE }], excludedPaths: [], allow: ['observe', 'navigate'] }],
    },
  });
  /** What the tabs of the run say about themselves. */
  const others = `chrome.tabs.query({}).then((all) => Promise.all(all.filter((t) => t.id !== ${tabId} && t.url.startsWith('${FIXTURE}')).map((t) => chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => document.visibilityState }).then((r) => r[0].result, () => undefined))))`;

  const measure = async (capability, background) => {
    const { preview } = await send({ type: 'capabilityReview', capability, projectId: project.id, environmentId: 'test', startUrls: PAGES, settings: { watchSeconds: WATCH, ...(background && { background }) } });
    const { id: planId, digest } = preview.plan;
    await send({ type: 'capabilityStart', planId, digest, tabId });
    let tabs = 0;
    for (;;) {
      await wait(500);
      const states = await panel.run(others);
      if (states.includes('visible')) throw new Error('A tab of the run was visible.');
      tabs = Math.max(tabs, states.length);
      const v = (await send({ type: 'capabilityOverview' })).runs.find((r) => r.planId === planId);
      if (v.status !== 'finished') {
        if (v.status === 'running' || v.status === 'waiting') continue;
        throw new Error(`The run did not finish: ${v.message}`);
      }
      if (v.endedAt === undefined) continue;
      if ((await panel.run(others)).length) throw new Error('A tab of the run was left open.');
      const titles = (l) => l.map((f) => f.title).sort();
      return { ms: v.endedAt - v.startedAt, tabs, done: v.items.filter((i) => i.state === 'completed').length, results: JSON.stringify([v.defects, v.hypotheses, v.untested].map(titles)), problems: v.defects.length };
    }
  };

  const out = [];
  for (const capability of KINDS) {
    const runs = { open: [], background: [] };
    for (let i = 0; i < REPS; i++) for (const back of i % 2 ? [true, false] : [false, true]) runs[back ? 'background' : 'open'].push(await measure(capability, back));
    const all = [...runs.open, ...runs.background];
    if (all.some((r) => r.done !== PAGES.length || r.results !== all[0].results)) throw new Error('The runs did not give the same results.');
    if (runs.background.some((r) => r.tabs > 3)) throw new Error('More than 3 tabs were open for one site.');
    const of = (rs) => ({ medianMs: median(rs.map((r) => r.ms)), minMs: Math.min(...rs.map((r) => r.ms)), maxMs: Math.max(...rs.map((r) => r.ms)), extraTabs: Math.max(...rs.map((r) => r.tabs)) });
    const [open, background] = [of(runs.open), of(runs.background)];
    out.push({ capability, pages: PAGES.length, watchSeconds: WATCH, reps: REPS, problems: all[0].problems, speedup: Math.round((open.medianMs / background.medianMs) * 10) / 10, open, background });
  }
  const result = { label: 'synthetic, loopback, installed extension, hidden tabs', cpu: cpus()[0]?.model, cores: cpus().length, out };
  console.log(`BENCH ${JSON.stringify(result, null, 2)}`);
  if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(result, null, 2));
  panel.close();
} finally {
  browser.kill();
  server.kill();
  await gone;
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
