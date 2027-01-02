import { resolve } from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';
import { expect, FIXTURE, test } from './fixtures';
import type { Envelope } from '../../src/shared/types/messages';

/**
 * Filling in an application form from the Applications page (#363), in the real
 * extension on the synthetic form of an invented employer. Not live-certified.
 */
const FORM = resolve(import.meta.dirname, '../fixtures/jobs/application-form.html');
const FACTS: [string, string][] = [['contact', 'First name: Ada'], ['contact', 'Email: ada@example.test'], ['contact', 'City: Zurich'], ['contact', 'Country: Switzerland'], ['skill', 'Highest degree: Master']];

type Send = <T>(msg: Record<string, unknown>) => Promise<Envelope<T>>;
async function ask<T>(send: Send, msg: Record<string, unknown>): Promise<T> {
  const r = await send<T>(msg);
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
}
// The job-board page is a local file: its address must never reach the real site.
test.use({ hostRules: ['MAP www.jobs.ch 127.0.0.1:9'] });

async function prepare(panel: Page, send: Send): Promise<string> {
  const { id: profileId } = await ask<{ id: string }>(send, { type: 'candidateProfileCreate', name: 'Ada Synthetic' });
  for (const [kind, text] of FACTS) {
    const f = await ask<{ id: string }>(send, { type: 'candidateFactSave', profileId, fact: { kind, texts: { en: text }, effectiveDate: '2020-01-01', uses: ['application_form'], source: { kind: 'owner', note: 'Synthetic' } } });
    await send({ type: 'candidateFactVerify', profileId, id: f.id, revision: 1 });
  }
  await panel.setViewportSize({ width: 380, height: 800 });
  await panel.getByRole('tab', { name: 'Applications' }).click();
  await panel.getByLabel(/^Job text/).fill('Title: Data Engineer\nEmployer: Example Robotics GmbH\nReference: REQ-12\nRequirements\n- Robots');
  await panel.getByRole('button', { name: 'Compare with my facts' }).click();
  await panel.getByTestId('job').locator('summary').click();
  await panel.getByRole('button', { name: 'Fill in its form' }).click();
  return profileId;
}
async function openForm(context: BrowserContext, url = `${FIXTURE}/application-form.html`): Promise<Page> {
  await context.route(url, (route) => route.fulfill({ path: FORM, contentType: 'text/html; charset=utf-8' }));
  const page = await context.newPage();
  await page.goto(url);
  await page.bringToFront();
  return page;
}
const values = (page: Page) => page.evaluate(() => Object.fromEntries(['first', 'email', 'ref-email', 'city', 'country', 'degree', 'salary', 'password'].map((id) => [id, (document.getElementById(id) as HTMLInputElement).value])));
const sends = (page: Page) => page.evaluate(() => (window as unknown as { sends: string[] }).sends);

test('the owner confirms the site, reviews every answer, and only then the form is filled in', async ({ context, panel, send }) => {
  await prepare(panel, send);
  await expect(panel.getByTestId('job')).toContainText('de-DE');
  await expect(panel.getByLabel('Language of the form')).toHaveValue('en');
  const page = await openForm(context);
  const empty = await values(page);
  await panel.getByRole('button', { name: 'Use the open tab' }).click();
  const read = panel.getByRole('button', { name: 'Read the form' });
  await expect(read).toBeDisabled();
  await panel.getByRole('checkbox', { name: /is where Example Robotics GmbH takes applications/ }).check();
  await read.click();
  const plan = panel.getByTestId('form-plan');
  await expect(plan).toContainText('Email *: ada@example.test');
  await expect(panel.getByTestId('form-yours')).toContainText('Salary expectations are yours to answer.');
  expect(await values(page)).toEqual(empty);
  await plan.getByRole('checkbox', { name: /City/ }).uncheck();
  expect(await panel.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await panel.getByRole('button', { name: 'Approve and fill in 4 fields' }).click();
  await expect(panel.getByTestId('form-result')).toContainText('4 answers, each read back from the page');
  expect(await values(page)).toEqual({ ...empty, first: 'Ada', email: 'ada@example.test', country: 'CH', degree: 'Master' });
  expect(await sends(page)).toEqual([]);

  // What is kept says that fields were filled in, never with what.
  const kept = JSON.stringify([await send({ type: 'getTimeline' }), await send({ type: 'getAuditLog', limit: 100 })]);
  expect(kept).toContain('"actionType":"type"');
  for (const answer of ['ada@example.test', 'Switzerland', 'Master']) expect(kept).not.toContain(answer);

  // The next step is read only when asked, and what is there already stays.
  await panel.getByRole('button', { name: 'Read the next step' }).click();
  await expect(plan).toContainText('City: Zurich');
  await expect(panel.getByRole('button', { name: 'Approve and fill in 1 field' })).toBeVisible();
});

test('a job board stays manual, a form that saves while typing needs a second yes, a changed fact needs a new review', async ({ context, panel, send }) => {
  const profileId = await prepare(panel, send);
  await openForm(context, 'https://www.jobs.ch/apply');
  await panel.getByRole('button', { name: 'Use the open tab' }).click();
  await expect(panel.getByTestId('form-manual')).toContainText('jobs.ch is a job board');
  await expect(panel.getByRole('button', { name: 'Read the form' })).toHaveCount(0);

  const page = await openForm(context);
  await page.evaluate(() => { document.getElementById('notice')!.textContent += '. Draft saved'; });
  await panel.getByRole('button', { name: 'Use the open tab' }).click();
  await panel.getByRole('checkbox', { name: /takes applications/ }).check();
  await panel.getByRole('button', { name: 'Read the form' }).click();
  const approve = panel.getByRole('button', { name: 'Approve and fill in 5 fields' });
  await expect(approve).toBeDisabled();
  await panel.getByRole('checkbox', { name: /saves while you fill it in/ }).check();
  await expect(approve).toBeEnabled();
  // Another window withdraws a fact after the review.
  const view = await ask<{ facts: { id: string }[] }>(send, { type: 'candidateProfileGet', profileId });
  await send({ type: 'candidateFactDelete', profileId, id: view.facts[0]!.id });
  await approve.click();
  await expect(panel.getByRole('alert')).toContainText('changed since the review');
  expect((await values(page)).email).toBe('');
});

/** The last page as the owner left it: complete, and what the site answers after Submit. */
async function lastPage(context: BrowserContext, answer: string): Promise<Page> {
  const page = await openForm(context);
  await page.evaluate((html) => {
    document.getElementById('password')!.parentElement!.remove();
    for (const [id, v] of [['first', 'Ada'], ['last', 'Sample'], ['email', 'ada@example.test']]) (document.getElementById(id!) as HTMLInputElement).value = v!;
    (document.getElementById('terms') as HTMLInputElement).checked = true;
    document.getElementById('application')!.addEventListener('submit', () => { document.body.innerHTML = html; });
  }, answer);
  return page;
}
async function review(panel: Page, page: Page): Promise<void> {
  await page.bringToFront();
  await panel.getByRole('button', { name: 'Use the open tab' }).click();
  await panel.getByRole('checkbox', { name: /takes applications/ }).check();
  await panel.getByRole('button', { name: 'Last page: review and send' }).click();
  await expect(panel.getByTestId('application-review')).toContainText('ada@example.test');
}
async function approve(panel: Page): Promise<void> {
  // Here the panel is a tab, and Chromium slows a tab in the background. Beside a page it is always visible.
  await panel.bringToFront();
  const submit = panel.getByRole('button', { name: 'Submit application' });
  await panel.getByText(/^Send exactly this application/).click();
  await expect(submit).toBeDisabled();
  await panel.getByText(/^I checked every earlier step/).click();
  await submit.click();
}

test('an approved application is sent once, confirmed from the receipt, and not offered again', async ({ context, panel, send }) => {
  await prepare(panel, send);
  const page = await lastPage(context, '<h1>Example Robotics GmbH</h1><p>Your application for Data Engineer has been received. Application number: AB-2027-77</p>');
  await review(panel, page);
  expect(await panel.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

  // An entry changed after the review: nothing is sent.
  await page.evaluate(() => { (document.getElementById('city') as HTMLInputElement).value = 'Bern'; });
  await approve(panel);
  await expect(panel.getByTestId('form-sent')).toContainText('changed since you approved it');
  expect(await sends(page)).toEqual([]);

  // Refused at the browser's own prompt: not sent either.
  await review(panel, page);
  await approve(panel);
  await panel.getByTestId('approval-bar').getByRole('button', { name: 'Reject' }).click();
  await expect(panel.getByTestId('form-sent')).toContainText('Not sent');
  expect(await sends(page)).toEqual([]);

  await review(panel, page);
  await approve(panel);
  await panel.getByTestId('approval-bar').getByRole('button', { name: /Approve/ }).click();
  await expect(panel.getByTestId('form-sent')).toContainText('reference AB-2027-77');
  expect(await sends(page)).toEqual(['submit']);
  await expect(panel.getByTestId('application-tracker')).toContainText('confirmed');
  await expect(panel.getByTestId('job')).toHaveCount(0);

  // What is kept names the job, never an answer.
  const stored = await panel.evaluate(async () => JSON.stringify(await chrome.storage.local.get('jobApplications')));
  expect(stored).toContain('Data Engineer');
  expect(stored + JSON.stringify([await send({ type: 'getTimeline' }), await send({ type: 'getAuditLog', limit: 100 })])).not.toContain('ada@example.test');

  // The same form again: refused before any approval.
  await lastPage(context, '');
  await panel.getByRole('button', { name: 'Use the open tab' }).click();
  await panel.getByRole('button', { name: 'Last page: review and send' }).click();
  await expect(panel.getByRole('alert')).toContainText('already have an application for this job (confirmed)');
});

test('without proof the result stays uncertain, survives a restart of the panel and is only checked by reading', async ({ context, panel, send }) => {
  await prepare(panel, send);
  const page = await lastPage(context, '<p>One moment please</p>');
  await review(panel, page);
  await approve(panel);
  await panel.getByTestId('approval-bar').getByRole('button', { name: /Approve/ }).click();
  await expect(panel.getByTestId('form-sent')).toContainText('Do not send it again', { timeout: 20_000 });
  await panel.reload();
  await panel.getByRole('tab', { name: 'Applications' }).click();
  const tracker = panel.getByTestId('application-tracker');
  await expect(tracker).toContainText('uncertain');
  // A page on another site is refused before it is read.
  const other = await context.newPage();
  await other.goto(`${FIXTURE.replace('127.0.0.1', 'localhost')}/form.html`);
  await other.bringToFront();
  await tracker.getByRole('button', { name: 'Check the open page' }).click();
  await expect(panel.getByRole('alert')).toContainText(`status page on ${FIXTURE}`);
  await page.evaluate(() => { document.body.innerHTML = '<h1>Example Robotics GmbH</h1><p>Your application for Data Engineer has been received.</p>'; });
  await page.bringToFront();
  await tracker.getByRole('button', { name: 'Check the open page' }).click();
  await expect(tracker).toContainText('confirmed');
  expect(await sends(page)).toEqual(['submit']);
});

test('statuses go to their own worksheet after a preview, and a later status updates the same row', async ({ panel, send, request }) => {
  const id = 'synthetic-spreadsheet-0000001';
  await request.post(`${FIXTURE}/mock-google/reset`, { data: { [id]: { title: 'My jobs', sheets: [{ sheetId: 1, title: 'Private notes', values: [['untouched']] }] } } });
  const sheets = async () => (await (await request.get(`${FIXTURE}/mock-google/state`)).json())[id].sheets as { title: string; values: string[][] }[];
  expect((await send({ type: 'googleConnect' })).ok).toBe(true);
  await prepare(panel, send);
  await panel.getByRole('button', { name: 'I sent it myself' }).click();
  const card = panel.getByTestId('sheet-export');
  await card.locator('summary').click();
  await card.getByLabel('Link of your spreadsheet').fill(`https://docs.google.com/spreadsheets/d/${id}/edit`);
  await card.getByRole('button', { name: 'Use this spreadsheet' }).click();
  await card.getByRole('button', { name: 'Compare with the Sheet' }).click();
  await expect(panel.getByTestId('sheet-preview')).toContainText('A new worksheet “Applications” is added to My jobs');
  expect(await panel.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  expect(await sheets()).toHaveLength(1);
  await card.getByRole('button', { name: 'Write 1 row' }).click();
  await expect(panel.getByTestId('sheet-result')).toContainText('read back from the Sheet');
  expect((await sheets())[1]).toMatchObject({ title: 'Applications', values: [expect.arrayContaining(['Employer', 'Application ID']), expect.arrayContaining(['Example Robotics GmbH', 'Data Engineer', 'REQ-12', 'submitted'])] });

  const tracker = panel.getByTestId('application-tracker');
  await tracker.locator('summary').click();
  await tracker.getByLabel('What happened').selectOption({ label: 'It arrived' });
  await tracker.getByLabel('How you know').fill('E-mail');
  await tracker.getByRole('button', { name: 'Save' }).click();
  await expect(tracker).toContainText('confirmed');
  await card.getByRole('button', { name: 'Compare with the Sheet' }).click();
  await expect(panel.getByTestId('sheet-preview')).toContainText('submitted → confirmed');
  await card.getByRole('button', { name: 'Write 1 row' }).click();
  await expect(panel.getByTestId('sheet-result')).toContainText('Written');
  const after = await sheets();
  expect(after[0]!.values).toEqual([['untouched']]);
  expect(after[1]!.values).toHaveLength(2);
  expect(after[1]!.values[1]![3]).toBe('confirmed');
});
