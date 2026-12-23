// @vitest-environment node
/**
 * #357: cost of planning, deciding, comparing and the project overview around
 * a runner that answers at once. Nothing is asserted about time. Synthetic
 * runs, Node with fake-indexeddb; not an in-browser measurement, and it says
 * nothing about how long a real retest takes. `npm run bench:qa-retests`.
 */
import 'fake-indexeddb/auto';
import { cpus } from 'node:os';
import { expect, it } from 'vitest';
import { PROJECT } from '../fixtures/qa/observations';
import { CONDITIONS, FOUND, retestHarness, savedRun } from '../fixtures/qa/retestHarness';

const RUNS = 20;
const FINDINGS = 50;
const SAVED = 10;
const DAY = 86_400_000;
const pct = (xs: number[], p: number) => +[...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!.toFixed(1);

it('plans, runs, compares and lists', async () => {
  const times: Record<string, number[]> = {};
  const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const t = performance.now();
    const out = await work();
    (times[name] ??= []).push(performance.now() - t);
    return out;
  };
  const checks = (over = {}) => Array.from({ length: FINDINGS }, (_, i) => ({ component: `part-${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`, ...over }));
  for (let n = 0; n < RUNS; n++) {
    const h = await retestHarness(checks(), { checksPerRun: FINDINGS });
    for (let i = 2; i <= SAVED; i++) {
      await h.runs.saveRun(await savedRun(`run-${i}`, FOUND + i * 60_000 * 5, checks({ build: `build-${40 + i}`, failures: 0 })));
      await h.service.saveConditions(`run-${i}`, CONDITIONS);
    }
    h.site.build = 'build-99';
    const input = { runId: 'run-1', build: 'build-99' };
    const p = await timed('plan', () => h.service.plan(input));
    expect(p.items).toHaveLength(FINDINGS);
    await timed('run_without_browser', async () => (await h.service.start(input, p.digest), await h.service.idle()));
    expect((await h.store.history(PROJECT)).filter((e) => e.outcome === 'fixed')).toHaveLength(FINDINGS);
    h.clock.now += DAY;
    await timed('compare', () => h.service.compare('run-1', 'run-2'));
    const fresh = h.start();
    await timed('projects_first', () => fresh.portfolio());
    await timed('projects_again', () => fresh.portfolio());
  }
  const ms = Object.fromEntries(Object.entries(times).map(([k, xs]) => [k, { p50: pct(xs, 50), p95: pct(xs, 95) }]));
  console.log(`BENCH ${JSON.stringify({ bench: 'qa_retests', synthetic: true, findings: FINDINGS, savedRuns: SAVED, runs: RUNS, ms, cpu: cpus()[0]?.model, cores: cpus().length, node: process.version })}`);
}, 300_000);
