import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/** The run of tests/fixtures/qa/reportRun.ts. */
const RUN = readFileSync(resolve(import.meta.dirname, '../fixtures/qa/mixed-run.json'), 'utf8');
const DAY = 86_400_000;

interface Observation {
  id: string;
  runId: string;
  component: string;
  build: string;
  attempts: number;
  failures: number;
  observedAt: number;
  evidence: unknown[];
}
/** The same run on a later day and another build, with evidence for every check. The import makes the findings anew. */
function later(id: string, days: number, build: string, change: (o: Observation) => Partial<Observation>): { name: string; mimeType: string; buffer: Buffer } {
  const file = JSON.parse(RUN) as { run: { facts: { id: string; startedAt: number; endedAt: number }; findings: { observations: Observation[] } } };
  const { facts, findings } = file.run;
  Object.assign(facts, { id, startedAt: facts.startedAt + days * DAY, endedAt: facts.endedAt + days * DAY });
  findings.observations = findings.observations.map((o) => {
    const moved = { ...o, runId: id, build, observedAt: o.observedAt + days * DAY, evidence: [{ kind: 'text', ref: 'log-9', text: 'Read after the reload' }] };
    return { ...moved, ...change(moved) };
  });
  return { name: `${id}.json`, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) };
}

async function conditions(panel: Page, testVersion = 't1') {
  const form = panel.getByRole('form', { name: 'Conditions of this run' });
  await expect(form).toBeVisible();
  await form.getByLabel('Environment').fill('staging');
  await form.getByLabel(/^Site address/).fill('https://staging.example.test');
  await form.getByLabel('Audience or customer profile').fill('buyers');
  await form.getByLabel('Version of the audience').fill('2');
  await form.getByLabel('Test version').fill(testVersion);
  await form.getByLabel('The build in the report was seen on the site itself').check();
  await form.getByRole('button', { name: 'Save conditions' }).click();
  await expect(panel.getByText('Conditions of this run (not recorded)')).toHaveCount(0);
}

/** Retests (#357) in the real extension with imported synthetic runs. None of the findings can be replayed, so no site is opened. */
test('compare runs, enter a result, see the projects, and the stop switch survives a reload', async ({ panel, context }) => {
  const pages = context.pages().length;
  await panel.getByRole('tab', { name: 'QA' }).click();
  const picker = panel.getByLabel('Import a report (JSON)');
  await picker.setInputFiles({ name: 'run.json', mimeType: 'application/json', buffer: Buffer.from(RUN) });
  await conditions(panel);

  // Bad, then fixed.
  await picker.setInputFiles(later('run-2', 1, 'build-42', (o) => (o.component === 'checkout-form' ? { failures: 0 } : {})));
  await expect(panel.getByTestId('qa-run')).toHaveCount(2);
  const compare = panel.getByTestId('qa-compare');
  const show = async (after: string) => {
    await compare.getByLabel('Before').selectOption('run-1');
    await compare.getByLabel('After').selectOption(after);
    await compare.getByRole('button', { name: 'Compare' }).click();
  };
  const row = (title: string) => compare.getByRole('row').filter({ hasText: title });
  await show('run-2');
  // Until the conditions of the later run are known, nothing counts as fixed.
  await expect(row('Order is lost after saving')).toContainText('Changed baseline');
  await conditions(panel);
  await compare.getByRole('button', { name: 'Compare' }).click();
  await expect(row('Order is lost after saving')).toContainText('Fixed');
  await expect(row('Menu does not always open')).toContainText('Flaky');
  await compare.getByRole('button', { name: 'Save results' }).click();
  await expect(compare.getByText('2 results saved.')).toBeVisible();
  await compare.getByRole('button', { name: 'Save results' }).click();
  await expect(compare.getByText('already saved')).toBeVisible();

  // Regressed.
  await picker.setInputFiles(later('run-3', 2, 'build-43', () => ({})));
  await expect(panel.getByTestId('qa-run')).toHaveCount(3);
  await conditions(panel);
  await show('run-3');
  await expect(row('Order is lost after saving')).toContainText('Regression');
  await compare.getByRole('button', { name: 'Save results' }).click();
  await expect(compare.getByText('2 results saved.')).toBeVisible();
  await expect(panel.getByTestId('qa-finding').filter({ hasText: 'Order is lost after saving' })).toContainText('Failed');

  const project = panel.getByTestId('qa-portfolio').getByRole('listitem');
  await expect(project).toHaveCount(1);
  await expect(project).toContainText('Tested 4 of 7 planned. Blocked 1 of 7. Not run 1 of 7. Not supported 1 of 7.');
  await expect(project).toContainText('1 of 2 on a critical path: Order is lost after saving');
  await expect(project).toContainText('with the same plan and conditions');

  // Nothing here can be replayed: the plan says why and offers no start.
  const retest = panel.getByTestId('qa-retest');
  await retest.getByText('Retest setup of this project (not set up)').click();
  const setup = panel.getByRole('form', { name: 'Retest setup' });
  await setup.getByLabel('Project name').fill('Synthetic shop');
  await setup.getByLabel('Environment').fill('staging');
  await setup.getByLabel(/^Site address/).fill('https://staging.example.test/path');
  await setup.getByLabel('Audience or customer profile').fill('buyers');
  await setup.getByLabel('Version of the audience').fill('2');
  await setup.getByLabel('Test version').fill('t1');
  await setup.getByLabel(/^Meta tag/).fill('build');
  await setup.getByRole('button', { name: 'Save setup' }).click();
  await expect(setup.getByRole('alert')).toContainText('without a path');
  await setup.getByLabel(/^Site address/).fill('https://staging.example.test');
  await setup.getByRole('button', { name: 'Save setup' }).click();
  await expect(project).toContainText('Synthetic shop');
  await retest.getByLabel('Build to retest').fill('build-44');
  await retest.getByRole('button', { name: 'Plan for this finding' }).click();
  await expect(retest.getByTestId('qa-retest-plan')).toContainText('Build build-44 on https://staging.example.test (staging).');
  await expect(retest.getByTestId('qa-retest-plan')).toContainText('This finding cannot be replayed. Only runtime checks of images, videos, fonts and page files can be replayed.');
  await expect(retest.getByRole('button', { name: 'Start retest' })).toBeDisabled();
  await expect(retest.getByRole('button', { name: 'Report this build' })).toBeDisabled();

  // The owner's own result needs every condition and enough passes.
  await retest.getByText('Enter a result yourself', { exact: true }).click();
  const result = panel.getByRole('form', { name: 'Enter a result' });
  await result.getByLabel('Tested build').fill('build-44');
  await result.getByLabel('I saw this build on the site itself').check();
  await result.getByLabel(/^Passed/).fill('2');
  await result.getByRole('button', { name: 'Save result' }).click();
  await expect(retest.getByTestId('qa-retest-history').getByRole('listitem').first()).toContainText('Not verified');
  for (const box of await result.getByRole('group', { name: 'Tested under' }).getByRole('checkbox').all()) await box.check();
  await result.getByRole('button', { name: 'Save result' }).click();
  await expect(retest.getByTestId('qa-retest-history').getByRole('listitem').first()).toContainText('Fixed Build build-44');
  await expect(retest.getByTestId('qa-retest-history').getByRole('listitem').first()).toContainText('Entered by the owner');

  // The switch.
  await panel.getByRole('button', { name: 'Stop all retests' }).click();
  await expect(panel.getByTestId('qa-retest-switch')).toContainText('Stopped');
  await panel.reload();
  await panel.getByRole('tab', { name: 'QA' }).click();
  await expect(panel.getByTestId('qa-retest-switch')).toContainText('Stopped');
  await panel.getByRole('button', { name: 'Allow retests again' }).click();
  await expect(panel.getByTestId('qa-retest-switch')).toContainText('Not running');
  expect(context.pages()).toHaveLength(pages);
});
