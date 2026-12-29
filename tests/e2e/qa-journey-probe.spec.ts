import { expect, FIXTURE, test } from './fixtures';
import type { Route } from '@playwright/test';
import type { ProjectProfile } from '../../src/projects/types';
import type { JourneyState } from '../../src/qa/journeys/JourneyService';
import type { JourneyCheck, JourneyStep } from '../../src/qa/journeys/types';

/** What a journey asks the page besides its text (#352, #371), with the installed extension: requests, dialogs, closed menus. */
const send = (status: number, text = 'Your visit is booked') => `const r = await fetch('/qa-probe/api/${status}', { method: 'POST', body: 'x' }); out.textContent = ${JSON.stringify(text)};`;
const PAGES: Record<string, { script?: string; body?: string }> = {
  booked: { script: send(201) },
  refused: { script: send(422) },
  broken: { script: send(500) },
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

const answer = (r: Route) => {
  const [, , kind, status] = new URL(r.request().url()).pathname.split('/');
  return kind === 'api' ? r.fulfill({ status: Number(status), body: '{}' }) : r.fulfill({ contentType: 'text/html', body: html(PAGES[kind!]!) });
};

test('a journey sees refused requests, dialogs without focus and closed menus', async ({ send: ask, context }) => {
  test.setTimeout(120_000);
  await context.route('**/qa-probe/**', answer);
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
      environments: [{ id: 'staging', label: 'Staging', kind: 'staging', sites: [{ origin: FIXTURE }], excludedPaths: [], allow: ['observe', 'navigate', 'interact', 'mutate'] }],
    },
  });
  const booked: JourneyCheck = { kind: 'text', contains: 'Your visit is booked' };
  const catalogue = { role: 'link', name: 'Catalogue' };
  let n = 0;
  const run = async (page: string, over: Partial<JourneyStep> = {}) => {
    const id = `probe-${++n}`;
    const saved = await must<{ ok: boolean; problems?: unknown }>({
      type: 'qaJourneySave', projectId,
      json: JSON.stringify({
        schemaVersion: 1, id, name: `Book on ${id}`, version: 1, start: '{{baseUrl}}/', budgetMs: 30_000,
        steps: [{ id: 'send', action: { type: 'click', target: { role: 'button', name: 'Next' } }, budgetMs: 1_500, expect: [booked], ...over }],
        goal: { description: 'The visit is booked.', checks: [{ kind: 'text', contains: 'Clinic' }], readBack: { via: 'reload' } },
      }),
    });
    expect(saved, JSON.stringify(saved.problems)).toMatchObject({ ok: true });
    const { preview: { plan } } = await must<{ preview: { plan: { id: string; digest: string } } }>({ type: 'qaJourneyReview', input: { key: `${projectId}:${id}:1`, environmentId: 'staging', baseUrl: `${FIXTURE}/qa-probe/${page}` } });
    await must({ type: 'qaJourneyStart', planId: plan.id, digest: plan.digest, confirmChanges: true });
    let end: JourneyState['last'];
    await expect.poll(async () => {
      const s = await must<JourneyState>({ type: 'qaJourneyState' });
      end = s.running ? undefined : s.last;
      return end?.name;
    }, { timeout: 30_000, intervals: [100] }).toBe(`Book on ${id}`);
    return `${end!.outcome}: ${end!.summary}`;
  };

  expect(await run('booked')).toMatch(/^pass/);
  expect(await run('refused')).toMatch(/^fail: .*step 1.*the site refused the request it sent \(\/qa-probe\/api\/422 answered 422\)/);
  expect(await run('refused', { covers: ['validation_error'] })).toMatch(/^pass/);
  expect(await run('honest')).toMatch(/^pass/);
  expect(await run('broken')).toMatch(/^uncertain: .*answered 500\), which may or may not matter/);
  // Where the step looks for a control that a visitor finds in the menu.
  const click = { type: 'click' as const, target: catalogue };
  expect(await run('menu', { action: click })).toMatch(/^uncertain: .*inside "Menu", which is closed/);
  expect(await run('menu', { expect: [{ kind: 'element', target: catalogue }] })).toMatch(/^uncertain: .*inside "Menu"/);
  expect(await run('nowhere', { action: click })).toMatch(/^fail/);
  // The journey passes with every kind of dialog; the focus is a finding of its own.
  for (const page of ['modal', 'unfocused']) expect(await run(page)).toMatch(/^pass/);
});

test('the reader itself: which dialog has to take the focus', async ({ context }) => {
  await context.route('**/qa-probe/**', answer);
  const { openedDialog, probePage } = await import('../../src/qa/journeys/probe');
  const page = await context.newPage();
  const seen: Record<string, boolean | undefined> = {};
  for (const name of ['modal', 'shown', 'unfocused', 'late', 'booked']) {
    await page.goto(`${FIXTURE}/qa-probe/${name}/`);
    const before = (await page.evaluate(probePage, { origin: FIXTURE }))!;
    await page.evaluate(() => document.getElementById('go')!.click());
    await page.waitForTimeout(500);
    seen[name] = openedDialog(before, (await page.evaluate(probePage, { origin: FIXTURE, since: before.mark }))!)?.focused;
  }
  expect(seen).toEqual({ modal: true, shown: true, unfocused: false, late: true, booked: undefined });
  expect(await page.evaluate(probePage, { origin: 'https://other.example.test' })).toBeNull();
});
