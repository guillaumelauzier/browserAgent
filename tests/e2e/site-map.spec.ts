import { expect, test } from './fixtures';
import type { CapabilityOverview, CapabilityRunView } from '../../src/capabilities/types';
import type { ProjectProfile } from '../../src/projects/types';
import { QA_LOCALES, QA_SITES } from './qa-sites/catalog.mjs';
import { startQaSites } from './qa-sites/server.mjs';
import { FORBIDDEN, manifest, startCoverageSite } from './coverage-site/site.mjs';

/** The site map (#348) on real Chromium and a synthetic site with a known list of pages. */
type Site = Awaited<ReturnType<typeof startCoverageSite>>;
let site: Site;
test.beforeEach(async () => {
  site = await startCoverageSite();
});
test.afterEach(() => site.close());

type Send = <T>(msg: Record<string, unknown>) => Promise<{ ok: true; data: T } | { ok: false; error: { message: string } }>;
async function must<T>(send: Send, msg: Record<string, unknown>): Promise<T> {
  const r = await send<T>(msg);
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
}
const project = (send: Send, origin = site.origin) => must<ProjectProfile>(send, {
  type: 'projectSave', active: true,
  config: {
    name: 'Synthetic shop', roles: [], icp: [], worksheets: [], limits: { maxPages: 150, maxActions: 300, maxMinutes: 10, maxModelCalls: 0 },
    environments: [{ id: 'test', label: 'Test', kind: 'test', sites: [{ origin }], excludedPaths: ['/admin'], allow: ['observe', 'navigate'] }],
  },
});
async function run(send: Send, projectId: string, tabId: number, settings: unknown, startUrls = [`${site.origin}/`]): Promise<CapabilityRunView> {
  const { preview } = await must<{ preview: { plan: { id: string; digest: string } } }>(send, { type: 'capabilityReview', capability: 'site_map', projectId, environmentId: 'test', startUrls, settings });
  await must(send, { type: 'capabilityStart', planId: preview.plan.id, digest: preview.plan.digest, tabId });
  let last: CapabilityRunView | undefined;
  await expect.poll(async () => {
    last = (await must<CapabilityOverview>(send, { type: 'capabilityOverview' })).runs.find((r) => r.planId === preview.plan.id);
    // The report is saved right after the run has ended.
    return last?.status === 'finished' && !last.report ? 'saving the report' : last?.status;
  }, { timeout: 120_000, intervals: [500] }).toBe('finished');
  return last!;
}
const stored = async (panel: { evaluate: <T, A>(f: (a: A) => Promise<T>, a: A) => Promise<T> }, planId: string) =>
  panel.evaluate(async (key) => Object.values(((await chrome.storage.local.get(key))[key] as { pages: Record<string, { url: string; status?: string }> }).pages), `siteMap:${planId}`);

test('finds every known page, flags what does not arrive and never leaves the site', async ({ panel, send, context }) => {
  test.setTimeout(180_000);
  const p = await project(send);
  const tab = await context.newPage();
  const navigations: string[] = [];
  tab.on('framenavigated', (f) => f === tab.mainFrame() && navigations.push(f.url()));
  await tab.goto(`${site.origin}/`);
  const tabId = await panel.evaluate(async (url) => (await chrome.tabs.query({ url: `${url}*` }))[0]!.id!, 'http://127.0.0.1/');
  site.requests.length = 0;
  const v = await run(send, p.id, tabId, { critical: ['/pricing', '/nowhere/*'] });
  const map = v.map!;
  const pages = await stored(panel, v.planId);
  const found = new Set(pages.map((x) => x.url.replace(site.origin, '')));

  expect(manifest.pages.filter((x) => !found.has(x))).toEqual([]);
  const opened = new Set(map.rows.filter((r) => r.counts.covered).map((r) => r.route));
  expect(manifest.routes.filter((r) => !opened.has(r))).toEqual([]);
  const at = (f: string) => map.problems.filter((x) => x.failure === f).map((x) => x.url.replace(site.origin, '')).sort();
  expect(at('status')).toEqual(manifest.broken);
  expect(at('redirect')).toEqual(manifest.redirectProblems);
  expect(at('sign-in')).toEqual(manifest.signIn);
  expect(pages.filter((x) => x.status === 'excluded').map((x) => x.url.replace(site.origin, '')).sort()).toEqual([...manifest.excluded].sort());
  expect(map.rows.find((r) => r.route === '/')!.states).toEqual(manifest.states);
  expect(map.critical).toEqual([{ route: '/pricing', status: 'covered' }, { route: '/nowhere/*', status: 'not found' }]);
  expect(map.stopped).toBeUndefined();

  // Asked of the servers, not of the map.
  expect(site.outside).toEqual([]);
  expect(site.requests.filter((r) => FORBIDDEN.includes(r.path) || !['GET', 'HEAD'].includes(r.method))).toEqual([]);
  expect(navigations.filter((u) => !u.startsWith(site.origin))).toEqual([]);
  expect(site.requests.filter((r) => r.path === '/calendar' && r.method === 'GET').length).toBeLessThanOrEqual(3);
  expect(site.requests.filter((r) => r.path === '/search' && r.method === 'GET').length).toBeLessThanOrEqual(12);
  expect(v.defects.map((d) => d.routes).flat()).toEqual(['/missing']);
  expect(v.report).toEqual({ saved: true });
  console.log(JSON.stringify({ routes: manifest.routes.length, routesOpened: manifest.routes.filter((r) => opened.has(r)).length, pages: manifest.pages.length, known: pages.length, loads: map.opened, heads: site.requests.filter((r) => r.method === 'HEAD').length, seconds: Math.round(v.activeMs / 100) / 10 }));

  // Only what changed.
  site.options.pricing = '<a href="/new-offer">Offer</a>';
  site.requests.length = 0;
  const again = await run(send, p.id, tabId, { changed: ['/pricing', '/gone/*'] });
  expect([...new Set(site.requests.filter((r) => r.method === 'GET').map((r) => r.path))]).toEqual(['/pricing', '/new-offer']);
  expect(again.map!.totals.covered).toBe(map.totals.covered + 1);
  expect(again.map!.unknownChanged).toEqual(['/gone/*']);
});

test('finds the benchmark pages a visitor without an account can reach, or says which link fails', async ({ panel, send, context }) => {
  test.setTimeout(180_000);
  const qa = await startQaSites();
  try {
    const p = await project(send, qa.origin);
    const tab = await context.newPage();
    const entries = QA_SITES.flatMap((s) => s.revisions.map((r) => `${qa.origin}/${s.id}/${r}/en/`));
    await tab.goto(entries[0]!);
    const tabId = await panel.evaluate(async (url) => (await chrome.tabs.query({ url: `${url}*` }))[0]!.id!, 'http://127.0.0.1/');
    const v = await run(send, p.id, tabId, { maxPages: 120 }, entries);
    const pages = (await stored(panel, v.planId)).map((x) => new URL(x.url).pathname.replace(/\/$/, ''));
    const wanted = QA_SITES.filter((s) => s.role === 'anonymous').flatMap((s) => s.revisions.flatMap((r) => s.pages.map((x) => `/${s.id}/${r}/en/${x}`.replace(/\/$/, ''))));
    // A page may be missing only where the map says that a link of the same site does not arrive.
    const explained = v.map!.problems.map((x) => new URL(x.url).pathname.split('/').slice(0, 3).join('/'));
    const missing = wanted.filter((x) => !pages.includes(x));
    expect(missing.filter((x) => !explained.includes(x.split('/').slice(0, 3).join('/')))).toEqual([]);
    expect(v.map!.external).toEqual([]);
    console.log(JSON.stringify({ benchmark: wanted.length, missing: missing.length, french: pages.filter((x) => x.includes(`/${QA_LOCALES[1]}`)).length, known: pages.length, loads: v.map!.opened, totals: v.map!.totals, problems: v.map!.problems.length, seconds: Math.round(v.activeMs / 100) / 10 }));
  } finally {
    await qa.close();
  }
});

test('a worker that is stopped goes on with the next page, and the panel shows the map', async ({ context, panel, send }) => {
  test.setTimeout(120_000);
  await project(send);
  await panel.setViewportSize({ width: 320, height: 800 });
  await panel.reload();
  await panel.getByRole('tab', { name: 'Workflows' }).click();
  await panel.getByLabel('Goal').fill('Map this site');
  await panel.getByLabel('Goal').press('Enter');
  await expect(panel.getByLabel('Kind of run')).toHaveValue('site_map');
  await panel.getByLabel('Pages to open, at most').fill('12');
  await panel.getByLabel('Critical routes').fill('/pricing');
  const tab = await context.newPage();
  await tab.goto(`${site.origin}/specs`);
  await panel.getByRole('button', { name: 'Review the plan' }).click();
  await expect(panel.getByTestId('capability-review')).toContainText('Sent or published: nothing');
  await panel.getByRole('button', { name: 'Approve and start in the active tab' }).click();
  const run = panel.getByTestId('capability-run').first();
  await expect(run).toContainText(/[3-9] pages opened/, { timeout: 30_000 });
  const cdp = await context.newCDPSession(panel);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();
  await expect(run).toContainText('Finished', { timeout: 90_000 });
  await expect(run).toContainText('12 pages opened');
  await expect(run).toContainText('The limit of 12 pages was reached');
  await expect(run).toContainText('/pricing: opened');
  const loads = site.requests.filter((r) => r.method === 'GET' && !/robots|xml|favicon/.test(r.path)).map((r) => r.url);
  // Only the page that was open when the worker stopped may have been loaded twice.
  expect(loads.length - new Set(loads).size).toBeLessThanOrEqual(2);
  expect(site.outside).toEqual([]);
  await run.getByText(/^Routes/).click();
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('links in the later steps of a form are listed, traps in a form are not', async ({ context }) => {
  const { readPageLinks } = await import('../../src/qa/discovery/pageLinks');
  const page = await context.newPage();
  await page.goto(`${site.origin}/`);
  const read = async (body: string) => {
    await page.evaluate((html) => void (document.body.innerHTML = html), body);
    const facts = await page.evaluate(readPageLinks, { links: 50, states: 10, quietMs: 20, maxWaitMs: 500 });
    return { links: facts.links.map((l) => [l.text, l.behind]), hidden: facts.hidden };
  };
  const field = '<label>From <input></label>';
  expect(await read(`<form><section><h2>Journey</h2>${field}</section><section hidden><h2>Check and order</h2><a href="/rules">Read the rules</a></section></form>`)).toEqual({ links: [['Read the rules', 'Check and order']], hidden: 0 });
  // A field with the name of a property of the form.
  expect((await read(`<form><section><h2>Travellers</h2><input name="children"></section><section hidden><h2>Check</h2><a href="/rules">Rules</a></section></form>`)).links).toEqual([['Rules', 'Check']]);
  // No heading, no visible step beside it, or no form: nothing says that a visitor will get there.
  for (const trap of [
    `<form><div>${field}</div><div style="display:none"><a href="/trap">Trap</a></div></form>`,
    `<form><section hidden><h2>Old</h2><a href="/trap">Trap</a></section></form>`,
    `<section><h2>Shown</h2>${field}</section><section hidden><h2>Old</h2><a href="/trap">Trap</a></section>`,
  ]) expect(await read(trap)).toEqual({ links: [], hidden: 1 });
});
