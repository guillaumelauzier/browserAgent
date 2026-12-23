import { cpus } from 'node:os';
import { quantile } from '../../src/qa/runtime/budgets';
import { expect, test } from './fixtures';
import { check, loadRuntime, startSite, tabIdOf } from './qaRuntimeSite';

// #352: what the page observer costs the page. The same fixed work runs with
// the observer off and on, alternating, in real Chromium on a synthetic local
// page. Nothing is asserted about time. `npm run bench:qa-runtime`.

const PAIRS = Number(process.env.BENCH_REPS ?? 40);

test.skip(!process.env.BENCH_E2E, 'Opt-in benchmark: npm run bench:qa-runtime.');

const stats = (xs: number[]) => ({ n: xs.length, p50: +quantile(xs, 0.5).toFixed(1), p95: +quantile(xs, 0.95).toFixed(1) });

test('page work with the observer off and on', async ({ panel, context }) => {
  test.setTimeout(10 * 60_000);
  const site = await startSite();
  await loadRuntime(panel);
  const page = await context.newPage();
  const url = `${site.url}/work.html`;
  const ms = { off: [] as number[], on: [] as number[], install: [] as number[], collect: [] as number[] };
  const round = async (on: boolean) => {
    await page.goto(url);
    const tabId = await tabIdOf(panel, url);
    const running = on ? check(panel, tabId, { clearedUrl: url, build: 'fixture-1', profile: { name: 'warm', how: 'cache kept' }, durationMs: 1_000, targets: [{ component: 'row-list', selector: '#list', kind: 'other' }] }) : undefined;
    await page.waitForTimeout(150);
    const took = await page.evaluate(() => (window as unknown as { work(): Promise<number> }).work());
    const result = await running;
    if (!result) return took;
    if (result.status !== 'complete') throw new Error(result.reason);
    expect(result.sample.sources.find((s) => s.source === 'layout-shift')!.kept).toBeGreaterThan(0);
    // The work must fit in the window, or the end of it would run unobserved.
    expect(took).toBeLessThan(800);
    ms.install.push(result.agent.installMs!);
    ms.collect.push(result.agent.collectMs!);
    return took;
  };
  await round(false);
  for (let i = 0; i < PAIRS; i++) {
    for (const on of i % 2 ? [true, false] : [false, true]) ms[on ? 'on' : 'off'].push(await round(on));
  }
  await site.close();
  console.log(
    `BENCH ${JSON.stringify({ bench: 'qa_runtime_overhead', synthetic: true, pairs: PAIRS, workMs: { off: stats(ms.off), on: stats(ms.on) }, pairedDifferenceMs: stats(ms.on.map((v, i) => v - ms.off[i]!)), observer: { installMs: stats(ms.install), collectMs: stats(ms.collect) }, cpu: cpus()[0]?.model, cpus: cpus().length, chromium: context.browser()?.version(), node: process.version })}`,
  );
});
