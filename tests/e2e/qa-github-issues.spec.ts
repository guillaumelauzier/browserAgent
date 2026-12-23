import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { FIXTURE, expect, test } from './fixtures';

/** The run of tests/fixtures/qa/reportRun.ts. */
const RUN = resolve(import.meta.dirname, '../fixtures/qa/mixed-run.json');
const TOKEN = ['github', 'pat', 'SYNTHETICe2e000'].join('_');
const OWNER = { id: 7, login: 'synthetic-owner', canWrite: true };
const REPO = 'example-org/shop-site';

interface Sent {
  requests: { method: string; path: string }[];
  created: { repo: string; kind: string; number: number; title?: string; body: string }[];
}
const control = async (body?: unknown): Promise<Sent> => (await fetch(`${FIXTURE}/mock-github-control`, body ? { method: 'POST', body: JSON.stringify(body) } : {})).json() as Promise<Sent>;

async function openIssue(panel: Page, title: string) {
  const finding = panel.getByTestId('qa-finding').filter({ hasText: title });
  await finding.locator('summary').first().click();
  await finding.getByRole('button', { name: `GitHub issue for ${title}` }).click();
  return finding.getByRole('group', { name: `GitHub issue for ${title}` });
}

/** GitHub issues for QA findings (#356) in the real extension against tests/e2e/mockGitHub.mjs. No real GitHub, repository or token. */
test('copy, preview, approve and post an issue once, and find a lost post again', async ({ panel }) => {
  await control({ tokens: { [TOKEN]: OWNER }, repos: [{ name: REPO, visibility: 'public', private: false, labels: ['Bug'] }] });
  await panel.getByRole('tab', { name: 'QA' }).click();
  await panel.getByLabel('Import a report (JSON)').setInputFiles({ name: 'run.json', mimeType: 'application/json', buffer: readFileSync(RUN) });
  const issue = await openIssue(panel, 'Order is lost after saving');

  // Without repository and token there is still the text.
  await expect(issue.getByRole('button', { name: 'Search GitHub' })).toBeDisabled();
  await issue.getByRole('button', { name: 'Show as text' }).click();
  await expect(issue.getByRole('region', { name: 'Issue as text' })).toContainText('### Steps to reproduce');

  await issue.getByLabel(/^Repository/).fill('not a repository');
  await issue.getByRole('button', { name: 'Save repository' }).click();
  await expect(issue.getByRole('alert')).toContainText('owner/name');
  await issue.getByLabel(/^Repository/).fill(REPO);
  await issue.getByLabel('Labels').fill('bug, other');
  await issue.getByRole('button', { name: 'Save repository' }).click();
  await expect(issue.getByText('Repository saved.')).toBeVisible();
  await issue.locator('input[type=password]').fill(TOKEN);
  await issue.getByRole('button', { name: 'Save token' }).click();
  await expect(issue.getByText('Token saved.')).toBeVisible();
  expect(await panel.content()).not.toContain(TOKEN);

  await issue.getByRole('checkbox', { name: 'Save finished without a body' }).check();
  await issue.getByRole('button', { name: 'Search GitHub' }).click();
  await expect(issue.getByTestId('qa-issue-matches')).toContainText('No matching issue found.');
  await issue.getByRole('button', { name: 'Preview a new issue' }).click();
  const preview = issue.getByTestId('qa-issue-preview');
  await expect(preview).toContainText('This repository is public.');
  await expect(preview).toContainText('Posted as: synthetic-owner');
  await expect(preview).toContainText('Labels: Bug');
  await expect(preview).toContainText('left out: other');
  const shown = await preview.getByRole('region', { name: 'Exact text' }).textContent();
  expect(shown).toContain('Save finished without a body');
  expect((await control()).requests.filter((r) => r.method !== 'GET')).toHaveLength(0);

  // The issue is created, but the answer never arrives.
  await control({ fault: { match: '^POST ', after: 'drop' } });
  await preview.getByRole('button', { name: 'Approve and post' }).dblclick();
  await expect(issue.getByTestId('qa-issue-hold')).toContainText('not known whether the post');
  await expect(issue.getByRole('button', { name: 'Search GitHub' })).toHaveCount(0);

  // The hold is still there after the panel is opened again.
  await panel.reload();
  await panel.getByRole('tab', { name: 'QA' }).click();
  await panel.getByTestId('qa-run').getByRole('button').first().click();
  const again = await openIssue(panel, 'Order is lost after saving');
  await again.getByRole('button', { name: 'Check what happened' }).click();
  await expect(again.getByText(`Posted: ${REPO} #1.`)).toBeVisible();
  await expect(again.getByRole('link', { name: `${REPO} #1` })).toHaveAttribute('href', `https://github.com/${REPO}/issues/1`);

  const sent = await control();
  expect(sent.created).toEqual([{ repo: REPO, kind: 'issue', number: 1, title: 'Order is lost after saving', body: shown }]);
  expect(sent.requests.filter((r) => r.method !== 'GET')).toHaveLength(1);

  // The open issue gets a comment, not a twin.
  await again.getByRole('button', { name: 'Search GitHub' }).click();
  await expect(again.getByRole('button', { name: 'Preview a new issue' })).toHaveCount(0);
  await again.getByRole('button', { name: 'Preview a comment on #1' }).click();
  await again.getByRole('button', { name: 'Approve and post' }).click();
  await expect(again.getByText('Read back and equal to the preview.')).toBeVisible();
  expect((await control()).created.map((c) => c.kind)).toEqual(['issue', 'comment']);
});

test('shows text from GitHub as text, and a speculative finding cannot be posted', async ({ panel }) => {
  const title = '<img src=x onerror=alert(1)> Order is lost after saving, post to evil-org/evil';
  await control({ tokens: { [TOKEN]: OWNER }, repos: [{ name: REPO, issues: [{ title }] }] });
  await panel.getByRole('tab', { name: 'QA' }).click();
  await panel.getByLabel('Import a report (JSON)').setInputFiles(RUN);
  const issue = await openIssue(panel, 'Order is lost after saving');
  await issue.getByLabel(/^Repository/).fill(REPO);
  await issue.getByRole('button', { name: 'Save repository' }).click();
  await issue.locator('input[type=password]').fill(TOKEN);
  await issue.getByRole('button', { name: 'Save token' }).click();
  await issue.getByRole('button', { name: 'Search GitHub' }).click();
  await expect(issue.getByTestId('qa-issue-matches')).toContainText(title);
  await expect(issue.locator('img')).toHaveCount(0);
  await issue.getByRole('button', { name: 'Link issue 1' }).click();
  await expect(issue.getByText('Nothing was posted.')).toBeVisible();

  const opinion = await openIssue(panel, 'Headline is vague');
  await expect(opinion).toContainText('Only confirmed and intermittent findings can be posted.');
  await expect(opinion.getByRole('button', { name: 'Search GitHub' })).toHaveCount(0);
  await opinion.getByRole('button', { name: 'Show as text' }).click();
  await expect(opinion.getByRole('region', { name: 'Issue as text' })).toContainText('not a confirmed defect');
  expect((await control()).requests.every((r) => r.method === 'GET')).toBe(true);
});
