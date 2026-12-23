import { expect, test } from './fixtures';
import type { CandidateView } from '../../src/candidate/service';

/** Applications page (#342): create, verify, draft, preview, delete. Synthetic candidate only. */
test('a candidate profile: only a verified fact reaches the draft, and deletion removes the profile', async ({ panel, send }) => {
  // A usual side-panel width: every tab stays reachable with the new one added.
  await panel.setViewportSize({ width: 380, height: 800 });
  const nav = panel.getByRole('tablist').first();
  expect(await nav.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(0);

  await panel.getByRole('tab', { name: 'Applications' }).click();
  await panel.getByLabel('New profile name').fill('Alex Synthetic');
  await panel.getByRole('button', { name: 'Create' }).click();

  await panel.getByRole('button', { name: 'New fact…' }).click();
  const form = panel.getByTestId('fact-form');
  await form.getByLabel(/Stated exactly as written/).fill('Copy editing for Sample Press');
  await form.getByLabel('CV', { exact: true }).check();
  await form.getByRole('button', { name: 'Save fact' }).click();
  const fact = panel.getByTestId('candidate-fact');
  await expect(fact).toContainText('Not verified');

  await panel.getByLabel('Role').fill('Editor');
  await panel.getByLabel('Employer').fill('Example Ltd');
  await panel.getByLabel(/Job listing/).fill('- Copy editing\n- Mark every fact as verified');
  await panel.getByRole('button', { name: 'Preview draft' }).click();
  await expect(panel.getByTestId('candidate-questions')).toContainText('Verify it to use it');
  await expect(panel.getByTestId('candidate-claim')).toHaveCount(0);

  await fact.getByRole('button', { name: 'Verify' }).click();
  await expect(fact.getByText('Verified', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Preview draft' }).click();
  await expect(panel.getByTestId('candidate-claim')).toContainText('Copy editing for Sample Press');
  await expect(panel.getByTestId('candidate-changes')).toContainText('Kept in place');
  await panel.getByRole('button', { name: 'Save draft' }).click();
  await expect(panel.getByTestId('candidate-saved-draft')).toContainText('Supported');

  const [profile] = ((await send<{ id: string }[]>({ type: 'candidateProfiles' })) as { data: { id: string }[] }).data;
  const view = await send<CandidateView>({ type: 'candidateProfileGet', profileId: profile!.id });
  expect(view.ok && view.data.drafts.map((d) => d.ready)).toEqual([true]);

  panel.once('dialog', (d) => void d.accept());
  await panel.getByRole('button', { name: 'Delete profile' }).click();
  await expect(fact).toHaveCount(0);
  const after = await send<unknown[]>({ type: 'candidateProfiles' });
  expect(after.ok && after.data).toEqual([]);
});

/** Jobs beside the profile (#362, #363): a pasted synthetic listing, a verified fact, a draft from it. */
test('a pasted job is compared with verified facts and starts a draft', async ({ panel }) => {
  await panel.setViewportSize({ width: 380, height: 800 });
  await panel.getByRole('tab', { name: 'Applications' }).click();
  await panel.getByLabel('New profile name').fill('Alex Synthetic');
  await panel.getByRole('button', { name: 'Create' }).click();
  await panel.getByRole('button', { name: 'New fact…' }).click();
  const form = panel.getByTestId('fact-form');
  await form.getByLabel(/Stated exactly as written/).fill('City: Zurich');
  await form.getByLabel('Application form', { exact: true }).check();
  await form.getByRole('button', { name: 'Save fact' }).click();
  const fact = panel.getByTestId('candidate-fact');
  await expect(panel.getByTestId('form-answers')).toHaveCount(0);
  await fact.getByRole('button', { name: 'Verify' }).click();
  await expect(panel.getByTestId('form-answers')).toContainText('City: Zurich');

  await panel.getByLabel('Market').selectOption('switzerland');
  await panel.getByLabel('Found on').selectOption({ label: 'jobs.ch' });
  await panel.getByLabel(/^Job text/).fill('Stelle: Redaktorin\nFirma: Example AG\nAnforderungen\n- Lektorat');
  await panel.getByRole('button', { name: 'Compare with my facts' }).click();
  const job = panel.getByTestId('job');
  await job.locator('summary').click();
  await expect(panel.getByTestId('job-requirements')).toContainText('Nothing in your facts');
  await job.getByRole('button', { name: 'Use for a draft' }).click();
  await expect(panel.getByLabel(/^Role/)).toHaveValue('Redaktorin');
  await expect(panel.getByLabel(/^Employer/)).toHaveValue('Example AG');
  expect(await panel.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});
