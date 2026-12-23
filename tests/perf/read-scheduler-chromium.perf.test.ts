import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { chromium, type Page } from '@playwright/test';
import { expect, it } from 'vitest';
import { MemoryRecoveryRepository } from '../../src/recovery';
import { FakeTabs } from '../readSchedulerFixtures';
import { audit, PAGES, REPORTS, type AuditBrowser, type Measured } from '../siteAuditFixture';
import type { ReadScope } from '../../src/scheduling';

// Opt-in measurement (#347): the controlled 100-page site loaded in real
// Chromium tabs, one after the other and through the read scheduler. The
// scheduler runs in Node and drives the tabs through Playwright: it is not
// wired into the extension. Loopback only.
//   BENCH_E2E=1 npm run bench:reads
// BENCH_BROWSER_OUT=<file.json> writes the results.

const RUNS = Number(process.env['BENCH_REPS'] ?? 3);
const quantile = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(q * xs.length) - 1)]!;
const round = (x: number) => Math.round(x * 10) / 10;

/** Proportional memory (PSS) of a process and everything below it, in MB. Linux only. */
function treeMemoryMB(root: number): number {
  const children = new Map<number, number[]>();
  for (const d of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try {
      const ppid = Number(readFileSync(`/proc/${d}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[1]);
      children.set(ppid, [...(children.get(ppid) ?? []), Number(d)]);
    } catch { /* it has ended */ }
  }
  let kb = 0;
  const visit = (pid: number) => {
    try {
      kb += Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? 0);
    } catch { /* it has ended */ }
    for (const c of children.get(pid) ?? []) visit(c);
  };
  visit(root);
  return kb / 1024;
}

class ChromiumTabs extends FakeTabs {
  readonly pages = new Map<number, Page>();
  constructor(private readonly newPage: () => Promise<Page>) {
    super();
  }
  override async open(s: ReadScope) {
    const id = await super.open(s);
    this.pages.set(id, await this.newPage());
    return id;
  }
  override async close(id: number) {
    await this.pages.get(id)?.close();
    this.pages.delete(id);
    return super.close(id);
  }
}

it.skipIf(!process.env['BENCH_E2E'])('100 pages in Chromium tabs: sequential and scheduled', async () => {
  const all: Measured[] = [];
  for (let i = 0; i < RUNS; i++) {
    for (const mode of i % 2 ? (['scheduled', 'sequential'] as const) : (['sequential', 'scheduled'] as const)) {
      // A new browser each time, so one run does not leave memory to the next.
      const server = await chromium.launchServer({ args: ['--no-proxy-server'] });
      const browser = await chromium.connect(server.wsEndpoint());
      const context = await browser.newContext();
      await context.newPage();
      const tabs = new ChromiumTabs(() => context.newPage());
      const reader: AuditBrowser = {
        tabs,
        read: async (tabId, url) => {
          const page = tabs.pages.get(tabId)!;
          await page.goto(url, { waitUntil: 'load' });
          return page.evaluate(() => ({ title: document.title, headings: document.querySelectorAll('h1').length, links: [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')!), size: document.querySelectorAll('p').length }));
        },
        memoryMB: () => treeMemoryMB(server.process().pid!),
      };
      all.push(await audit(mode, new MemoryRecoveryRepository(), { browser: reader }));
      await browser.close();
      await server.close();
    }
  }
  for (const m of all) {
    expect(m).toMatchObject({ status: 'completed', actions: REPORTS, duplicateActions: 0, tabsLeft: 0 });
    expect(m.results).toEqual(all[0]!.results);
    expect(m).toMatchObject({ requests: PAGES, uniquePages: PAGES });
  }
  const summary = (mode: Measured['mode']) => {
    const of = all.filter((m) => m.mode === mode);
    const med = (f: (m: Measured) => number) => round(quantile(of.map(f), 0.5));
    return { mode, runs: of.length, medianMs: med((m) => m.ms), minMs: round(Math.min(...of.map((m) => m.ms))), maxMs: round(Math.max(...of.map((m) => m.ms))), readP50Ms: med((m) => quantile(m.readMs, 0.5)), readP95Ms: med((m) => quantile(m.readMs, 0.95)), peakTabs: Math.max(...of.map((m) => m.peakTabs)), peakMemoryMB: med((m) => m.peakMemoryMB) };
  };
  const [sequential, scheduled] = [summary('sequential'), summary('scheduled')];
  const out = { label: 'synthetic, loopback, headless Chromium through Playwright, scheduler in Node', cpu: cpus()[0]?.model, cores: cpus().length, speedup: round(sequential.medianMs / scheduled.medianMs), sequential, scheduled };
  console.log(`BENCH ${JSON.stringify(out)}`);
  if (process.env['BENCH_BROWSER_OUT']) writeFileSync(process.env['BENCH_BROWSER_OUT'], JSON.stringify(out, null, 2));
}, 15 * 60_000);
