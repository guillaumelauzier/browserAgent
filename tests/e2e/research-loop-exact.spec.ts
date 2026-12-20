import { expect, FIXTURE, test } from './fixtures';

// Exact mode (P0 "Exact Continuous Research Loop") with the real extension
// against the local mock chat pages and mock Drive (tests/e2e/mockChat.mjs).
// Synthetic only; fixture-certified, live NOT executed.

const COORD = `${FIXTURE}/mock-chat/chatgpt/c/coord-e2e-0001`;
const PPLX = `${FIXTURE}/mock-chat/perplexity/c/pplx-e2e-0001`;
const GEM = `${FIXTURE}/mock-chat/gemini/c/gem-e2e-0001`;
const FOLDER = '1E2eLoopFolder0001';
const prompt = (n: number, platform: string) => `EXACT-E2E wave ${n} for ${platform}: survey the synthetic topic ${n}.\n    Keep this indented line.\n\nDeliver one document.`;
const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

interface MockState {
  log: { platform: string; id: string; text: string; at: number }[];
  files: { id: string; name: string; createdTime: string }[];
}
const reset = (scenario: Record<string, unknown>) => fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(scenario) });
const mockState = async (): Promise<MockState> => (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json() as Promise<MockState>;

test.describe('research loop, exact mode (real extension, mock chat sites and Drive)', () => {
  test.setTimeout(150_000);

  test('reads the latest reply, types each prompt exactly, holds an ambiguous document for the owner, then sends exactly "Next"', async ({ panel }) => {
    await reset({ exact: true, rounds: 1 });
    panel.on('dialog', (d) => void d.accept());
    await panel.getByRole('tab', { name: 'Loop' }).click();
    await panel.getByRole('button', { name: 'New loop' }).click();
    await panel.getByLabel('Project name').fill('E2E Exact');
    await expect(panel.getByLabel('Coordinator protocol')).toHaveValue('exact');
    await panel.getByLabel('Coordinator URL').fill(COORD);
    await panel.getByLabel('Perplexity URL').fill(PPLX);
    await panel.getByLabel('Gemini URL').fill(GEM);
    await panel.getByLabel('Drive folder').fill(FOLDER);
    await panel.getByRole('button', { name: 'Create' }).click();
    const dash = panel.getByTestId('loop-dashboard');
    await expect(panel.getByTestId('loop-protocol')).toContainText('Exact');
    await dash.getByRole('button', { name: 'Connect Google Drive' }).click();
    await expect(panel.getByTestId('loop-drive')).toContainText('Connected');
    await dash.getByRole('button', { name: 'Initialize project' }).click();

    // Both researchers publish into the same folder at overlapping times, so the first
    // document cannot be attributed by time: the owner picks it. The other one is then
    // the only unclaimed candidate and is verified without the owner.
    const exact = panel.getByTestId('loop-exact');
    const first = exact.getByTestId('loop-exact-0');
    const hold = first.getByTestId('loop-exact-hold-0');
    await expect(hold.or(panel.getByTestId('loop-blocked'))).toBeVisible({ timeout: 60_000 });
    if (await hold.isVisible()) {
      await expect(hold).toContainText('without you');
      await first.locator('.row', { hasText: 'Exact perplexity wave 1' }).getByRole('button', { name: 'This is the document' }).click();
    }

    // The coordinator gets exactly "Next"; its reply has no prompt, so the loop pauses (nothing is corrected).
    await expect(panel.getByTestId('loop-blocked')).toContainText(/no research prompt/i, { timeout: 60_000 });
    const s = await mockState();
    const coord = s.log.filter((m) => m.platform === 'chatgpt').map((m) => m.text);
    expect(coord).toEqual(['Next']);
    const pplx = s.log.filter((m) => m.platform === 'perplexity').map((m) => m.text);
    const gem = s.log.filter((m) => m.platform === 'gemini').map((m) => m.text);
    // A textarea keeps the text byte-for-byte; the rich editor re-flows line breaks (compared whitespace-collapsed).
    expect(pplx).toEqual([prompt(1, 'perplexity')]);
    expect(gem.map(collapse)).toEqual([collapse(prompt(1, 'gemini'))]);
    for (const t of [...coord, ...pplx, ...gem]) expect(t).not.toMatch(/bia-|nonce|Research task|Browser Agent/);
    // "Next" went out only after both documents existed.
    const next = s.log.find((m) => m.platform === 'chatgpt')!;
    for (const f of s.files) expect(Date.parse(f.createdTime)).toBeLessThan(next.at);
  });

  test('rolling dispatch mode with a saved master prompt: the mode is kept, prompts are typed exactly, "Next" only after both documents', async ({ panel }) => {
    await reset({ exact: true, rounds: 1 });
    panel.on('dialog', (d) => void d.accept());
    await panel.getByRole('tab', { name: 'Loop' }).click();
    await panel.getByRole('button', { name: 'New loop' }).click();
    await panel.getByLabel('Project name').fill('E2E Exact Rolling');
    await expect(panel.getByLabel('Dispatch mode')).toHaveValue('sequential');
    await panel.getByLabel('Dispatch mode').selectOption('rolling');
    await panel.getByLabel('Exact master prompt').fill('Synthetic master prompt (e2e fixture).');
    await panel.getByLabel('Coordinator URL').fill(COORD);
    await panel.getByLabel('Perplexity URL').fill(PPLX);
    await panel.getByLabel('Gemini URL').fill(GEM);
    await panel.getByLabel('Drive folder').fill(FOLDER);
    await panel.getByRole('button', { name: 'Create' }).click();
    const dash = panel.getByTestId('loop-dashboard');
    await expect(panel.getByTestId('loop-protocol')).toContainText('rolling');
    await dash.getByRole('button', { name: 'Connect Google Drive' }).click();
    await expect(panel.getByTestId('loop-drive')).toContainText('Connected');
    await dash.getByRole('button', { name: 'Initialize project' }).click();

    const exact = panel.getByTestId('loop-exact');
    await expect(exact).toContainText('dispatch: rolling', { timeout: 60_000 });
    const first = exact.getByTestId('loop-exact-0');
    const hold = first.getByTestId('loop-exact-hold-0');
    await expect(hold.or(panel.getByTestId('loop-blocked'))).toBeVisible({ timeout: 60_000 });
    if (await hold.isVisible()) await first.locator('.row', { hasText: 'Exact perplexity wave 1' }).getByRole('button', { name: 'This is the document' }).click();

    await expect(panel.getByTestId('loop-blocked')).toContainText(/no research prompt/i, { timeout: 60_000 });
    const s = await mockState();
    expect(s.log.filter((m) => m.platform === 'chatgpt').map((m) => m.text)).toEqual(['Next']);
    expect(s.log.filter((m) => m.platform === 'perplexity').map((m) => m.text)).toEqual([prompt(1, 'perplexity')]);
    expect(s.log.filter((m) => m.platform === 'gemini').map((m) => collapse(m.text))).toEqual([collapse(prompt(1, 'gemini'))]);
    // The master prompt is only for a rollover the owner approves: it was never typed here.
    for (const m of s.log) expect(m.text).not.toContain('Synthetic master prompt');
    const next = s.log.find((m) => m.platform === 'chatgpt')!;
    for (const f of s.files) expect(Date.parse(f.createdTime)).toBeLessThan(next.at);
  });
});
