import { expect, FIXTURE, FIXTURE_LOCALHOST, test } from './fixtures';
import type { ProjectProfile, RunPlan } from '../../src/projects/types';

/** Project profiles (#344): two projects, a reviewed run, a stale approval, and the guard on a real tab. */
test('a changed configuration makes the approval stale; an approved run holds its tab', async ({ panel, send, openFixture }) => {
  await panel.getByRole('tab', { name: 'Settings' }).click();
  const create = async (name: string, site: string) => {
    await panel.getByRole('button', { name: 'New project' }).click();
    const editor = panel.getByTestId('project-editor');
    await editor.getByLabel('Project name').fill(name);
    await editor.getByRole('textbox', { name: 'Sites' }).fill(site);
    await editor.getByLabel('Excluded paths').fill('/admin');
    await editor.getByRole('button', { name: 'Save project' }).click();
    await expect(editor).toHaveCount(0);
  };
  await create('Synthetic one', FIXTURE);
  await create('Synthetic two', FIXTURE_LOCALHOST);
  await panel.getByLabel('Project', { exact: true }).selectOption({ label: 'Synthetic one' });

  const preview = panel.getByTestId('run-preview');
  await panel.getByRole('button', { name: 'Preview run' }).click();
  await expect(preview).toContainText('Excluded: /admin');

  const list = await send<{ projects: ProjectProfile[] }>({ type: 'projectList' });
  if (!list.ok) throw new Error(list.error.message);
  const one = list.data.projects[0]!;
  const saved = await send({ type: 'projectSave', id: one.id, revision: one.revision, active: true, config: { ...one.config, limits: { ...one.config.limits, maxPages: 5 } } });
  expect(saved.ok).toBe(true);
  await preview.getByRole('button', { name: 'Approve this run' }).click();
  await expect(panel.getByRole('alert')).toContainText('Review it again');

  await panel.getByRole('button', { name: 'Preview run' }).click();
  await expect(preview).toContainText('At most 5 pages');
  await preview.getByRole('button', { name: 'Approve this run' }).click();
  await expect(panel.getByTestId('run-plan').first()).toContainText('approved');

  const { tabId, page } = await openFixture('/index.html');
  const plans = await send<RunPlan[]>({ type: 'projectPlanList', projectId: one.id });
  if (!plans.ok) throw new Error(plans.error.message);
  const plan = plans.data.find((p) => p.status === 'approved')!;
  expect((await send({ type: 'projectRunStart', planId: plan.id, digest: plan.digest, tabId })).ok).toBe(true);
  const go = async (url: string) => {
    const r = await send<{ success: boolean }>({ type: 'executeAction', action: { type: 'navigate', tabId, url }, initiator: 'user' });
    return r.ok && r.data.success;
  };
  expect(await go(`${FIXTURE_LOCALHOST}/index.html`)).toBe(false);
  expect(await go(`${FIXTURE}/admin/index.html`)).toBe(false);
  expect(page.url()).toBe(`${FIXTURE}/index.html`);
  expect(await go(`${FIXTURE}/index.html?page=2`)).toBe(true);
});
