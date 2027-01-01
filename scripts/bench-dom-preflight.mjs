import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import assert from 'node:assert/strict';
// Probe and measure production modules on synthetic documents in real Chromium.
const [repo, out] = process.argv.slice(2);
if (!repo || !out) {
  console.error('Usage: node scripts/bench-dom-preflight.mjs <checkout-with-dependencies> <report.json>');
  process.exit(2);
}
const require = createRequire(resolve(repo, 'package.json'));
const { chromium } = require('playwright');
const { rolldown } = await import(resolve(repo, 'node_modules/rolldown/dist/index.mjs'));
await mkdir(dirname(out), { recursive: true });
const dir = await mkdtemp(resolve(dirname(out), '.bia-dom-profile-'));
await writeFile(resolve(dir, 'profile-entry.ts'), `
import {DOMInspector, RefRegistry} from ${JSON.stringify(resolve(repo, 'src/browser/dom/DOMInspector.ts'))};
import {PageObservations} from ${JSON.stringify(resolve(repo, 'src/browser/observation/PageObservations.ts'))};
import {probeProvider} from ${JSON.stringify(resolve(repo, 'src/agent/providers/localProviders.ts'))};
Object.assign(globalThis, {DOMInspector, RefRegistry, PageObservations, probeProvider});
`);
const bundle = await rolldown({ input: resolve(dir, 'profile-entry.ts') });
const code = (await bundle.generate({ format: 'iife' })).output[0].code;
function stats(samples) {
  const values = [...samples].sort((a, b) => a - b);
  const percentile = (fraction) => Number(values[Math.ceil(values.length * fraction) - 1].toFixed(2));
  return { n: values.length, p50: percentile(0.5), p95: percentile(0.95) };
}
// No existing profile, extension, website or model server is used by this diagnostic.
let browser;
try {
  const executablePath = process.env.BIA_PROFILE_CHROMIUM;
  browser = await chromium.launch(executablePath ? { executablePath } : {});
  const viewport = { width: 1200, height: 900 };
  const page = await browser.newPage({ viewport });
  await page.setContent('<style>form {width:1150px} label {display:block} .off {display:none} button {margin:3px}</style><main><h1>Directory</h1><form id="form"></form></main>');
  await page.addScriptTag({ content: code });
  const result = await page.evaluate(async () => {
    const form = document.getElementById('form');
    function setRows(n, gen) {
      form.innerHTML = '<section><h2>Records</h2>' + Array.from({length:n}, (_, i) =>
        '<div class="' + (i % 7 === 0 ? 'off' : '') + '"><label for="q' + i + '">Quantity ' + i + '</label><input id="q' + i + '" type="number" value="3"><button>Delete ' + i + '</button><span>Record ' + gen + '</span></div>'
      ).join('') + '<label>Secret <input type="password" value="synthetic-secret"></label></section>';
    }
    const rows = [];
    const snapshots = {};
    const scenarios = [
      { name: 'compact-750', rowCount: 750, options: { maxElements: 80 } },
      { name: 'query-750', rowCount: 750, options: { maxElements: 2000, includeHidden: true } },
      { name: 'small-12', rowCount: 12, options: { maxElements: 80 } },
    ];
    const repetitions = 42;
    for (const { name, rowCount, options } of scenarios) {
      setRows(rowCount, 0);
      const samples = [];
      const refs = new globalThis.RefRegistry(0);
      const inspector = new globalThis.DOMInspector(refs);
      let describes = 0;
      let style = 0;
      let boxes = 0;
      const describe = inspector.describe;
      const getStyle = window.getComputedStyle;
      const getBox = Element.prototype.getBoundingClientRect;
      inspector.describe = (...args) => {
        describes++;
        return describe.apply(inspector, args);
      };
      window.getComputedStyle = (...args) => {
        style++;
        return getStyle.apply(window, args);
      };
      Element.prototype.getBoundingClientRect = function () {
        boxes++;
        return getBox.call(this);
      };
      try {
        for (let i = 0; i < repetitions; i++) {
          const start = performance.now();
          const snapshot = inspector.snapshot(options);
          const elapsed = performance.now() - start;
          if (i === 0 || i >= 6) samples.push(elapsed);
          if (i === 0) {
            const { elements, viewport, truncated, frames, headings, sensitive } = snapshot;
            snapshots[name] = { elements: elements.map(({ ref, ...evidence }) => evidence), viewport, truncated, frames, headings, sensitive };
          }
        }
      } finally {
        window.getComputedStyle = getStyle;
        Element.prototype.getBoundingClientRect = getBox;
      }
      rows.push({
        name, cold: samples[0], warm: samples.slice(1), describesPerScan: describes / repetitions,
        computedStylesPerScan: style / repetitions, geometryReadsPerScan: boxes / repetitions,
      });
    }
    setRows(180, 0);
    const refs = new globalThis.RefRegistry(0);
    const inspector = new globalThis.DOMInspector(refs);
    const observations = new globalThis.PageObservations(inspector, document);
    const options = { maxElements: 80, reuse: { scope: 'synthetic' } };
    const dynamic = [];
    const validated = [];
    for (let wave = 0; wave < 100; wave++) {
      setRows(180, wave);
      let start = performance.now();
      const current = observations.read(options);
      dynamic.push(performance.now() - start);
      start = performance.now();
      const reused = observations.read(options);
      validated.push(performance.now() - start);
      if (current.reused || !reused.reused || JSON.stringify(current.elements) !== JSON.stringify(reused.elements)) {
        throw new Error('The reused snapshot did not match the fresh evidence.');
      }
    }
    observations.clear();
    const requests = [];
    const metadata = {
      '/api/tags': { models: [{ name: 'synthetic' }] },
      '/api/version': { version: 'synthetic' },
      '/api/show': { capabilities: ['tools'] },
      '/api/ps': { models: [] },
      '/v1/models': { data: [{ id: 'synthetic' }] },
    };
    for (const [port, mode] of [[11434, 'ready'], [8080, 'loading'], [8080, 'ready']]) {
      const wall = [];
      const calls = [];
      for (let rep = 0; rep < 12; rep++) {
        let count = 0;
        const fetcher = async (url) => {
          count++;
          await new Promise((resolve) => setTimeout(resolve, 14));
          const path = new URL(url).pathname;
          const status = path === '/health' && mode === 'loading' ? 503 : 200;
          return new Response(JSON.stringify(metadata[path] ?? {}), { status });
        };
        const start = performance.now();
        const probe = await globalThis.probeProvider({ baseUrl: `http://127.0.0.1:${port}/v1`, model: 'synthetic' }, fetcher);
        if (probe.status !== mode) throw new Error(`Unexpected probe status: ${probe.status}`);
        wall.push(performance.now() - start);
        calls.push(count);
      }
      requests.push({ port, mode, wall, calls });
    }
    return { rows, snapshots, dynamic, validated, retainedRefs: refs.byRef.size, requests };
  });
  const multiContext = await browser.newContext({ viewport });
  const tabs = await Promise.all(Array.from({ length: 8 }, () => multiContext.newPage()));
  await Promise.all(tabs.map(async (tab) => {
    await tab.setContent('<form id="f"></form>');
    await tab.addScriptTag({ content: code });
    await tab.evaluate(() => {
      document.getElementById('f').innerHTML = Array.from({ length: 450 }, (_, i) => `<button>Open ${i}</button>`).join('');
      globalThis.syntheticInspector = new globalThis.DOMInspector(new globalThis.RefRegistry(0));
    });
  }));
  const cdpSessions = await Promise.all(tabs.map((tab) => multiContext.newCDPSession(tab)));
  const multiWall = [];
  for (let i = 0; i < 30; i++) {
    const start = performance.now();
    const counts = await Promise.all(tabs.map((tab) => tab.evaluate(() => globalThis.syntheticInspector.snapshot({ maxElements: 40 }).truncated)));
    assert(counts.every((count) => count === 410));
    multiWall.push(performance.now() - start);
  }
  await Promise.all(cdpSessions.map((session) => session.send('HeapProfiler.collectGarbage')));
  const heaps = await Promise.all(cdpSessions.map((session) => session.send('Runtime.getHeapUsage')));
  await multiContext.close();

  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: repo, encoding: 'utf8' }).trim();
  const summary = {
    revision: sha + (dirty ? '-dirty' : ''), platform: process.platform, arch: process.arch, chromium: browser.version(),
    rows: result.rows.map(({ warm, ...row }) => ({ ...row, warm: stats(warm) })),
    dynamic: stats(result.dynamic),
    validated: stats(result.validated),
    retainedRefs: result.retainedRefs,
    multi: { ...stats(multiWall.slice(4)), activeTabs: tabs.length, heapUsedBytesPerTab: stats(heaps.map((heap) => heap.usedSize)) },
    provider: result.requests.map(({ wall, ...request }) => ({ ...request, wall: stats(wall) })),
  };
  // Compare exact evidence without exporting the page, values, names or tab addresses.
  const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
    : value;
  const evidence = Object.fromEntries(Object.entries(result.snapshots).map(([name, snapshot]) => [
    name, createHash('sha256').update(JSON.stringify(canonical(snapshot))).digest('hex'),
  ]));
  await writeFile(out, JSON.stringify({ summary, evidence }, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await browser?.close();
  await rm(dir, { recursive: true, force: true });
}
