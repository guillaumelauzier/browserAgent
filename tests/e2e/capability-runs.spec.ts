import { expect, FIXTURE, FIXTURE_LOCALHOST, test } from './fixtures';
import type { CapabilityOverview, CapabilityRunView } from '../../src/capabilities/types';
import type { ProjectProfile } from '../../src/projects/types';

/** Capability runs (#370): the quick smoke check on real Chromium and synthetic local pages. */
test.beforeEach(async ({ send, panel }) => {
  const saved = await send<ProjectProfile>({
    type: 'projectSave', active: true,
    config: {
      name: 'Synthetic site', roles: [], icp: [], worksheets: [], limits: { maxPages: 6, maxActions: 20, maxMinutes: 5, maxModelCalls: 0 },
      environments: [{ id: 'test', label: 'Test', kind: 'test', sites: [{ origin: FIXTURE }], excludedPaths: ['/admin'], allow: ['observe', 'navigate'] }],
    },
  });
  if (!saved.ok) throw new Error(saved.error.message);
  // The width of a narrow side panel.
  await panel.setViewportSize({ width: 320, height: 800 });
});

test('from a goal to findings with the keyboard, in a narrow panel; a second run says what changed', async ({ panel, openFixture }) => {
  const { page } = await openFixture('/index.html');
  await panel.getByRole('tab', { name: 'Workflows' }).focus();
  await panel.keyboard.press('Enter');
  await panel.getByLabel('Goal').focus();
  await panel.keyboard.type('Quick check of this site on mobile for first-time buyers and draft issues');
  await panel.keyboard.press('Enter');
  await expect(panel.getByTestId('goal-notes')).toContainText('sizes cannot be set');
  await expect(panel.getByLabel('Audience')).toHaveValue('first-time buyers');
  await panel.getByLabel('Pages to check').fill(`${FIXTURE}/index.html\n${FIXTURE}/does-not-exist.html`);
  await panel.getByLabel('Seconds per page').fill('1');
  await panel.keyboard.press('Enter');

  const plan = panel.getByTestId('capability-review');
  await expect(plan).toContainText('Sent or published: nothing');
  await expect(plan).toBeFocused();
  await panel.keyboard.press('Tab');
  await expect(panel.getByRole('button', { name: 'Approve and start in the active tab' })).toBeFocused();
  await panel.keyboard.press('Enter');

  const run = panel.getByTestId('capability-run').first();
  await expect(run).toContainText('Finished', { timeout: 30_000 });
  await expect(run).toContainText('2 of 2 pages done');
  await expect(run).toContainText('Page answers with an error');
  await expect(run).toContainText('status 404');
  expect(page.url()).toBe(`${FIXTURE}/does-not-exist.html`);
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  await panel.getByRole('button', { name: 'Review the plan' }).click();
  await panel.getByRole('button', { name: 'Approve and start in the active tab' }).click();
  await expect(panel.getByTestId('run-changes').first()).toContainText('Still there: Page answers with an error', { timeout: 30_000 });
});

test('workflow handoffs open owner review without starting a browser run', async ({ panel, send, openFixture }) => {
  const { page } = await openFixture('/index.html');
  const cases = [
    ['retest', 'Open QA reports and retests', 'QA'],
    ['crm_review', 'Open CRM review and marketing', 'CRM'],
    ['job_shortlist', 'Open job discovery and applications', 'Applications'],
    ['business_research', 'Open Business research', 'Business'],
  ];
  for (const [kind, button, tab] of cases) {
    await panel.getByRole('tab', { name: 'Workflows' }).click();
    await panel.getByLabel('Kind of run').selectOption(kind!);
    await expect(panel.getByTestId('capability-review')).toHaveCount(0);
    await panel.getByRole('button', { name: button! }).click();
    await expect(panel.getByRole('tab', { name: tab!, exact: true })).toHaveAttribute('aria-selected', 'true');
  }
  await panel.getByRole('tab', { name: 'Workflows' }).click();
  await panel.getByRole('button', { name: 'Open research loop' }).click();
  await expect(panel.getByRole('tab', { name: 'Loop', exact: true })).toHaveAttribute('aria-selected', 'true');
  expect(page.url()).toBe(`${FIXTURE}/index.html`);
  expect(await send<CapabilityOverview>({ type: 'capabilityOverview' })).toMatchObject({ ok: true, data: { runs: [] } });
});

test('a worker that is stopped mid-run continues without repeating a finished page', async ({ context, panel, send, openFixture }) => {
  const { page, tabId } = await openFixture('/index.html');
  const loads: string[] = [];
  page.on('request', (r) => r.isNavigationRequest() && loads.push(new URL(r.url()).pathname));
  const project = await send<{ projects: ProjectProfile[] }>({ type: 'projectList' });
  if (!project.ok) throw new Error('no project');
  const startUrls = ['/index.html', '/icons.html', '/results.html'].map((p) => FIXTURE + p);
  const review = await send<{ preview: { plan: { id: string; digest: string } } }>({ type: 'capabilityReview', capability: 'quick_smoke', projectId: project.data.projects[0]!.id, environmentId: 'test', startUrls, settings: { watchSeconds: 2 } });
  if (!review.ok) throw new Error(review.error.message);
  const { id: planId, digest } = review.data.preview.plan;
  const start = { type: 'capabilityStart', planId, digest, tabId };
  // A double activation gives one run.
  const both = await Promise.all([send(start), send(start)]);
  expect(both.every((r) => r.ok)).toBe(true);

  const get = async (): Promise<CapabilityRunView> => {
    const r = await send<CapabilityOverview>({ type: 'capabilityOverview' });
    if (!r.ok) throw new Error(r.error.message);
    expect(r.data.runs).toHaveLength(1);
    return r.data.runs[0]!;
  };
  await expect.poll(async () => (await get()).items.map((i) => i.state).slice(0, 2), { timeout: 20_000 }).toEqual(['completed', 'running']);
  const cdp = await context.newCDPSession(panel);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();
  await expect.poll(async () => (await get()).status, { timeout: 40_000 }).toBe('finished');
  expect((await get()).items.map((i) => i.state)).toEqual(['completed', 'completed', 'completed']);
  expect(loads.filter((p) => p === '/index.html')).toHaveLength(1);
  expect(loads.at(-1)).toBe('/results.html');
});

test('the full audit reads a page without changing it, and its report is on the QA page', async ({ panel, openFixture }) => {
  const { page } = await openFixture('/index.html');
  await panel.getByRole('tab', { name: 'Workflows' }).click();
  await panel.getByLabel('Goal').fill('Audit this site for first-time buyers and draft issues');
  await panel.getByLabel('Goal').press('Enter');
  await expect(panel.getByLabel('Kind of run')).toHaveValue('ux_audit');
  await panel.getByLabel('Pages to check').fill(`${FIXTURE}/ux-audit.html`);
  await panel.getByLabel('Seconds per page').fill('1');
  await panel.getByRole('button', { name: 'Review the plan' }).click();
  await expect(panel.getByTestId('capability-review')).toContainText('takes no picture');
  await panel.getByRole('button', { name: 'Approve and start in the active tab' }).click();

  const run = panel.getByTestId('capability-run').first();
  await expect(run).toContainText('Finished', { timeout: 30_000 });
  for (const title of ['Nothing covers a control', 'Controls have an accessible name', 'Text contrast is at least 4.5:1']) await expect(run).toContainText(`Not met: ${title}`);
  await expect(run).toContainText('Not checked: Accessibility check covers: Real key presses');
  expect(await page.evaluate(() => [scrollY, document.activeElement === document.body, document.querySelectorAll('[style]').length])).toEqual([0, true, 1]);
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  await run.getByRole('button', { name: 'Open the reports' }).click();
  await panel.getByTestId('qa-run').getByRole('button', { pressed: false }).first().click();
  await expect(panel.getByTestId('qa-incomplete')).toContainText('Incomplete');
  const finding = panel.getByTestId('qa-finding').filter({ hasText: 'Not met: Controls have an accessible name' });
  await finding.locator('summary').first().click();
  await expect(finding).toContainText('#search');
});

test('several pages at once in background tabs: the open tab stays, a closed tab costs only a second try, no tab is left', async ({ context, panel, openFixture }) => {
  const { page } = await openFixture('/index.html');
  const loads: string[] = [];
  let [open, most, closedOne] = [0, 0, false];
  context.on('page', (p) => {
    most = Math.max(most, ++open);
    p.on('close', () => open--);
    p.on('request', (r) => r.isNavigationRequest() && r.url().startsWith(FIXTURE) && loads.push(new URL(r.url()).pathname));
    p.on('load', () => {
      // Like an owner who closes a tab they did not expect.
      if (closedOne || !p.url().endsWith('/icons.html')) return;
      closedOne = true;
      void p.close();
    });
  });
  const paths = ['/index.html', '/icons.html', '/results.html', '/ux-audit.html', '/does-not-exist.html'];
  await panel.bringToFront();
  await panel.getByRole('tab', { name: 'Workflows' }).click();
  await panel.getByLabel('Pages to check').fill(paths.map((p) => FIXTURE + p).join('\n'));
  await panel.getByLabel('Seconds per page').fill('2');
  await panel.getByText('Check several pages at once, in background tabs').click();
  await panel.getByRole('button', { name: 'Review the plan' }).click();
  await expect(panel.getByTestId('capability-review')).toContainText('A background tab is not drawn');
  await panel.getByRole('button', { name: 'Approve and start in background tabs' }).click();

  const run = panel.getByTestId('capability-run').first();
  await expect(run).toContainText('pages open in background tabs');
  await expect(run).toContainText('Finished', { timeout: 45_000 });
  await expect(run).toContainText('5 of 5 pages done');
  await expect(run).toContainText('status 404');
  expect(closedOne).toBe(true);
  expect([...new Set(loads)].sort()).toEqual([...paths].sort());
  expect(loads.filter((p) => p !== '/icons.html')).toHaveLength(4);
  expect(most).toBeGreaterThan(1);
  expect(most).toBeLessThanOrEqual(3);
  await expect.poll(() => open).toBe(0);
  expect(page.url()).toBe(`${FIXTURE}/index.html`);
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('two projects preserve separate smoke and UX work after one worker restart', async ({ context, panel, send, openFixture }) => {
  const { tabId } = await openFixture('/index.html');
  const first = await send<{ projects: ProjectProfile[] }>({ type: 'projectList' });
  if (!first.ok) throw new Error(first.error.message);
  const a = first.data.projects[0]!;
  const second = await send<ProjectProfile>({
    type: 'projectSave', active: true,
    config: { ...a.config, name: 'Other synthetic site', environments: [{
      ...a.config.environments[0]!, sites: [{ origin: FIXTURE_LOCALHOST }],
    }] },
  });
  if (!second.ok) throw new Error(second.error.message);
  const b = second.data;
  const start = async (projectId: string, capability: string, startUrls: string[]) => {
    const review = await send<{ preview: { plan: { id: string; digest: string } } }>({
      type: 'capabilityReview', projectId, environmentId: 'test', capability, startUrls,
      settings: { background: true, watchSeconds: 4 },
    });
    if (!review.ok) throw new Error(review.error.message);
    const { id, digest } = review.data.preview.plan;
    const run = await send<CapabilityRunView>({ type: 'capabilityStart', planId: id, digest, tabId });
    if (!run.ok) throw new Error(run.error.message);
    return id;
  };
  const urlsA = ['/index.html', '/icons.html'].map((path) => FIXTURE + path);
  const urlsB = ['/ux-audit.html', '/results.html'].map((path) => FIXTURE_LOCALHOST + path);
  const [idA, idB] = await Promise.all([start(a.id, 'quick_smoke', urlsA), start(b.id, 'ux_audit', urlsB)]);
  const runs = async () => {
    const response = await send<CapabilityOverview>({ type: 'capabilityOverview' });
    if (!response.ok) throw new Error(response.error.message);
    return [idA, idB].map((id) => response.data.runs.find((run) => run.planId === id)!);
  };

  await expect.poll(async () => (await runs()).map((run) => run.status)).toEqual(['running', 'running']);
  const cdp = await context.newCDPSession(panel);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();

  await expect.poll(async () => (await runs()).map((run) => run.status), { timeout: 45_000 }).toEqual(['finished', 'finished']);
  const [smoke, audit] = await runs();
  expect(smoke?.projectId).toBe(a.id);
  expect(audit?.projectId).toBe(b.id);
  expect(smoke?.items.map((item) => item.url).sort()).toEqual([...urlsA].sort());
  expect(audit?.items.map((item) => item.url).sort()).toEqual([...urlsB].sort());
  expect([smoke, audit].flatMap((run) => run!.items.map((item) => item.state))).toEqual(Array(4).fill('completed'));
});
