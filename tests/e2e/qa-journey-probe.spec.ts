import { expect, test } from './fixtures';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ProjectProfile } from '../../src/projects/types';
import type { JourneyState } from '../../src/qa/journeys/JourneyService';
import type { JourneyCheck, JourneyDefinition, JourneyStep } from '../../src/qa/journeys/types';

/** What a journey asks the page besides its text (#352, #371), with the installed extension: requests, dialogs, closed menus. */
const send = (status: number, text = 'Your visit is booked') => `const r = await fetch('/qa-probe/api/${status}', { method: 'POST', body: 'x' }); out.textContent = ${JSON.stringify(text)};`;
const PAGES: Record<string, { script?: string; body?: string }> = {
  booked: { script: send(201) },
  refused: { script: send(422) },
  broken: { script: `await fetch('/qa-probe/api/store', { method: 'POST' }); ${send(500)}` },
  read: { script: "const r = await fetch('/qa-probe/no-store/', { method: 'POST' }); await r.text(); out.textContent = 'Your visit is booked';" },
  // The browser says nothing about this one (docs/QA-JOURNEYS.md, Limits).
  unseen: { script: "await fetch('/qa-probe/no-store/', { method: 'POST' }); out.textContent = 'Your visit is booked';" },
  honest: { script: `${send(422)} field.setAttribute('aria-invalid', 'true');` },
  modal: { script: "dlg.showModal(); out.textContent = 'Your visit is booked';" },
  shown: { script: "dlg.show(); out.textContent = 'Your visit is booked';" },
  unfocused: { script: "dlg.open = true; out.textContent = 'Your visit is booked';" },
  late: { script: "dlg.open = true; setTimeout(() => dlg.querySelector('button').focus(), 200); out.textContent = 'Your visit is booked';" },
  menu: { script: "out.textContent = 'Your visit is booked';", body: '<button aria-expanded="false" aria-controls="m">Menu</button><nav id="m" style="display:none"><a href="#c">Catalogue</a></nav>' },
  nowhere: { script: "out.textContent = 'Your visit is booked';", body: '<nav style="display:none"><a href="#c">Catalogue</a></nav>' },
};
const html = ({ script = '', body = '' }: (typeof PAGES)[string]) =>
  `<!DOCTYPE html><html lang="en"><title>Clinic</title><body><h1>Clinic</h1>${body}<input id="field" aria-label="Pet"><button id="go">Next</button><output id="out"></output><dialog id="dlg" aria-label="Details"><p>More</p><button>Close</button></dialog>
  <script>const [out, dlg, field] = ['out', 'dlg', 'field'].map((i) => document.getElementById(i)); document.getElementById('go').onclick = async () => { ${script} };</script></body></html>`;

// A real server: Playwright's own answers are reported by the browser in cases where a server's are not.
let storedBooking = false;
const server = createServer((q, r) => {
  const [, , kind, status] = q.url!.split('/');
  if (kind === 'api' && status === 'store' && q.method === 'POST') {
    storedBooking = true;
    return void r.writeHead(201, { 'content-type': 'application/json' }).end('{}');
  }
  if (kind === 'record') {
    const text = storedBooking ? 'Booking R51 is stored.' : 'No booking is stored.';
    return void r.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(`<!doctype html><html lang="en"><title>Booking record</title><p>${text}</p></html>`);
  }
  if (kind === 'api') return void r.writeHead(Number(status), { 'content-type': 'application/json' }).end('{}');
  if (kind === 'no-store') return void r.writeHead(422, { 'cache-control': 'no-store' }).end('{}');
  const page = PAGES[kind!];
  r.writeHead(page ? 200 : 404, { 'content-type': 'text/html' }).end(page ? html(page) : '');
});
let SITE = '';
test.beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  SITE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => {
  server.closeAllConnections();
  server.close();
});

test.afterEach(async ({}, info) => {
  if (!process.env.GITHUB_ACTIONS || info.status === info.expectedStatus) return;
  const progress = info.annotations.filter((a) => a.type === 'synthetic-probe').map((a) => a.description);
  const line = /qa-journey-probe\.spec\.ts:(\d+):\d+/.exec(info.error?.stack ?? '')?.[1] ?? '1';
  console.log(`::warning file=tests/e2e/qa-journey-probe.spec.ts,line=${line},title=Synthetic journey probe::${progress.join(', ') || 'No probe case started'}`);
});

test('a journey sees refused requests, dialogs without focus and closed menus', async ({ send: ask }, info) => {
  test.setTimeout(120_000);
  await ask({ type: 'updateSettings', patch: { executionMode: 'autonomous' } });
  const must = async <T>(msg: Record<string, unknown>): Promise<T> => {
    const r = await ask<T>(msg);
    if (!r.ok) throw new Error(`${String(msg.type)}: ${r.error.message}`);
    return r.data;
  };
  const { id: projectId } = await must<ProjectProfile>({
    type: 'projectSave', active: true,
    config: {
      name: 'Synthetic clinic', roles: [], icp: [], worksheets: [], limits: { maxPages: 60, maxActions: 60, maxMinutes: 10, maxModelCalls: 0 },
      environments: [{ id: 'staging', label: 'Staging', kind: 'staging', sites: [{ origin: SITE }], excludedPaths: [], allow: ['observe', 'navigate', 'interact', 'mutate'] }],
    },
  });
  const booked: JourneyCheck = { kind: 'text', contains: 'Your visit is booked' };
  const catalogue = { role: 'link', name: 'Catalogue' };
  let n = 0;
  const run = async (page: string, over: Partial<JourneyStep> = {}, readBack?: JourneyDefinition['goal']['readBack']) => {
    const id = `probe-${++n}`;
    const progress = { type: 'synthetic-probe', description: `${id} (${page}): started` };
    info.annotations.push(progress);
    const saved = await must<{ ok: boolean; problems?: unknown }>({
      type: 'qaJourneySave', projectId,
      json: JSON.stringify({
        schemaVersion: 1, id, name: `Book on ${id}`, version: 1, start: '{{baseUrl}}/', budgetMs: 30_000,
        steps: [{ id: 'send', action: { type: 'click', target: { role: 'button', name: 'Next' } }, budgetMs: 1_500, expect: [booked], ...over }],
        goal: { description: 'The visit is booked.', checks: [{ kind: 'text', contains: 'Clinic' }], readBack: readBack ?? { via: 'reload' } },
      }),
    });
    expect(saved, JSON.stringify(saved.problems)).toMatchObject({ ok: true });
    const { preview: { plan } } = await must<{ preview: { plan: { id: string; digest: string } } }>({ type: 'qaJourneyReview', input: { key: `${projectId}:${id}:1`, environmentId: 'staging', baseUrl: `${SITE}/qa-probe/${page}` } });
    await must({ type: 'qaJourneyStart', planId: plan.id, digest: plan.digest, confirmChanges: true });
    let end: JourneyState['last'];
    await expect.poll(async () => {
      const s = await must<JourneyState>({ type: 'qaJourneyState' });
      end = s.running ? undefined : s.last;
      return end?.name;
    }, { timeout: 30_000, intervals: [100] }).toBe(`Book on ${id}`);
    progress.description = `${id} (${page}): ${end!.outcome}`;
    if (process.env.GITHUB_STEP_SUMMARY) {
      // These are synthetic case labels and runner outcome enums, not page data or test errors.
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- Journey probe ${id} (${page}): ${end!.outcome}\n`);
    }
    return `${end!.outcome}: ${end!.summary}`;
  };

  const staticReadBack = /^uncertain: .*already held before the last possible write/;
  expect(await run('booked')).toMatch(staticReadBack);
  expect(await run('refused')).toMatch(/^fail: .*step 1.*the site refused the request it sent \(\/qa-probe\/api\/422 answered 422\)/);
  expect(await run('read')).toMatch(/^fail: .*answered 422/);
  expect(await run('unseen')).toMatch(staticReadBack);
  // A no-store request that the page never consumes may be invisible to
  // Resource Timing. A static second-page read-back cannot verify the claim;
  // checking for the claimed record itself after navigating again fails.
  expect(await run('unseen', {}, { via: { url: '{{baseUrl}}/' }, checks: [{ kind: 'text', contains: 'Clinic' }] })).toMatch(/^uncertain: .*already held before the last possible write/);
  expect(await run('unseen', {}, { via: { url: '{{baseUrl}}/' }, checks: [booked] })).toMatch(/^fail/);
  expect(await run('refused', { covers: ['validation_error'] })).toMatch(staticReadBack);
  expect(await run('honest')).toMatch(staticReadBack);
  expect(await run('broken', {}, {
    via: { url: '{{baseUrl}}/../record' },
    checks: [{ kind: 'text', contains: 'Booking R51 is stored.' }],
  })).toMatch(/^uncertain: .*answered 500\), which may or may not matter/);
  // Where the step looks for a control that a visitor finds in the menu.
  const click = { type: 'click' as const, target: catalogue };
  expect(await run('menu', { action: click })).toMatch(/^uncertain: .*inside "Menu", which is closed/);
  expect(await run('menu', { expect: [{ kind: 'element', target: catalogue }] })).toMatch(/^uncertain: .*inside "Menu"/);
  expect(await run('nowhere', { action: click })).toMatch(/^fail/);
  // Focus is a finding of its own, while the static booking read-back stays uncertain.
  for (const page of ['modal', 'unfocused']) expect(await run(page)).toMatch(staticReadBack);
});

test('the reader itself: which dialog has to take the focus', async ({ context }) => {
  const { openedDialog, probePage } = await import('../../src/qa/journeys/probe');
  const page = await context.newPage();
  const seen: Record<string, boolean | undefined> = {};
  for (const name of ['modal', 'shown', 'unfocused', 'late', 'booked']) {
    await page.goto(`${SITE}/qa-probe/${name}/`);
    const before = (await page.evaluate(probePage, { origin: SITE }))!;
    await page.evaluate(() => document.getElementById('go')!.click());
    await page.waitForTimeout(500);
    seen[name] = openedDialog(before, (await page.evaluate(probePage, { origin: SITE, since: before.mark }))!)?.focused;
  }
  expect(seen).toEqual({ modal: true, shown: true, unfocused: false, late: true, booked: undefined });
  expect(await page.evaluate(probePage, { origin: 'https://other.example.test' })).toBeNull();
});
