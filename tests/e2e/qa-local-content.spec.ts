import { expect, FIXTURE, test } from './fixtures';
import type { CapabilityOverview, CapabilityReview } from '../../src/capabilities/types';
import type { ProjectProfile } from '../../src/projects/types';

const landing = `${FIXTURE}/qa-local-content/reporting.html`;

test('approved audit reviews visible content against a local audience without clicking the CTA', async ({ send, openFixture }) => {
  const project = await send<ProjectProfile>({
    type: 'projectSave', active: true,
    config: {
      name: 'Fictional distribution workspace', roles: [], icp: [], worksheets: [],
      limits: { maxPages: 3, maxActions: 12, maxMinutes: 5, maxModelCalls: 0 },
      environments: [{ id: 'test', label: 'Test', kind: 'test', sites: [{ origin: FIXTURE }], excludedPaths: [], allow: ['observe', 'navigate'] }],
    },
  });
  if (!project.ok) throw new Error(project.error.message);
  const { page, tabId } = await openFixture('/index.html');
  const review = await send<CapabilityReview>({
    type: 'capabilityReview', capability: 'ux_audit', projectId: project.data.id, environmentId: 'test', startUrls: [landing],
    settings: { watchSeconds: 1, contentProfile: {
      id: 'ops', label: 'Operations teams', locale: 'en-GB', stage: 'exploring',
      goals: [{ id: 'sso', topic: 'capability', text: 'Learn whether single sign-on is offered.', terms: ['single sign-on'] }],
      objections: [], vocabulary: { uses: [], avoids: [] },
    } },
  });
  if (!review.ok) throw new Error(review.error.message);
  expect(review.data.plan.steps.join(' ')).toContain('selected local audience');
  const { id: planId, digest } = review.data.preview.plan;
  const start = await send({ type: 'capabilityStart', planId, digest, tabId });
  expect(start.ok).toBe(true);
  const run = async () => {
    const result = await send<CapabilityOverview>({ type: 'capabilityOverview' });
    if (!result.ok) throw new Error(result.error.message);
    return result.data.runs.find((r) => r.planId === planId);
  };
  await expect.poll(async () => (await run())?.status, { timeout: 30_000 }).toBe('finished');
  const done = await run();
  expect(done?.defects).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: expect.stringMatching(/link|action/i) }),
  ]));
  expect(done?.hypotheses).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: expect.stringMatching(/answer|capability/i) }),
  ]));
  expect(page.url()).toBe(landing);
  await expect(page.getByRole('link', { name: 'Start your trial' })).toHaveAttribute('href', '#missing-rehearsal');
});
