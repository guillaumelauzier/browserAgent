import { expect, FIXTURE, test } from './fixtures';
import type { ProjectProfile } from '../../src/projects/types';
import { billingDenied, editorSave } from '../fixtures/qaJourneys';

/** Saved journeys from the panel (#349, #357): the real extension, project scope, controller and storage, on synthetic pages. */
const project = {
  name: 'Synthetic editor',
  environments: [{ id: 'staging', label: 'Staging', kind: 'staging', sites: [{ origin: FIXTURE }], excludedPaths: ['/qa-journeys/broken-2'], allow: ['observe', 'navigate', 'interact', 'mutate'] }],
  roles: [], icp: [], worksheets: [],
  limits: { maxPages: 20, maxActions: 40, maxMinutes: 10, maxModelCalls: 0 },
};

test('a journey is saved, reviewed and run from the QA page, and a failure names its version and step', async ({ panel, send, context }) => {
  test.setTimeout(90_000);
  await send({ type: 'updateSettings', patch: { executionMode: 'autonomous' } });
  const saved = await send<ProjectProfile>({ type: 'projectSave', active: true, config: project });
  if (!saved.ok) throw new Error(saved.error.message);
  await panel.getByRole('tab', { name: 'QA' }).click();
  const box = panel.getByTestId('qa-journeys');
  const add = async (def: unknown) => {
    const field = box.getByLabel(/^Definition/);
    if (!(await field.isVisible())) await box.getByText('Add a journey').click();
    await field.fill(JSON.stringify(def));
    await box.getByRole('button', { name: 'Save the journey' }).click();
  };
  await add({ ...editorSave, steps: [] });
  await expect(box.getByRole('alert')).toContainText('steps');
  await add({ ...editorSave, role: undefined });
  await expect(box.getByText('Journey saved.')).toBeVisible();

  const last = box.getByTestId('qa-journey-last');
  const review = async (site: string) => {
    await box.getByLabel('Address of the site').fill(`${FIXTURE}/qa-journeys/${site}`);
    await box.getByRole('button', { name: 'Review this journey' }).click();
  };
  const run = async (site: string, result: string) => {
    await review(site);
    const go = box.getByRole('button', { name: 'Run the journey' });
    await expect(go).toBeDisabled();
    await box.getByText('This journey may change data on Staging').click();
    await go.click();
    await expect(box.getByRole('button', { name: 'Cancel the journey' })).toBeVisible();
    await expect(last).toContainText(result, { timeout: 40_000 });
  };
  await review('broken-2');
  await expect(box.getByRole('alert')).toContainText('excluded');

  const tabs = context.pages().length;
  await run('clean', 'Passed');
  await run('broken', 'Failed');
  await expect.poll(() => context.pages().length).toBe(tabs);
  await expect(panel.getByTestId('qa-run')).toHaveCount(2);

  await last.getByRole('button', { name: 'Open the report' }).click();
  const finding = panel.getByTestId('qa-finding');
  await expect(finding).toHaveCount(1);
  await finding.locator('summary').click();
  await expect(finding).toContainText('The goal is not shown again after a fresh load');
  await expect(finding).toContainText(`The journey "${editorSave.name}", version 1, reaches its goal`);

  // The saved journey is chosen. Its role is not one of the project.
  await add(billingDenied);
  await expect(box.getByText(`Goal: ${billingDenied.goal.description}`)).toBeVisible();
  await box.getByLabel('Address of the site').fill(`${FIXTURE}/qa-journeys/clean`);
  await box.getByRole('button', { name: 'Review this journey' }).click();
  await expect(box.getByTestId('qa-journey-review')).toContainText('The project has no test role "Test Manager"');
});
