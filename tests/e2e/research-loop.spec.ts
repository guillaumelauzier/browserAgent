import type { Page } from '@playwright/test';
import { expect, FIXTURE, test } from './fixtures';

// Controlled end-to-end demonstration of the research loop (Milestone 7):
// the real extension drives three local mock chat pages and verifies the
// documents through the mock Drive API in tests/e2e/mockChat.mjs. No real
// chat site or Google account is touched.

const COORD = `${FIXTURE}/mock-chat/chatgpt/c/coord-e2e-0001`;
/** A "Next" in protocol v2 (#35): ends with the nonce line; the first one also carries the briefing. */
const isNext = (text: string) => /(^|\n)Next\n\[bia nonce n-[a-z0-9]+\]$/.test(text.trim());

interface MockState {
  log: { platform: string; id: string; text: string; at: number }[];
  files: { id: string; name: string; platform: string; researchId: string; createdTime: string }[];
  convs: string[];
}

const reset = (scenario: Record<string, unknown> = {}) => fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(scenario) });
const mockState = async (): Promise<MockState> => (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json() as Promise<MockState>;

async function createAndInitialise(panel: Page) {
  panel.on('dialog', (d) => void d.accept());
  await panel.getByRole('tab', { name: 'Loop' }).click();
  await panel.getByRole('button', { name: 'New loop' }).click();
  await panel.getByLabel('Project name').fill('E2E Research');
  await panel.getByLabel('Coordinator URL').fill(COORD);
  // This spec covers the structured protocol (exact mode is the default for new projects).
  await panel.getByLabel('Coordinator protocol').selectOption('structured');
  await panel.getByRole('button', { name: 'Create' }).click();
  const dash = panel.getByTestId('loop-dashboard');
  await expect(dash).toBeVisible();

  await dash.getByRole('button', { name: 'Connect Google Drive' }).click();
  await expect(panel.getByTestId('loop-drive')).toContainText('Connected');

  // 7.1: one setup message; the coordinator's URLs must be confirmed by the user.
  await dash.getByRole('button', { name: 'Initialize project' }).click();
  const proposed = panel.getByTestId('loop-proposed');
  await expect(proposed).toBeVisible({ timeout: 20_000 });
  await expect(proposed).toContainText('/mock-chat/perplexity/c/pplx-e2e-0001');
  await expect(proposed).toContainText('/mock-chat/gemini/c/gem-e2e-0001');
  await proposed.getByRole('button', { name: 'Use this configuration' }).click();
  return dash;
}

test.describe('research loop (real extension, mock chat sites and Drive)', () => {
  test.setTimeout(150_000);

  test('acceptance: setup → Next → both agents publish → Drive verified → Next … → complete', async ({ panel }) => {
    await reset({ rounds: 2 });
    const dash = await createAndInitialise(panel);
    const start = dash.getByRole('button', { name: 'Start research loop' });
    if (await start.isVisible().catch(() => false)) await start.click();

    await expect(panel.getByTestId('loop-completion')).toContainText('Research successfully completed', { timeout: 120_000 });
    await expect(panel.getByTestId('loop-drive-total')).toHaveText('4');
    await expect(panel.getByTestId('loop-history')).toContainText('E2E-001-Perplexity-Research');
    await expect(panel.getByTestId('loop-history')).toContainText('E2E-002-Gemini-Research');
    await expect(panel.getByTestId('loop-timeline')).toContainText('verified');

    const s = await mockState();
    // Only the three configured conversations were ever used: no new chats.
    expect(s.convs.sort()).toEqual(['chatgpt/coord-e2e-0001', 'gemini/gem-e2e-0001', 'perplexity/pplx-e2e-0001']);
    const coord = s.log.filter((m) => m.platform === 'chatgpt');
    expect(coord.map((m) => (isNext(m.text) ? 'Next' : m.text.includes('research loop setup') ? 'setup' : 'other'))).toEqual(['setup', 'Next', 'Next', 'Next']);
    for (const agent of ['perplexity', 'gemini']) {
      const prompts = s.log.filter((m) => m.platform === agent);
      expect(prompts).toHaveLength(2);
      expect(prompts[0]!.text).toMatch(new RegExp(`^\\[Research task E2E-001 · assignment E2E-001-A\\d · round 1 · ${agent === 'gemini' ? 'Gemini' : 'Perplexity'}`));
    }
    // The barrier: each "Next" after the first was sent only after both of the previous round's documents existed.
    for (const [i, next] of coord.slice(2).entries()) {
      const docs = s.files.filter((f) => f.researchId === `E2E-00${i + 1}`);
      expect(docs).toHaveLength(2);
      for (const d of docs) expect(Date.parse(d.createdTime)).toBeLessThan(next.at);
    }
  });

  test('a document the agent only claims to have published holds the loop until it is really in Drive (G)', async ({ panel }) => {
    await reset({ rounds: 1, claimOnly: { gemini: true } });
    const dash = await createAndInitialise(panel);
    const start = dash.getByRole('button', { name: 'Start research loop' });
    if (await start.isVisible().catch(() => false)) await start.click();

    const gemini = panel.getByTestId('loop-agent-gemini');
    await expect(panel.getByTestId('loop-verification-perplexity')).toContainText('Verified in Drive', { timeout: 60_000 });
    await expect(gemini.getByRole('button', { name: 'Ask Gemini to publish' })).toBeVisible({ timeout: 30_000 });
    await expect(panel.getByTestId('loop-drive-missing')).toContainText('E2E-001-Gemini-Research');

    // Several verification passes later, "Next" has still not been sent.
    await panel.waitForTimeout(5_000);
    let s = await mockState();
    expect(s.log.filter((m) => m.platform === 'chatgpt').map((m) => m.text.trim())).toHaveLength(2);
    expect(s.files.map((f) => f.name)).toEqual(['E2E-001-Perplexity-Research']);

    // The user asks Gemini to publish; once the document is verified the loop continues to completion.
    await gemini.getByRole('button', { name: 'Ask Gemini to publish' }).click();
    await expect(panel.getByTestId('loop-completion')).toContainText('Research successfully completed', { timeout: 60_000 });
    s = await mockState();
    const coord = s.log.filter((m) => m.platform === 'chatgpt');
    expect(coord.slice(1).map((m) => isNext(m.text))).toEqual([true, true]);
    const gemDoc = s.files.find((f) => f.name === 'E2E-001-Gemini-Research')!;
    expect(Date.parse(gemDoc.createdTime)).toBeLessThan(coord[2]!.at);
  });

  test('a verification check holds the loop; once the owner completes it, the loop continues by itself (#157)', async ({ panel, context }) => {
    await reset({ rounds: 1, replyMs: 4_000 });
    const dash = await createAndInitialise(panel);
    const start = dash.getByRole('button', { name: 'Start research loop' });
    if (await start.isVisible().catch(() => false)) await start.click();
    const prompts = async () => (await mockState()).log.filter((m) => m.platform === 'perplexity').length;
    await expect.poll(prompts, { timeout: 60_000 }).toBe(1);

    // An inert element with the Turnstile class name: no real challenge script. Clicks on it would be counted.
    const page = context.pages().find((x) => x.url().includes('/mock-chat/perplexity/'))!;
    await page.evaluate(() => {
      const w = document.createElement('div');
      w.className = 'cf-turnstile';
      w.style.cssText = 'width:300px;height:65px;border:1px solid #999';
      w.addEventListener('click', () => (document.body.dataset.widgetClicks = '1'));
      document.body.prepend(w);
    });
    await expect(panel.getByTestId('loop-blocked')).toContainText('needs human verification (CAPTCHA)', { timeout: 30_000 });
    // The other researcher finishes its work meanwhile; then the loop waits, and nothing touched the widget.
    await expect(panel.getByTestId('loop-verification-gemini')).toContainText('Verified in Drive', { timeout: 60_000 });
    await expect(panel.getByTestId('loop-blocked')).toContainText('the wave waits for it', { timeout: 10_000 });
    await expect(dash.getByRole('button', { name: 'Resume' })).toBeVisible();
    expect((await mockState()).log.filter((m) => m.platform === 'chatgpt' && isNext(m.text))).toHaveLength(1);
    expect(await page.locator('body').getAttribute('data-widget-clicks')).toBeNull();

    // The test plays the owner: the page reloads without the check. Resume is never pressed.
    await page.reload();
    await expect(panel.getByTestId('loop-completion')).toContainText('Research successfully completed', { timeout: 60_000 });
    await expect(panel.getByTestId('loop-timeline')).toContainText('continuing by itself');
    expect(await prompts()).toBe(1);
  });
});
