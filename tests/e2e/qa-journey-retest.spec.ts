import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ProjectProfile } from '../../src/projects/types';
import { expect, test } from './fixtures';

/** A synthetic notes site with one stored note at most. `posts` counts what reached the server. */
const site = { build: 'build-41', broken: true, redirect: '', gone: false, stored: false, opened: 0, posts: 0, origin: '' };
let server: Server;
test.beforeAll(async () => {
  server = createServer((req, res) => {
    const path = req.url ?? '/';
    const send = (status: number, body: string, more = {}) => res.writeHead(status, { 'content-type': 'text/html', 'cache-control': 'no-store', ...more }).end(body);
    const page = (body: string) => `<!doctype html><html lang="en"><head><title>Synthetic notes</title><meta name="build" content="${site.build}"></head><body><h1>Notes</h1>${body}</body></html>`;
    if (path === '/save') {
      site.posts++;
      if (!site.broken) site.stored = true;
      return void send(site.broken ? 500 : 200, '');
    }
    if (path === '/reset') {
      site.stored = false;
      return void send(200, page('<p>Test data cleared</p>'));
    }
    if (path === '/login') return void send(200, page('<label>Password <input type="password"></label>'));
    if (path !== '/notes' || site.gone) return void send(404, 'not found');
    site.opened++;
    if (site.redirect) return void send(302, '', { location: site.redirect });
    send(200, page(`<button id="save">Save</button><p id="said"></p><ul id="list">${site.stored ? '<li>Sample note</li>' : ''}</ul>
      <script>save.onclick = async () => { const r = await fetch('/save', { method: 'POST' }); said.textContent = r.ok ? 'Saved' : 'Could not save'; if (r.ok) list.innerHTML = '<li>Sample note</li>'; };</script>`));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  site.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const journey = {
  schemaVersion: 1, id: 'note-create', name: 'Create a note', version: 1, start: '{{baseUrl}}/notes', budgetMs: 30_000,
  steps: [{ id: 'save', title: 'Save the note', action: { type: 'click', target: { role: 'button', name: 'Save' } }, expect: [{ kind: 'text', contains: 'Saved' }], budgetMs: 2_000 }],
  goal: { description: 'The note is stored.', checks: [{ kind: 'text', contains: 'Sample note' }], readBack: { via: 'reload' } },
  teardown: [{ id: 'reset', action: { type: 'navigate', url: '{{baseUrl}}/reset' }, effect: 'mutates', expect: [{ kind: 'text', contains: 'Test data cleared' }] }],
  resettable: true,
};
const config = () => ({
  name: 'Synthetic notes', roles: [], worksheets: [], icp: [{ id: 'buyers', version: '2' }], limits: { maxPages: 20, maxActions: 40, maxMinutes: 5, maxModelCalls: 0 },
  environments: [{ id: 'staging', label: 'Staging', kind: 'staging', sites: [{ origin: site.origin }], excludedPaths: [], allow: ['observe', 'navigate', 'interact', 'mutate'] }],
});

/** The finding of a saved journey, retested (#357) by the real extension on one synthetic local site. No live site. */
test('a failed journey is retested: bad, fixed and regressed builds, a login wall, a missing page, and a build reported twice', async ({ panel, send, context }) => {
  test.setTimeout(150_000);
  await send({ type: 'updateSettings', patch: { executionMode: 'autonomous' } });
  const saved = await send<ProjectProfile>({ type: 'projectSave', active: true, config: config() });
  if (!saved.ok) throw new Error(saved.error.message);
  await panel.getByRole('tab', { name: 'QA' }).click();
  const box = panel.getByTestId('qa-journeys');
  const field = box.getByLabel(/^Definition/);
  if (!(await field.isVisible())) await box.getByText('Add a journey').click();
  await field.fill(JSON.stringify(journey));
  await box.getByRole('button', { name: 'Save the journey' }).click();
  await expect(box.getByText('Journey saved.')).toBeVisible();

  const retest = panel.getByTestId('qa-retest');
  const journeyRun = async (n: number) => {
    await box.getByLabel('Address of the site').fill(site.origin);
    await box.getByRole('button', { name: 'Review this journey' }).click();
    await box.getByText('This journey may change data on Staging').click();
    await box.getByRole('button', { name: 'Run the journey' }).click();
    await expect(panel.getByTestId('qa-run')).toHaveCount(n, { timeout: 30_000 });
    await box.getByTestId('qa-journey-last').getByRole('button', { name: 'Open the report' }).click();
    await expect(retest).toBeVisible();
  };
  await journeyRun(1);
  await retest.getByText('Retest setup of this project (not set up)').click();
  const setup = panel.getByRole('form', { name: 'Retest setup' });
  await setup.getByLabel('Project name').fill('Synthetic notes');
  for (const [label, value] of [[/^Environment/, 'staging'], [/^Site address/, site.origin], [/^Audience or/, 'buyers'], [/^Version of/, '2'], [/^Test version/, 'runtime-1'], [/^Meta tag/, 'build'], [/^Runs in/, '10']] as const) await setup.getByLabel(label).fill(value);
  await setup.getByText('A reported build may start a retest').click();
  await setup.getByRole('button', { name: 'Save setup' }).click();
  await expect(panel.getByText('Retest setup of this project (not set up)')).toHaveCount(0);
  // Now the build is read, and the conditions are recorded with the run.
  await journeyRun(2);
  await expect(retest.getByText('Conditions of this run (not recorded)')).toHaveCount(0);

  const history = panel.getByTestId('qa-retest-history').getByRole('listitem');
  const plan = panel.getByTestId('qa-retest-plan');
  const start = panel.getByRole('button', { name: 'Start retest' });
  const pages = context.pages().length;
  let results = 0;
  const run = async (build: string, state: Partial<typeof site>, ...texts: string[]) => {
    Object.assign(site, { build, broken: false, redirect: '', gone: false, opened: 0, posts: 0 }, state);
    await retest.getByLabel(/^Build to retest/).fill(build);
    await retest.getByRole('button', { name: 'Plan for this finding' }).click();
    await expect(plan).toContainText('Journey note-create, version 1.');
    // The owner says it for every plan again.
    await expect(start).toBeDisabled();
    await plan.getByText('This retest may change data on staging: Create a note, version 1').click();
    await start.click();
    await expect(history).toHaveCount(++results, { timeout: 40_000 });
    for (const t of texts) await expect(history.first()).toContainText(t);
    await expect.poll(() => context.pages().length).toBe(pages);
  };

  await run('build-42', { broken: true }, 'Still failing', '0 passed, 2 failed', 'Replayed');
  await run('build-43', {}, 'Fixed', 'Build build-43', '2 passed, 0 failed');
  // Each attempt opens the page, saves once, reads the note back after a reload, clears it and reads the build again.
  expect([site.posts, site.opened, site.stored]).toEqual([2, 6, false]);
  await run('build-44', { broken: true }, 'Regression', 'Build build-44');
  await run('build-45', { redirect: '/login' }, 'Not verified', 'A sign-in page was in the way.');
  await run('build-46', { gone: true }, 'Not verified', 'The page is not there any more.');
  await run('build-47', { build: 'build-46' }, 'Not verified', 'The page did not confirm the build.');
  expect(site.posts).toBe(0);

  // A reported build cannot start a journey that changes data, however often it is reported.
  Object.assign(site, { build: 'build-48', opened: 0 });
  await retest.getByLabel(/^Build to retest/).fill('build-48');
  for (let i = 0; i < 2; i++) {
    await retest.getByRole('button', { name: 'Report this build' }).click();
    await expect(retest.getByRole('alert')).toContainText('only you can start it');
  }
  expect([site.opened, site.posts]).toEqual([0, 0]);
  await expect(history).toHaveCount(results);
});
