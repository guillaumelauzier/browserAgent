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
