import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

/**
 * #279 Post-navigation document synchronisation. Owner live test: "Click the Contact link and report the resulting
 * webpage title" navigated to contact.html, but the result reported the Acme Corp title and index.html. Every read
 * of "the resulting page" must come from the document the click navigated to: after a delayed load, after a
 * redirect, and after an in-page (history API) change. Real extension, mock model, synthetic pages only.
 */
test.describe('Click → navigate → read the resulting page (#279)', () => {
  type Fx = Parameters<Parameters<typeof test>[2]>[0];
  async function run({ send, openFixture, panel }: Pick<Fx, 'send' | 'openFixture' | 'panel'>, start: string, instruction: string) {
    // Count only this context's traffic. A global reset can also erase another test's evidence.
    const apiKey = `test-key-navigation-${crypto.randomUUID()}`;
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey } });
    expect(p.ok).toBe(true);
    const { page, tabId } = await openFixture(start);
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true } } });
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction, tabId });
    expect(started.ok).toBe(true);
    const id = started.ok ? started.data.id : '';
    await expect(panel.getByTestId('plan-approval')).toBeVisible({ timeout: 20_000 });
    await panel.getByRole('button', { name: 'Approve plan & start' }).click();
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 30_000 });
    const got = await send<TaskRecord>({ type: 'getTask', id });
    const task = got.ok ? got.data : ({} as TaskRecord);
    const calls = ((await (await fetch(`${FIXTURE}/mock-model/requests?key=${encodeURIComponent(apiKey)}`)).json()) as { count: number }).count;
    return { page, task, calls, text: `${task.summary ?? ''}\n${task.log.map((e) => e.text).join('\n')}` };
  }

  test('owner wording: the Contact page\'s title, with no model call', async ({ send, openFixture, panel }) => {
    const { page, task, calls, text } = await run({ send, openFixture, panel }, '/index.html', 'Click the Contact link and report the resulting webpage title.');
    await expect(page).toHaveURL(`${FIXTURE}/contact.html`);
    expect(task.summary).toContain('Fixture: Contact');
    expect(text).not.toContain('Fixture: Acme Corp');
    expect(task.variables.page_title).toBe('Fixture: Contact');
    expect(task.navigation).toMatchObject({ state: 'settled', url: `${FIXTURE}/contact.html`, title: 'Fixture: Contact' });
    expect(task.fastPath?.needsModel).toBe(false);
    expect({ calls, taskCalls: task.stats.modelCalls, phases: task.metrics?.recent.map(r => r.phase) ?? [] })
      .toEqual({ calls: 0, taskCalls: 0, phases: [] });
    await expect(panel.getByTestId('task-summary')).toContainText('Fixture: Contact');
  });

  test('model-planned wording: the read still waits for the new page', async ({ send, openFixture, panel }) => {
    const { task, text, calls } = await run({ send, openFixture, panel }, '/index.html', 'Follow the Contact link, then report the resulting webpage title.');
    // Positive control: the model-planned variant must reach the same counter.
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBe(task.stats.modelCalls);
    expect(task.summary).toContain('Fixture: Contact');
    expect(text).not.toContain('Fixture: Acme Corp');
    expect(task.variables.page_title).toBe('Fixture: Contact');
  });

  test('delayed navigation: the page that loads 2 s after the click', async ({ send, openFixture, panel }) => {
    const { page, task, text } = await run({ send, openFixture, panel }, '/nav-delay.html', 'Click the Slow contact link and report the resulting page title and address.');
    await expect(page).toHaveURL(`${FIXTURE}/slow/contact.html?ms=2000`);
    expect(task.summary).toContain('Fixture: Contact');
    expect(task.summary).toContain('/slow/contact.html');
    expect(text).not.toContain('Fixture: Navigation start');
    expect(task.variables.page_url).toBe(`${FIXTURE}/slow/contact.html?ms=2000`);
  });

  test('redirect: the page the redirect ends on', async ({ send, openFixture, panel }) => {
    const { task } = await run({ send, openFixture, panel }, '/nav-delay.html', 'Click the Redirected contact link and report the resulting page address.');
    expect(task.variables.page_url).toBe(`${FIXTURE}/contact.html`);
    expect(task.summary).toContain(`${FIXTURE}/contact.html`);
  });

  test('in-page navigation (history API): the changed title and address', async ({ send, openFixture, panel }) => {
    const { task, text } = await run({ send, openFixture, panel }, '/nav-delay.html', 'Click the In-page contact link and report the resulting page title.');
    expect(task.variables.page_title).toBe('Fixture: In-page contact');
    expect(task.summary).toContain('Fixture: In-page contact');
    expect(text).not.toContain('"Fixture: Navigation start"');
  });
});
