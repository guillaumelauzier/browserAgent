import { resolve } from 'node:path';
import type { APIRequestContext, BrowserContext, Page } from '@playwright/test';
import type { CandidateView } from '../../src/candidate/service';
import type { Envelope } from '../../src/shared/types/messages';
import { expect, FIXTURE, test } from './fixtures';

/**
 * RUN-02 (#373): workflows started from the run panel in the installed
 * extension, with its worker stopped in the middle of each side effect.
 *
 * Synthetic contacts, jobs and employer; a mock Google and no live account, so
 * this is not live certification. Expected cells are typed out by hand.
 */
const SHEET_ID = 'SYNTHETICrun02EXAMPLEsheet00000001';
const GREY = { red: 0xe0 / 255, green: 0xe0 / 255, blue: 0xe0 / 255 };
const ADA = 'https://www.linkedin.com/in/run02-restart-ada';
const BO = 'https://www.linkedin.com/in/run02-restart-bo';
const SOURCE = ['CRM ID', 'LinkedIn', 'Role', 'Industry', 'Business email', 'Business phone'];
const PROJECT = ['Source row', 'URL', 'ICP fit', 'Reviewed', 'Email Address', 'Phone'];

type Send = <T>(msg: Record<string, unknown>) => Promise<Envelope<T>>;
interface Sheet { title: string; values: string[][]; formats?: Record<string, unknown> }

async function ask<T>(send: Send, msg: Record<string, unknown>): Promise<T> {
  const r = await send<T>(msg);
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
}

/** Ends the extension's worker as Chrome does; the next message starts a new one. */
async function stopWorker(context: BrowserContext, panel: Page): Promise<void> {
  const cdp = await context.newCDPSession(panel);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();
}

const saveProject = (send: Send) => ask(send, {
  type: 'projectSave', active: true,
  config: {
    name: 'Synthetic site', roles: [], icp: [], worksheets: [], limits: { maxPages: 6, maxActions: 20, maxMinutes: 5, maxModelCalls: 0 },
    environments: [{ id: 'test', label: 'Test', kind: 'test', sites: [{ origin: FIXTURE }], excludedPaths: [], allow: ['observe', 'navigate'] }],
  },
});

/** From the Workflows tab: review the plan of a kind of run, then start it. */
async function launch(panel: Page, kind: string, more: () => Promise<void> = async () => undefined): Promise<void> {
  await panel.getByRole('tab', { name: 'Workflows' }).click();
  await panel.getByLabel('Kind of run').selectOption(kind);
  await more();
  await panel.getByRole('button', { name: 'Review the plan' }).click();
  await expect(panel.getByTestId('capability-review')).toContainText('Sent or published: nothing');
  await panel.getByRole('button', { name: 'Approve and start' }).click();
}

/* ---------------- CRM ---------------- */

async function prepareCrm(send: Send, request: APIRequestContext): Promise<void> {
  await request.post(`${FIXTURE}/mock-google/reset`, { data: {
    [SHEET_ID]: { title: 'Synthetic CRM', sheets: [
      { sheetId: 5, title: 'Contacts', values: [SOURCE, ['EX-1', ADA, 'Engineer', 'Software', '', ''], ['EX-2', BO, 'Engineer', 'Retail', '', '']] },
      { sheetId: 6, title: 'Technical', values: [PROJECT] },
      { sheetId: 7, title: 'Software', values: [PROJECT] },
    ] },
  } });
  await saveProject(send);
  await ask(send, { type: 'googleConnect' });
  await ask(send, {
    type: 'crmConfigure',
    sheet: { url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`, sheetId: 5 },
    schema: { headerRow: 1, columns: { crmId: 'CRM ID', profileUrl: 'LinkedIn', role: 'Role', industry: 'Industry', email: 'Business email', phone: 'Business phone' } },
    taxonomy: { version: 2, segments: [], projects: [
      { id: 'technical', label: 'Technical', include: [{ attribute: 'role', match: { anyOf: ['Engineer'] } }] },
      { id: 'software', label: 'Software', include: [{ attribute: 'industry', match: { anyOf: ['Software'] } }] },
    ] },
    destinations: [{ title: 'Technical', projectId: 'technical' }, { title: 'Software', projectId: 'software' }],
  });
  await ask(send, { type: 'crmImport' });
  await ask(send, { type: 'crmCapture', input: { contactId: 'crm:ex-1', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: 'ada.run02@example.test' } } });
  await ask(send, { type: 'crmReview', contactId: 'crm:ex-2', action: 'no_contact_info' });
}

/** A row without its trailing empty cells. */
const trimmed = (row: string[]): string[] => row.slice(0, row.findLastIndex((v) => v !== '') + 1);
const sheetsNow = async (request: APIRequestContext): Promise<Sheet[]> => (await (await request.get(`${FIXTURE}/mock-google/state`)).json())[SHEET_ID].sheets;
const writesNow = async (request: APIRequestContext): Promise<{ held: number; cells: Record<string, number> }> => (await request.get(`${FIXTURE}/mock-google/writes`)).json();

async function approveAll(panel: Page): Promise<void> {
  const sync = panel.getByTestId('crm-sync');
  await expect(panel.getByTestId('crm-sync-status')).toHaveText('awaiting approval');
  for (const box of await sync.getByRole('checkbox').all()) if (!(await box.isChecked())) await box.evaluate((el) => (el as HTMLInputElement).click());
  await panel.getByRole('button', { name: 'Approve & write', exact: true }).click();
}

for (const kind of ['values', 'format', 'project'] as const) {
  for (const applied of [true, false]) {
    // What the check finds: everything written, more to write, or a project write that did not arrive.
    const afterCheck = kind !== 'project' ? 'paused' : applied ? 'completed' : 'blocked';
    test(`CRM: worker stopped during a ${kind} write that was ${applied ? 'applied' : 'lost'}`, async ({ context, panel, request, send }) => {
      test.setTimeout(120_000);
      await prepareCrm(send, request);
      await panel.reload();

      // Stopped while the run reads the worksheet: it continues by itself and has written nothing.
      await request.post(`${FIXTURE}/mock-google/hold-next`, { data: { kind: 'read' } });
      await launch(panel, 'crm_review');
      await expect.poll(async () => (await writesNow(request)).held).toBe(1);
      await stopWorker(context, panel);
      const run = panel.getByTestId('capability-run').first();
      await expect(run).toContainText('Finished', { timeout: 60_000 });
      await expect(panel.getByTestId('capability-run')).toHaveCount(1);
      expect((await writesNow(request)).cells).toEqual({});

      await panel.getByRole('button', { name: 'Open the CRM review' }).click();
      await request.post(`${FIXTURE}/mock-google/hold-next`, { data: { kind, applied } });
      await approveAll(panel);
      await expect.poll(async () => (await writesNow(request)).held, { timeout: 20_000 }).toBe(1);
      const sent = (await writesNow(request)).cells;
      await stopWorker(context, panel);

      // Nothing is sent again before the owner has the sheet checked.
      const status = panel.getByTestId('crm-sync-status');
      await expect(status).toHaveText('needs reconciliation', { timeout: 30_000 });
      expect((await writesNow(request)).cells).toEqual(sent);
      await panel.getByRole('button', { name: 'Check the sheet (reconcile)' }).click();
      expect((await writesNow(request)).cells).toEqual(sent);

      await expect(status).toHaveText(afterCheck);
      if (afterCheck === 'paused') await panel.getByRole('button', { name: 'Resume', exact: true }).click();
      if (!applied) {
        // The project worksheets wait until the contact sheet is confirmed: the owner discards this sync and approves what is left.
        await expect(status).toHaveText('blocked', { timeout: 20_000 });
        await panel.getByTestId('crm-sync').getByRole('button', { name: 'Discard' }).click();
        await panel.getByRole('button', { name: 'Preview changes' }).click();
        await approveAll(panel);
      }
      await expect(status).toHaveText('completed', { timeout: 20_000 });

      const expectExact = async () => {
        expect((await sheetsNow(request)).map((s) => [s.title, s.values.map(trimmed), s.formats ?? {}])).toEqual([
          ['Contacts', [SOURCE, ['EX-1', ADA, 'Engineer', 'Software', 'ada.run02@example.test'], ['EX-2', BO, 'Engineer', 'Retail']], { '3,5': GREY, '3,6': GREY }],
          ['Technical', [PROJECT, ['2', ADA, 'Strong candidate', '', 'ada.run02@example.test'], ['3', BO, 'Strong candidate']], { '3,5': GREY, '3,6': GREY }],
          ['Software', [PROJECT, ['2', ADA, 'Strong candidate', '', 'ada.run02@example.test']], {}],
        ]);
      };
      await expectExact();
      const written = (await writesNow(request)).cells;
      expect(Object.entries(written).filter(([, times]) => times !== 1)).toEqual([]);

      // The same run again finds nothing to do.
      await launch(panel, 'crm_review');
      await expect(panel.getByTestId('capability-run')).toHaveCount(2);
      await expect(run).toContainText('Finished', { timeout: 20_000 });
      await expect(run).toContainText('Empty cells to fill: 0');
      await expectExact();
      expect((await writesNow(request)).cells).toEqual(written);
    });
  }
}

/* ---------------- Jobs ---------------- */

const FORM = resolve(import.meta.dirname, '../fixtures/jobs/application-form.html');

test('Jobs: worker stopped while drafts are saved and while an approved application is sent: one draft, one application', async ({ context, panel, send }) => {
  test.setTimeout(120_000);
  await saveProject(send);
  const { id: profileId } = await ask<{ id: string }>(send, { type: 'candidateProfileCreate', name: 'Ada Synthetic' });
  const fact = await ask<{ id: string; revision: number }>(send, { type: 'candidateFactSave', profileId, fact: { kind: 'skill', texts: { en: 'Copy editing' }, effectiveDate: '2020-01-01', uses: ['cover_letter'], source: { kind: 'owner', note: 'Synthetic' } } });
  await ask(send, { type: 'candidateFactVerify', profileId, id: fact.id, revision: fact.revision });
  await panel.setViewportSize({ width: 380, height: 800 });
  await panel.getByRole('tab', { name: 'Applications' }).click();
  await panel.getByLabel(/^Job text/).fill('Title: Editor\nEmployer: Example Robotics GmbH\nReference: REQ-12\nRequirements\n- Copy editing');
  await panel.getByRole('button', { name: 'Compare with my facts' }).click();
  await expect(panel.getByTestId('job-shortlist')).toContainText('Editor');

  // The draft is saved within milliseconds, so the moment of this stop is not controlled: whatever it hits, one draft is the result.
  await launch(panel, 'job_shortlist', async () => {
    await panel.getByLabel('Candidate profile').selectOption({ label: 'Ada Synthetic' });
    await panel.getByLabel('Drafts for the best jobs, at most').fill('1');
  });
  const run = panel.getByTestId('capability-run').first();
  await expect(run).toBeVisible();
  await stopWorker(context, panel);
  await expect(run).toContainText('Finished', { timeout: 60_000 });
  expect((await ask<CandidateView>(send, { type: 'candidateProfileGet', profileId })).drafts).toHaveLength(1);

  await panel.getByRole('button', { name: 'Open the jobs' }).click();
  await panel.getByTestId('job').locator('summary').first().click();
  await panel.getByRole('button', { name: 'Fill in its form' }).click();
  const url = `${FIXTURE}/application-form.html`;
  await context.route(url, (route) => route.fulfill({ path: FORM, contentType: 'text/html; charset=utf-8' }));
  const page = await context.newPage();
  await page.goto(url);
  await page.evaluate(() => {
    document.getElementById('password')!.parentElement!.remove();
    for (const [id, v] of [['first', 'Ada'], ['last', 'Sample'], ['email', 'ada@example.test']]) (document.getElementById(id!) as HTMLInputElement).value = v!;
    (document.getElementById('terms') as HTMLInputElement).checked = true;
    document.getElementById('application')!.addEventListener('submit', () => {
      document.body.innerHTML = '<p>One moment please</p>';
      console.log('application received');
      // Keeps the page busy: the worker waits for the answer to its click when it is stopped.
      const until = performance.now() + 3_000;
      while (performance.now() < until);
    });
  });
  const sends = () => page.evaluate(() => (window as unknown as { sends: string[] }).sends);
  await page.bringToFront();
  await panel.getByRole('button', { name: 'Use the open tab' }).click();
  await panel.getByRole('checkbox', { name: /takes applications/ }).check();
  await panel.getByRole('button', { name: 'Last page: review and send' }).click();
  await expect(panel.getByTestId('application-review')).toContainText('ada@example.test');
  await panel.bringToFront();
  await panel.getByText(/^Send exactly this application/).click();
  await panel.getByText(/^I checked every earlier step/).click();
  await panel.getByRole('button', { name: 'Submit application' }).click();
  const received = page.waitForEvent('console', (m) => m.text() === 'application received');
  await panel.getByTestId('approval-bar').getByRole('button', { name: /Approve/ }).click();
  await received;
  await stopWorker(context, panel);

  // Sent, but not proved: it is never offered or sent again, and the owner has it checked by reading.
  await expect(panel.getByTestId('form-sent')).toContainText('Do not send it again', { timeout: 40_000 });
  const tracker = panel.getByTestId('application-tracker');
  await expect(tracker).toContainText('uncertain');
  await expect(panel.getByTestId('job')).toHaveCount(0);
  expect(await sends()).toEqual(['submit']);
  await page.evaluate(() => { document.body.innerHTML = '<h1>Example Robotics GmbH</h1><p>Your application for Editor has been received.</p>'; });
  await page.bringToFront();
  await tracker.getByRole('button', { name: 'Check the open page' }).click();
  await expect(tracker).toContainText('confirmed');
  expect(await sends()).toEqual(['submit']);

  // The next run leaves the job out and keeps the one draft.
  await panel.bringToFront();
  await launch(panel, 'job_shortlist', async () => {
    await panel.getByLabel('Candidate profile').selectOption({ label: 'Ada Synthetic' });
  });
  await expect(panel.getByTestId('capability-run')).toHaveCount(2);
  await expect(run).toContainText('Finished', { timeout: 20_000 });
  await expect(run).toContainText('Jobs left out: 1');
  expect((await ask<CandidateView>(send, { type: 'candidateProfileGet', profileId })).drafts).toHaveLength(1);
});
