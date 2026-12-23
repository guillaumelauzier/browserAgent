/**
 * #355: cost of the QA report formats and the local store. 1,000 synthetic
 * observations in 50 findings. Nothing is asserted about time. Synthetic, Node
 * with fake-indexeddb; not an in-browser measurement. `npm run bench:qa-reports`.
 */
import 'fake-indexeddb/auto';
import { cpus } from 'node:os';
import { expect, it } from 'vitest';
import { FORMATS, exportReport } from '../../src/qa/report/export';
import { readReport } from '../../src/qa/report/json';
import { buildReport } from '../../src/qa/report/view';
import { QaReportStore, openQaDatabase } from '../../src/qa/store/QaReportStore';
import { kept } from '../fixtures/qa/observations';
import { makeRun } from '../fixtures/qa/reportRun';

const RUNS = 20;
const VIEWPORTS = [320, 390, 768, 1280];
const observations = Array.from({ length: 1_000 }, (_, i) =>
  kept({ id: `obs-${i}`, rule: `rule-${i % 50}`, viewport: { width: VIEWPORTS[Math.floor(i / 50) % 4]!, height: 800 }, observedAt: i, evidence: [{ kind: 'text', ref: 'log-1', text: `Saving failed. ${'Request finished without a body. '.repeat(20)}` }] }),
);
const pct = (xs: number[], p: number) => +[...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!.toFixed(1);

it('views, exports, reads back and stores a run of 1,000 observations', async () => {
  const run = await makeRun({}, observations);
  const times: Record<string, number[]> = {};
  const timed = async <T>(name: string, work: () => T | Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const out = await work();
    (times[name] ??= []).push(performance.now() - t0);
    return out;
  };
  const bytes: Record<string, number> = {};
  for (let i = 0; i < RUNS; i++) {
    const view = await timed('view', () => buildReport(run));
    expect(view.totals).toMatchObject({ findings: 50, repeats: 950 });
    for (const format of FORMATS) bytes[format] = (await timed(format, () => exportReport(run, [], {}, format))).text.length;
    const json = exportReport(run, [], {}, 'json').text;
    const back = await timed('import', () => readReport(json, 1));
    expect(back.ok && back.run.leftOut).toBe(0);
    const store = new QaReportStore({ getDb: () => db });
    const db = openQaDatabase(`bench-${i}`);
    await timed('save', () => store.saveRun(run));
    await timed('open first', () => store.getRun('run-1'));
    await timed('open again', () => store.getRun('run-1'));
  }
  const ms = Object.fromEntries(Object.entries(times).map(([k, xs]) => [k, { p50: pct(xs, 50), p95: pct(xs, 95) }]));
  console.log(`BENCH ${JSON.stringify({ bench: 'qa_reports', synthetic: true, observations: 1_000, findings: 50, runs: RUNS, bytes, ms, cpu: cpus()[0]?.model, node: process.version })}`);
});
