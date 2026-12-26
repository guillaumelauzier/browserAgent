/**
 * Controlled 100-page site for the read scheduler (issue #347): 100 synthetic
 * pages on a loopback HTTP server with fixed delays, tabs that load them, and
 * an item run that audits every page and files one report per ten pages. The
 * sequential run is `ItemRun.drive`, the scheduled one `driveRun`; the plan,
 * the page reads and the writes are the same.
 */
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ItemRun, type RecoveryItem, type RecoveryPlan, type RecoveryRepository, type WriteReceipt } from '../src/recovery';
import { driveRun, ReadScheduler, scheduledPorts, type ScheduledPorts } from '../src/scheduling';
import { FakeSessionArea, FakeTabs, scope } from './readSchedulerFixtures';

export const PAGES = 100;
export const REPORTS = PAGES / 10;
const ACCOUNT = 'person@example.test';

/** Most pages answer in 8 to 20 ms; every 20th is slow. */
export const delayOf = (n: number, scale: number): number => (n % 20 === 0 ? 60 : 8 + ((n * 7) % 13)) * scale;

export class Site {
  readonly requests: string[] = [];
  private inFlight = 0;
  maxInFlight = 0;
  private server?: Server;
  origin = '';
  private meet: () => void = () => undefined;
  private readonly met: Promise<void>;
  /**
   * With `together`, no page is answered until that many requests are open at
   * once, so that seeing them overlap does not depend on the speed of the
   * machine. A client that never sends so many is answered after two seconds.
   */
  constructor(private readonly scale = 1, private readonly together = 1) {
    this.met = together > 1 ? new Promise((r) => (this.meet = r)) : Promise.resolve();
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const n = Number(/^\/p\/(\d+)$/.exec(req.url ?? '')?.[1]);
      if (req.url !== '/favicon.ico') this.requests.push(req.url ?? '');
      this.maxInFlight = Math.max(this.maxInFlight, ++this.inFlight);
      if (this.inFlight >= this.together) this.meet();
      else if (this.requests.length === 1) setTimeout(this.meet, 2_000).unref();
      const answer = () => setTimeout(() => {
        this.inFlight--;
        if (!n || n > PAGES) return void res.writeHead(404).end();
        const text = `${n % 9 === 0 ? '' : `<h1>Page ${n}</h1>`}${'<p>Synthetic text.</p>'.repeat(200)}`;
        res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Page ${n}</title>${text}<a href="/p/${(n % PAGES) + 1}">next</a>`);
      }, delayOf(n, this.scale));
      void this.met.then(answer);
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.origin = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
    return this;
  }
  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((r) => this.server?.close(r));
  }
}

const load = (url: string, signal: AbortSignal): Promise<string> =>
  new Promise((resolve, reject) => {
    get(url, { signal, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (d: string) => (body += d)).on('end', () => resolve(body));
    }).on('error', reject);
  });

export interface AuditedPage {
  title: string | undefined;
  headings: number;
  links: string[];
  size: number;
}

/** Where the pages are loaded. Default: tabs that are only counted, and a plain HTTP request. */
export interface AuditBrowser {
  tabs: FakeTabs;
  read(tabId: number, url: string, signal: AbortSignal): Promise<AuditedPage>;
  memoryMB(): number;
}
const plainBrowser = (): AuditBrowser => ({
  tabs: new FakeTabs(),
  read: async (_tab, url, signal) => {
    const html = await load(url, signal);
    return { title: /<title>(.*?)<\/title>/.exec(html)?.[1], headings: (html.match(/<h1>/g) ?? []).length, links: [...html.matchAll(/href="(.*?)"/g)].map((m) => m[1]!), size: (html.match(/<p>/g) ?? []).length };
  },
  memoryMB: () => process.memoryUsage().heapUsed / 1_048_576,
});

export interface Payload {
  pages?: string[];
}

export function auditPlan(origin: string, runId: string): RecoveryPlan<Payload> {
  const items: RecoveryItem<Payload>[] = [];
  for (let n = 1; n <= PAGES; n++) items.push({ id: `page-${n}`, kind: 'read', destination: `${origin}/p/${n}`, contentDigest: 'audit-v1', payload: {} });
  for (let k = 1; k <= REPORTS; k++) {
    const pages = Array.from({ length: 10 }, (_, i) => `page-${(k - 1) * 10 + i + 1}`);
    items.push({ id: `report-${k}`, kind: 'write', destination: `${origin}/reports/${k}`, contentDigest: `report-${k}`, after: pages, payload: { pages } });
  }
  return { runId, projectId: 'project-a', revision: 'r1', account: ACCOUNT, items };
}

export interface Measured {
  mode: 'sequential' | 'scheduled';
  ms: number;
  /** Time from the start of a page read to its result, waiting for a slot included. */
  readMs: number[];
  requests: number;
  uniquePages: number;
  /** Reports filed, and those filed more than once. */
  actions: number;
  duplicateActions: number;
  actionsAtOnce: number;
  peakTabs: number;
  tabsOpened: number;
  tabsLeft: number;
  peakRequestsAtOnce: number;
  /** Above the start of the run, sampled. */
  peakMemoryMB: number;
  results: unknown;
  status: string;
}

/** One whole audit. `repo` is where the run is stored. */
export async function audit(mode: Measured['mode'], repo: RecoveryRepository, opts: { scale?: number; together?: number; browser?: AuditBrowser } = {}): Promise<Measured> {
  const site = await new Site(opts.scale, opts.together).start();
  const { tabs, read: readPage, memoryMB } = opts.browser ?? plainBrowser();
  const filed: Array<{ to: string; content: unknown }> = [];
  const readMs: number[] = [];
  let acting = 0;
  let actionsAtOnce = 0;
  const p = auditPlan(site.origin, `run-${mode}`);
  let ownTab: number | undefined;

  const ports: ScheduledPorts<Payload> = {
    account: async () => ACCOUNT,
    read: async (item, ctx) => {
      return readPage(await ctx.tab(), item.destination, ctx.signal);
    },
    write: async (item, ctx) => {
      const content = item.payload.pages!.map((id) => ctx.result(id));
      await ctx.submit(async (): Promise<WriteReceipt> => {
        actionsAtOnce = Math.max(actionsAtOnce, ++acting);
        await new Promise((r) => setTimeout(r, 5 * (opts.scale ?? 1)));
        acting--;
        filed.push({ to: new URL(item.destination).pathname, content });
        return { id: `r${filed.length}`, destination: item.destination, account: ACCOUNT, contentDigest: item.contentDigest };
      });
    },
    reconcile: async () => ({ landed: 'unknown', reason: 'not needed here' }),
    release: async (r) => tabs.close(Number(r.id)),
  };
  /** Both modes are timed the same way, around the whole read port. */
  const timed = <C>(read: (item: RecoveryItem<Payload>, ctx: C) => Promise<unknown>) => async (item: RecoveryItem<Payload>, ctx: C) => {
    const t = performance.now();
    const v = await read(item, ctx);
    readMs.push(performance.now() - t);
    return v;
  };

  const scheduler = new ReadScheduler({ authorize: async () => ({ ok: true }), tabs, tabLedger: new FakeSessionArea() });
  const access = { scope: scope('project-a', { account: ACCOUNT }), grant: 'run-1' };
  const wrapped = scheduledPorts(ports, scheduler, access);
  const opened = await ItemRun.open(
    {
      repo, holder: 'worker-1', browserSession: 'session-1',
      ports:
        mode === 'scheduled'
          ? { ...wrapped, read: timed(wrapped.read) }
          : { ...ports, read: timed(async (item, ctx) => ports.read(item, { ...ctx, tab: async () => (ownTab ??= await tabs.open(access.scope)) })) },
    },
    p,
  );
  if (!opened.ok) throw new Error(`not opened: ${opened.reason}`);

  (globalThis as { gc?: () => void }).gc?.();
  const base = memoryMB();
  let peak = base;
  const sampler = setInterval(() => (peak = Math.max(peak, memoryMB())), opts.browser ? 100 : 5);
  const t0 = performance.now();
  const report = mode === 'scheduled' ? await driveRun(opened.run, scheduler, access) : await opened.run.drive();
  const ms = performance.now() - t0;
  clearInterval(sampler);
  peak = Math.max(peak, memoryMB());
  if (ownTab !== undefined) await tabs.close(ownTab);
  await site.stop();
  return {
    mode, ms, readMs, requests: site.requests.length, uniquePages: new Set(site.requests).size,
    actions: filed.length, duplicateActions: filed.length - new Set(filed.map((f) => f.to)).size, actionsAtOnce,
    peakTabs: tabs.peak, tabsOpened: tabs.opened, tabsLeft: tabs.open_.size, peakRequestsAtOnce: site.maxInFlight, peakMemoryMB: peak - base,
    results: { pages: p.items.filter((i) => i.kind === 'read').map((i) => opened.run.item(i.id)?.result), filed: filed.sort((a, b) => a.to.localeCompare(b.to, 'en', { numeric: true })) },
    status: report.status,
  };
}
