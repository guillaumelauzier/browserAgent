import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseCsv } from '../../src/integrations/table/csv';
import { expect, test } from './fixtures';

/** The run of tests/fixtures/qa/reportRun.ts; qa-report.test.ts keeps the two equal. */
const RUN = resolve(import.meta.dirname, '../fixtures/qa/mixed-run.json');

/** QA reports page (#355) in the real extension. The run is synthetic; no site was tested. */
test('import, filter, notes, preview and export of a QA report', async ({ panel }) => {
  await panel.getByRole('tab', { name: 'QA' }).click();
  await expect(panel.getByText('No runs yet')).toBeVisible();

  const picker = panel.getByLabel('Import a report (JSON)');
  await picker.setInputFiles({ name: 'other.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  await expect(panel.getByRole('alert')).toContainText('not a QA report');

  await picker.setInputFiles(RUN);
  await expect(panel.getByText('Report imported.')).toBeVisible();
  await expect(panel.getByTestId('qa-incomplete')).toContainText('Incomplete. The run stopped before its end.');
  await expect(panel.getByTestId('qa-finding')).toHaveCount(4);

  // A note, with the keyboard only.
  const finding = panel.getByTestId('qa-finding').filter({ hasText: 'Order is lost after saving' });
  await finding.locator('summary').focus();
  await panel.keyboard.press('Enter');
  await finding.getByRole('button', { name: 'Edit notes' }).press('Enter');
  await finding.getByLabel('Owner').fill('Checkout team, avery@example.com');
  await finding.getByLabel('Retest result').selectOption('failed');
  await finding.getByRole('button', { name: 'Save notes' }).press('Enter');
  await expect(finding).toContainText('Owner: Checkout team, [email]');
  await expect(finding).toContainText('Retest: Failed');

  await panel.getByLabel('Severity').selectOption('high');
  await expect(panel.getByText('1 of 4 findings shown.')).toBeVisible();

  await panel.getByLabel('Format').selectOption('html');
  await panel.getByRole('button', { name: 'Preview export' }).click();
  const page = panel.frameLocator('iframe[title="Export preview"]');
  await expect(page.locator('h1')).toHaveText('QA report');
  await expect(page.locator('body')).toContainText('Severity: high. 1 of 4 findings shown.');
  // The style's hash is accepted by the browser.
  await expect(page.locator('.warning')).toHaveCSS('background-color', 'rgb(255, 244, 236)');

  await panel.getByLabel('Format').selectOption('csv');
  await expect(panel.locator('iframe')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Preview export' }).click();
  const shown = await panel.getByRole('region', { name: 'Export preview' }).textContent();
  const [download] = await Promise.all([panel.waitForEvent('download'), panel.getByRole('button', { name: 'Download' }).click()]);
  expect(download.suggestedFilename()).toBe('qa-report-run-1-retest.csv');
  const saved = readFileSync(await download.path(), 'utf8');
  expect(saved).toBe(shown);
  const [head, ...rows] = parseCsv(saved);
  expect(rows).toHaveLength(1);
  expect(rows[0]![head!.indexOf('owner')]).toBe('Checkout team, [email]');

  // Still there after the page is opened again.
  await panel.reload();
  await panel.getByRole('tab', { name: 'QA' }).click();
  await expect(panel.getByTestId('qa-run')).toHaveCount(1);
  panel.once('dialog', (d) => void d.accept());
  await panel.getByRole('button', { name: 'Delete run run-1' }).click();
  await expect(panel.getByText('No runs yet')).toBeVisible();
});
