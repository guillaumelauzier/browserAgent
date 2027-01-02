import { expect, FIXTURE, test } from './fixtures';
import type { CandidateView } from '../../src/candidate/service';

/** Job shortlist started from the run panel (#370): a synthetic person and synthetic jobs; no page is opened and nothing is sent. */
test('a job shortlist from the run panel saves drafts for review, and the jobs are still there afterwards', async ({ panel, send, context }) => {
  expect((await send({
    type: 'projectSave', active: true,
    config: {
      name: 'Synthetic search', roles: [], icp: [], worksheets: [], limits: { maxPages: 6, maxActions: 20, maxMinutes: 5, maxModelCalls: 0 },
      environments: [{ id: 'test', label: 'Test', kind: 'test', sites: [{ origin: FIXTURE }], excludedPaths: [], allow: ['observe', 'navigate'] }],
    },
  })).ok).toBe(true);
  await send({ type: 'candidateProfileCreate', name: 'Another Synthetic' });
  const created = await send<{ id: string }>({ type: 'candidateProfileCreate', name: 'Alex Synthetic' });
  if (!created.ok) throw new Error('no profile');
  const profileId = created.data.id;
  const fact = await send<{ id: string; revision: number }>({ type: 'candidateFactSave', profileId, fact: { kind: 'skill', texts: { en: 'Copy editing' }, effectiveDate: '2020-01-01', uses: ['cover_letter'], source: { kind: 'owner', note: 'My records' } } });
  if (!fact.ok) throw new Error('no fact');
  expect((await send({ type: 'candidateFactVerify', profileId, id: fact.data.id, revision: fact.data.revision })).ok).toBe(true);
  await panel.setViewportSize({ width: 320, height: 800 });

  await panel.getByRole('tab', { name: 'Applications' }).click();
  await panel.getByLabel('Candidate profile', { exact: true }).selectOption({ label: 'Alex Synthetic' });
  await panel.getByLabel(/^Job text/).fill('Title: Editor\nEmployer: Example Ltd\nLocation: Zurich\nRequirements\n- Copy editing');
  await panel.getByRole('button', { name: 'Compare with my facts' }).click();
  await expect(panel.getByTestId('job-shortlist')).toContainText('Editor');

  const pages: string[] = [];
  context.on('page', (page) => pages.push(page.url()));
  await panel.getByRole('tab', { name: 'Workflows' }).click();
  await panel.getByLabel('Kind of run').selectOption('job_shortlist');
  await panel.getByLabel('Candidate profile').selectOption({ label: 'Alex Synthetic' });
  await panel.getByLabel('Drafts for the best jobs, at most').fill('1');
  await panel.getByRole('button', { name: 'Review the plan' }).click();
  const plan = panel.getByTestId('capability-review');
  await expect(plan).toContainText('1 job you brought. Candidate profile: Alex Synthetic');
  await expect(plan).toContainText('Saves at most 1 cover letter draft');
  await panel.getByRole('button', { name: 'Approve and start' }).click();
  const run = panel.getByTestId('capability-run').first();
  await expect(run).toContainText('Finished', { timeout: 20_000 });
  await expect(run).toContainText('Drafts saved: 1');
  await expect(run).not.toContainText('Example Ltd');
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  await panel.getByRole('button', { name: 'Open the jobs' }).click();
  await expect(panel.getByTestId('candidate-saved-draft')).toContainText('Editor at Example Ltd');
  await expect(panel.getByTestId('job-shortlist')).toContainText('Editor');
  const view = await send<CandidateView>({ type: 'candidateProfileGet', profileId });
  expect(view.ok && view.data.drafts).toHaveLength(1);
  expect(pages).toEqual([]);

  panel.once('dialog', (d) => void d.accept());
  await panel.getByRole('button', { name: 'Delete profile' }).click();
  await expect(panel.getByTestId('candidate-saved-draft')).toHaveCount(0);
  expect(await panel.evaluate((id) => chrome.storage.session.get(`jobInbox:${id}`), profileId)).toEqual({});
});
