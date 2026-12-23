/**
 * Scheduled against sequential page reads (issue #347): the controlled
 * 100-page site of tests/siteAuditFixture.ts, audited by the same item run
 * with `ItemRun.drive` and with `driveRun`.
 *
 * SYNTHETIC: Node, a loopback HTTP server with fixed delays, tabs that are
 * only counted, an in-memory run store. Not a live site, not Chromium and not
 * a measure of tab memory (read-scheduler-chromium.perf.test.ts loads the pages
 * in Chromium tabs).
 *
 * Fails on: other results, any request or action more than planned, more tabs
 * or requests at once than the limits, less than twice the throughput.
 * `npm run bench:reads`; BENCH_OUT=<file.json> writes the raw results.
 */
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { describe, expect, it } from 'vitest';
import { MemoryRecoveryRepository } from '../../src/recovery';
import { READ_LIMITS, ReadScheduler } from '../../src/scheduling';
import { FakeTabs, scope } from '../readSchedulerFixtures';
import { audit, PAGES, REPORTS, type Measured } from '../siteAuditFixture';

const RUNS = Number(process.env['BENCH_REPS'] ?? 5);
const quantile = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(q * xs.length) - 1)]!;
const median = (xs: number[]) => quantile(xs, 0.5);
const round = (x: number) => Math.round(x * 10) / 10;

describe('read scheduler (synthetic, loopback, Node)', () => {
  it('100 pages: same results, one request per page, no duplicate action, at least twice the throughput', async () => {
    await audit('sequential', new MemoryRecoveryRepository(), { scale: 0.1 }); // warm-up, both paths
    await audit('scheduled', new MemoryRecoveryRepository(), { scale: 0.1 });
    const all: Measured[] = [];
    for (let i = 0; i < RUNS; i++) for (const mode of i % 2 ? (['scheduled', 'sequential'] as const) : (['sequential', 'scheduled'] as const)) all.push(await audit(mode, new MemoryRecoveryRepository()));

    for (const m of all) {
      expect(m, m.mode).toMatchObject({ status: 'completed', requests: PAGES, uniquePages: PAGES, actions: REPORTS, duplicateActions: 0, actionsAtOnce: 1, tabsLeft: 0 });
      // The site's port differs between runs; it is only in the plan, not in the results.
      expect(m.results).toEqual(all[0]!.results);
      const limit = m.mode === 'scheduled' ? READ_LIMITS.perOrigin : 1;
      expect(m.peakTabs).toBeLessThanOrEqual(limit);
      expect(m.tabsOpened).toBeLessThanOrEqual(limit);
      expect(m.peakRequestsAtOnce).toBeLessThanOrEqual(limit);
    }
    const summary = (mode: Measured['mode']) => {
      const of = all.filter((m) => m.mode === mode);
      return {
        mode, runs: of.length, medianMs: round(median(of.map((m) => m.ms))), minMs: round(Math.min(...of.map((m) => m.ms))), maxMs: round(Math.max(...of.map((m) => m.ms))),
        pagesPerSecond: round((PAGES * 1000) / median(of.map((m) => m.ms))), readP50Ms: round(median(of.map((m) => quantile(m.readMs, 0.5)))), readP95Ms: round(median(of.map((m) => quantile(m.readMs, 0.95)))),
        peakTabs: Math.max(...of.map((m) => m.peakTabs)), peakRequestsAtOnce: Math.max(...of.map((m) => m.peakRequestsAtOnce)), requests: of[0]!.requests, actions: of[0]!.actions,
        peakNodeHeapMB: round(median(of.map((m) => m.peakMemoryMB))),
      };
    };
    const [sequential, scheduled] = [summary('sequential'), summary('scheduled')];
    const speedup = round(sequential.medianMs / scheduled.medianMs);
    const out = { label: 'synthetic, loopback HTTP, Node, no browser', node: process.version, cpu: cpus()[0]?.model, cores: cpus().length, speedup, sequential, scheduled };
    console.log(`BENCH ${JSON.stringify(out)}`);
    if (process.env['BENCH_OUT']) writeFileSync(process.env['BENCH_OUT'], JSON.stringify(out, null, 2));
    expect(sequential.medianMs / scheduled.medianMs).toBeGreaterThanOrEqual(2);
  });

  it('duplicate requests: 300 readers of 100 pages cause 100 reads', async () => {
    const tabs = new FakeTabs();
    const scheduler = new ReadScheduler({ authorize: async () => ({ ok: true }), tabs });
    let reads = 0;
    const got = await Promise.all(
      Array.from({ length: 300 }, (_, i) =>
        scheduler.read({ scope: scope(), grant: `run-${i % 3}`, url: `https://a.example.test/${i % 100}`, what: 'audit', read: async (ctx) => {
          reads++;
          await ctx.tab();
          await new Promise((r) => setTimeout(r, 1));
          return i % 100;
        } })),
    );
    expect(got).toEqual(Array.from({ length: 300 }, (_, i) => i % 100));
    expect(reads).toBe(100);
    expect(tabs.peak).toBe(READ_LIMITS.perOrigin);
    expect(scheduler.stats()).toMatchObject({ started: 100, joined: 200 });
    await scheduler.closeIdleTabs();
  });
});
