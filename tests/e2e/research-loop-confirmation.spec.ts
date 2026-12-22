import type { Page } from '@playwright/test';
import { expect, FIXTURE, test } from './fixtures';

// Provider confirmations (#33) through the real extension: background driver,
// content script and page. The mock Perplexity asks before it creates the
// document. No real chat site or Google account is touched.

const REQUEST = 'Shall I create the Google Doc "{file}" in the folder {folder} for research ID: {id}?';
interface MockState {
  log: { platform: string }[];
  answers: { platform: string; answer: string; request: string }[];
  files: { name: string }[];
}
const mockState = async (): Promise<MockState> => (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json() as Promise<MockState>;

async function run(panel: Page, request: string, optIn: boolean) {
  await fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rounds: 1, confirm: { perplexity: request } }) });
  panel.on('dialog', (d) => void d.accept());
  await panel.getByRole('tab', { name: 'Loop' }).click();
  await panel.getByRole('button', { name: 'New loop' }).click();
  await panel.getByLabel('Project name').fill('E2E Research');
  await panel.getByLabel('Coordinator URL').fill(`${FIXTURE}/mock-chat/chatgpt/c/coord-e2e-0001`);
  await panel.getByLabel('Coordinator protocol').selectOption('structured');
  await panel.getByRole('button', { name: 'Create' }).click();
  const dash = panel.getByTestId('loop-dashboard');
  await dash.getByRole('button', { name: 'Connect Google Drive' }).click();
  await expect(panel.getByTestId('loop-drive')).toContainText('Connected');
  const toggle = panel.getByLabel(/Answer "yes" automatically to exact matches/);
  await expect(toggle).not.toBeChecked();
  if (optIn) {
    // The input is drawn as a switch; its label is what a person clicks.
    await panel.getByText(/^Answer "yes" automatically to exact matches/).click();
    await expect(toggle).toBeChecked();
  }
  await dash.getByRole('button', { name: 'Initialize project' }).click();
  await panel.getByTestId('loop-proposed').getByRole('button', { name: 'Use this configuration' }).click({ timeout: 20_000 });
  const start = dash.getByRole('button', { name: 'Start research loop' });
  if (await start.isVisible().catch(() => false)) await start.click();
}

test.describe('provider confirmations (real extension, mock chat sites and Drive)', () => {
  test.setTimeout(120_000);

  test('opted in: an exact match is answered "Yes" once and the loop finishes', async ({ panel }) => {
    await run(panel, REQUEST, true);
    await expect(panel.getByTestId('loop-completion')).toContainText('Research successfully completed', { timeout: 90_000 });
    const s = await mockState();
    expect(s.answers).toEqual([expect.objectContaining({ platform: 'perplexity', answer: 'Yes' })]);
    expect(s.answers[0]!.request).toContain('"E2E-001-Perplexity-Research"');
    expect(s.log.filter((m) => m.platform === 'perplexity')).toHaveLength(1);
    await expect(panel.getByTestId('loop-timeline')).toContainText('confirmation with "Yes" once');
  });

  for (const [name, request, optIn] of [
    ['default: an exact match waits for the owner', REQUEST, false],
    ['opted in: another file name waits for the owner', REQUEST.replace('{file}', 'Another-Report'), true],
  ] as const) {
    test(`${name}; nothing is pressed`, async ({ panel }) => {
      await run(panel, request, optIn);
      await expect(panel.getByTestId('confirmation-review')).toBeVisible({ timeout: 60_000 });
      await panel.waitForTimeout(4_000);
      const s = await mockState();
      expect(s.answers).toEqual([]);
      expect(s.files.map((f) => f.name)).not.toContain('E2E-001-Perplexity-Research');
    });
  }
});
