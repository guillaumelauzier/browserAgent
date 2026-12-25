import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import type { CapabilityOverview } from '../../src/capabilities/types';
import type { ProjectProfile } from '../../src/projects/types';
import { redactObservation } from '../../src/qa/findings/redact';
import { STATE_NOT_CHECKED } from '../../src/qa/retest/runner';
import { sampleObservations } from '../../src/qa/runtime/observations';
import { PROJECT } from '../fixtures/qa/observations';
import { sampleOf } from '../fixtures/qa-runtime/capture';
import { expect, FIXTURE, test } from './fixtures';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="olive"/></svg>';

/** One synthetic page. `requests` holds every address the browser asked this site for. */
const site = { build: 'build-41', broken: true, redirect: '', requests: [] as string[], origin: '' };
let server: Server;
test.beforeAll(async () => {
  server = createServer((req, res) => {
    const path = req.url ?? '/';
    if (path !== '/favicon.ico') site.requests.push(path);
    // Nothing is cached, so each load shows the state of the site.
    const send = (status: number, type: string, body: string, more = {}) => res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...more }).end(body);
    if (path === '/assets/photo.svg') return void send(site.broken ? 404 : 200, 'image/svg+xml', site.broken ? '' : SVG);
    if (path === '/login') return void send(200, 'text/html', '<title>Sign in</title><label>Password <input type="password"></label>');
    if (path !== '/gallery') return void send(404, 'text/plain', 'not found');
    if (site.redirect) return void send(302, 'text/plain', '', { location: site.redirect });
    send(200, 'text/html', `<!doctype html><html lang="en"><head><title>Synthetic gallery</title><meta name="build" content="${site.build}"></head><body><h1>Gallery</h1><img src="/assets/photo.svg" alt="Synthetic"></body></html>`);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  site.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => {
  server.closeAllConnections();
  server.close();
});

/** A saved run whose finding was made by the runtime check's own adapter (#352) from a synthetic sample. */
function report(): Buffer {
  const observedAt = Date.UTC(2026, 0, 5, 9, 0, 1);
  const sample = { ...sampleOf({ images: [{ url: `${site.origin}/assets/photo.svg`, complete: true, width: 0 }] }, [], { build: 'build-41' }), observedAt };
  const ctx = { projectKey: PROJECT, runId: 'run-1', checkId: 'check-1', area: 'gallery-page', url: `${site.origin}/gallery`, userState: STATE_NOT_CHECKED, audience: { label: 'visitors', reach: 'unknown' as const }, locale: 'en-US' };
  const kept = sampleObservations(sample, [], ctx).flatMap((o) => {
    const r = redactObservation(o);
    return r.ok ? [r.value] : [];
  });
  // The import makes the findings anew. (renderJson needs the e2e build settings, so it cannot run here.)
  const facts = { id: 'run-1', startedAt: observedAt - 1000, endedAt: observedAt + 5000, status: 'completed', coverage: [{ area: 'route', name: '/gallery', outcome: 'tested' }] };
  return Buffer.from(JSON.stringify({ schema: 'qa-report/1', run: { facts, leftOut: 0, findings: { schema: 'qa-findings/1', observations: kept, overrides: [] } }, annotations: [] }));
}

const config = (allow: string[]) => ({
  name: 'Synthetic gallery', roles: [], worksheets: [], icp: [{ id: 'buyers', version: '2' }], limits: { maxPages: 6, maxActions: 20, maxMinutes: 5, maxModelCalls: 0 },
  environments: [{ id: 'staging', label: 'Staging', kind: 'staging', sites: [{ origin: site.origin }], excludedPaths: [], allow }],
});

async function shared(form: ReturnType<Page['getByRole']>) {
  await form.getByLabel('Environment').fill('staging');
  await form.getByLabel(/^Site address/).fill(site.origin);
  await form.getByLabel('Audience or customer profile').fill('buyers');
  await form.getByLabel('Version of the audience').fill('2');
  await form.getByLabel(/^Test version/).fill('runtime-1');
}

/** Retests (#357) carried out by the real extension on one synthetic local page. No live site. */
test('bad, fixed and regressed builds from the panel, and nothing green without the page, the build, the address, the scope or the end', async ({ panel, send, context }) => {
  test.setTimeout(120_000);
  const save = async (allow: string[], from?: ProjectProfile) => {
    const r = await send<ProjectProfile>({ type: 'projectSave', active: true, config: config(allow), ...(from && { id: from.id, revision: from.revision }) });
    if (!r.ok) throw new Error(r.error.message);
    return r.data;
  };
  const project = await save(['observe', 'navigate']);
  await panel.getByRole('tab', { name: 'QA' }).click();
  await panel.getByLabel('Import a report (JSON)').setInputFiles({ name: 'run.json', mimeType: 'application/json', buffer: report() });
  const conditions = panel.getByRole('form', { name: 'Conditions of this run' });
  await shared(conditions);
  await conditions.getByRole('button', { name: 'Save conditions' }).click();
  const retest = panel.getByTestId('qa-retest');
  await retest.getByText('Retest setup of this project (not set up)').click();
  const setup = panel.getByRole('form', { name: 'Retest setup' });
  await setup.getByLabel('Project name').fill('Synthetic gallery');
  await shared(setup);
  await setup.getByLabel(/^Meta tag/).fill('build');
  await setup.getByLabel('Runs in 24 hours').fill('10');
  await setup.getByRole('button', { name: 'Save setup' }).click();
  await expect(panel.getByText('Retest setup of this project (not set up)')).toHaveCount(0);

  const history = panel.getByTestId('qa-retest-history').getByRole('listitem');
  const plan = panel.getByTestId('qa-retest-plan');
  const start = panel.getByRole('button', { name: 'Start retest' });
  const pages = context.pages().length;
  let results = 0;
  const review = async (build: string) => {
    site.requests = [];
    await retest.getByLabel(/^Build to retest/).fill(build);
    await retest.getByRole('button', { name: 'Plan for this finding' }).click();
    await expect(plan).toContainText(`Build ${build} on ${site.origin}`);
  };
  const ends = async (...texts: string[]) => {
    await expect(history).toHaveCount(++results, { timeout: 20_000 });
    for (const t of texts) await expect(history.first()).toContainText(t);
    // Only the tab of the run was closed.
    await expect.poll(() => context.pages().length).toBe(pages);
  };
  /** Deploys, plans, starts and waits. */
  const run = async (build: string, state: Partial<typeof site>, ...texts: string[]) => {
    Object.assign(site, { build, broken: false, redirect: '' }, state);
    await review(build);
    await start.click();
    await ends(...texts);
  };

  await run('build-42', { broken: true }, 'Still failing', 'Build build-42', '0 passed, 2 failed', 'Replayed');
  await run('build-43', {}, 'Fixed', 'Build build-43', '2 passed, 0 failed');
  expect(site.requests).toEqual(['/gallery', '/assets/photo.svg', '/gallery', '/assets/photo.svg']);
  await run('build-44', { broken: true }, 'Regression', 'Build build-44');

  await run('build-45', { redirect: '/login' }, 'Not verified', 'A sign-in page was in the way.');
  await run('build-46', { build: 'build-45' }, 'Not verified', 'The page did not confirm the build.');
  expect(site.requests).not.toContain('/login');
  await run('build-47', { redirect: `${FIXTURE}/index.html` }, 'Not verified', 'not on the approved address');

  // A check of the run panel (#370) and a retest never share the browser. Whoever comes second is refused and opens nothing.
  Object.assign(site, { build: 'build-48', broken: false, redirect: '' });
  const own = await context.newPage();
  await own.goto(`${site.origin}/gallery?own`);
  const tabId = await panel.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)!.id!, own.url());
  const check = async () => {
    const r = await send<{ preview: { plan: { id: string; digest: string } } }>({ type: 'capabilityReview', capability: 'quick_smoke', projectId: project.id, environmentId: 'staging', startUrls: [`${site.origin}/gallery`], settings: { watchSeconds: 4 } });
    if (!r.ok) throw new Error(r.error.message);
    return { type: 'capabilityStart', planId: r.data.preview.plan.id, digest: r.data.preview.plan.digest, tabId };
  };
  const first = await check();
  await review('build-48');
  const begun = await send(first);
  if (!begun.ok) throw new Error(begun.error.message);
  await start.click();
  await expect(retest.getByRole('alert')).toContainText('A check in the run panel is working.');
  await expect(history).toHaveCount(results);
  await expect.poll(async () => {
    const r = await send<CapabilityOverview>({ type: 'capabilityOverview' });
    return r.ok && r.data.runs.map((x) => x.status);
  }, { timeout: 20_000 }).toEqual(['finished']);
  expect(site.requests).toEqual(['/gallery', '/assets/photo.svg']);
  const second = await check();
  await review('build-48');
  await start.click();
  await expect.poll(() => site.requests).toContain('/assets/photo.svg');
  expect(await send(second)).toMatchObject({ ok: false, error: { message: expect.stringContaining('A QA retest is running.') } });
  await expect(history).toHaveCount(results + 1, { timeout: 20_000 });
  await own.close();
  await ends('Fixed', 'Build build-48', '2 passed, 0 failed');

  // The project no longer allows opening pages: refused in the panel and in the background, before any tab.
  Object.assign(site, { build: 'build-49', broken: false, redirect: '' });
  await review('build-49');
  await expect(start).toBeEnabled();
  const opened: string[] = [];
  const note = (p: Page) => void opened.push(p.url());
  context.on('page', note);
  const narrowed = await save(['observe'], project);
  await start.click();
  await expect(retest.getByRole('alert')).toContainText('Something changed since the plan was shown.');
  await review('build-49');
  await expect(plan).toContainText('This finding cannot be replayed. The project scope refuses this page.');
  await expect(start).toBeDisabled();
  expect([opened, site.requests]).toEqual([[], []]);
  await expect(history).toHaveCount(results);
  context.off('page', note);
  await save(['observe', 'navigate'], narrowed);

  // Stopped while the page is watched.
  await review('build-49');
  await start.click();
  await expect.poll(() => site.requests).toContain('/assets/photo.svg');
  await panel.getByRole('button', { name: 'Stop all retests' }).click();
  await expect.poll(() => context.pages().length, { timeout: 2_000 }).toBe(pages);
  await ends('Not verified', 'The run stopped before its end.');
  expect(site.requests).toEqual(['/gallery', '/assets/photo.svg']);
  await expect(panel.getByTestId('qa-retest-switch')).toContainText('Stopped');
});

/** The extension's own check as the start of a retest: no import, and no conditions typed twice. */
test('a smoke check saves a report, and once the setup names the build its finding can be retested', async ({ panel, send, context }) => {
  test.setTimeout(90_000);
  Object.assign(site, { build: 'build-51', broken: true, redirect: '' });
  const saved = await send<ProjectProfile>({ type: 'projectSave', active: true, config: config(['observe', 'navigate']) });
  if (!saved.ok) throw new Error(saved.error.message);
  const own = await context.newPage();
  await own.goto(`${site.origin}/gallery?own`);
  const tabId = await panel.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)!.id!, own.url());
  const smoke = async (n: number) => {
    const r = await send<{ preview: { plan: { id: string; digest: string } } }>({ type: 'capabilityReview', capability: 'quick_smoke', projectId: saved.data.id, environmentId: 'staging', startUrls: [`${site.origin}/gallery`], settings: { watchSeconds: 2 } });
    if (!r.ok) throw new Error(r.error.message);
    const begun = await send({ type: 'capabilityStart', planId: r.data.preview.plan.id, digest: r.data.preview.plan.digest, tabId });
    if (!begun.ok) throw new Error(begun.error.message);
    await expect.poll(async () => {
      const o = await send<CapabilityOverview>({ type: 'capabilityOverview' });
      return o.ok && o.data.runs.filter((x) => x.status === 'finished' && x.report?.saved).length;
    }, { timeout: 20_000 }).toBe(n);
    await panel.reload();
    await panel.getByRole('tab', { name: 'QA' }).click();
    await expect(panel.getByTestId('qa-run')).toHaveCount(n);
    await panel.getByTestId('qa-run').getByRole('button', { pressed: false }).first().click();
  };
  const retest = panel.getByTestId('qa-retest');
  const plan = panel.getByTestId('qa-retest-plan');
  const review = async () => {
    await retest.getByLabel(/^Finding/).selectOption({ label: 'Image is broken' });
    await retest.getByLabel(/^Build to retest/).fill('build-52');
    await retest.getByRole('button', { name: 'Plan for this finding' }).click();
  };

  await smoke(1);
  await retest.getByText('Retest setup of this project (not set up)').click();
  const setup = panel.getByRole('form', { name: 'Retest setup' });
  await setup.getByLabel('Project name').fill('Synthetic gallery');
  await shared(setup);
  await setup.getByLabel(/^Meta tag/).fill('build');
  await setup.getByRole('button', { name: 'Save setup' }).click();
  await expect(panel.getByText('Retest setup of this project (not set up)')).toHaveCount(0);
  // Nobody had said where the build is shown.
  await review();
  await expect(plan).toContainText('The build is not known.');
  await expect(panel.getByRole('button', { name: 'Start retest' })).toBeDisabled();

  await smoke(2);
  await expect(retest.getByText('Conditions of this run (not recorded)')).toHaveCount(0);
  Object.assign(site, { build: 'build-52', broken: false });
  await review();
  await panel.getByRole('button', { name: 'Start retest' }).click();
  const last = panel.getByTestId('qa-retest-history').getByRole('listitem').first();
  await expect(last).toContainText('Fixed', { timeout: 20_000 });
  await expect(last).toContainText('Build build-52');
});
