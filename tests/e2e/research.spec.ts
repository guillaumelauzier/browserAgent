import { expect, FIXTURE, test } from './fixtures';

test.describe('research sessions (real extension, mock model API)', () => {
  test('add, test, edit and delete sessions from Settings', async ({ panel, send }) => {
    panel.on('dialog', (d) => void d.accept());
    await panel.getByRole('tab', { name: 'Settings' }).click();
    const card = panel.locator('.card', { hasText: 'Research sessions' });

    // Manual coordinator: needs a ChatGPT conversation URL.
    await card.getByRole('button', { name: 'Add session' }).click();
    await card.getByLabel('Session name').fill('Coordinator');
    await card.getByLabel('Platform').selectOption('chatgpt');
    await card.getByLabel('Role').selectOption('coordinator');
    await card.getByText('Manual relay').click();
    await card.getByLabel('Conversation URL').fill('https://gemini.google.com/app/1');
    await card.getByRole('button', { name: 'Save session' }).click();
    await expect(card.getByRole('status')).toContainText('chatgpt.com');
    await card.getByLabel('Conversation URL').fill('https://chatgpt.com/c/e2e-coordinator');
    await card.getByRole('button', { name: 'Save session' }).click();
    await expect(card.getByTestId('research-session')).toHaveCount(1);

    // API researcher against the local mock: consent is required before saving it enabled.
    await card.getByRole('button', { name: 'Add session' }).click();
    await card.getByLabel('Session name').fill('Local researcher');
    await card.getByLabel('Platform').selectOption('custom');
    await card.getByLabel('API base URL').fill(`${FIXTURE}/v1`);
    await card.getByLabel('Model name').fill('mock-model');
    await card.getByLabel('Session API key').fill('e2e-research-key-4321');
    await card.getByRole('button', { name: 'Save session' }).click();
    await expect(card.getByRole('status')).toContainText('Confirm that research prompts');
    await card.getByText('Allow sending research prompts').click();
    await card.getByRole('button', { name: 'Save session' }).click();
    await expect(card.getByTestId('research-session')).toHaveCount(2);

    const researcher = card.getByTestId('research-session').filter({ hasText: 'Local researcher' });
    await expect(researcher).toContainText('key ••••4321');
    await researcher.getByRole('button', { name: 'Test' }).click();
    await expect(researcher.getByTestId('session-check')).toContainText(/Connected in \d+ ms/);

    // The key never reaches UI code.
    const listed = await send<unknown[]>({ type: 'researchSessionsList' });
    expect(listed.ok).toBe(true);
    expect(JSON.stringify(listed)).not.toContain('e2e-research-key');

    // A second enabled coordinator is refused.
    await researcher.getByRole('button', { name: 'Edit' }).click();
    await card.getByLabel('Role').selectOption('coordinator');
    await card.getByRole('button', { name: 'Save session' }).click();
    await expect(card.getByRole('status')).toContainText('already the coordinator');
    await card.getByRole('button', { name: 'Cancel' }).click();

    await card.getByTestId('research-session').filter({ hasText: 'Coordinator' }).getByRole('button', { name: 'Delete' }).click();
    await expect(card.getByTestId('research-session')).toHaveCount(1);
  });

  test('projects are stored in IndexedDB v3 and protect their sessions', async ({ send }) => {
    const call = async <T,>(msg: Record<string, unknown>) => {
      const r = await send<T>(msg);
      if (!r.ok) throw new Error(r.error.message);
      return r.data;
    };
    const coord = await call<{ id: string }>({ type: 'researchSessionCreate', input: { name: 'C', platform: 'chatgpt', role: 'coordinator', transport: 'manual', conversationUrl: 'https://chatgpt.com/c/1' } });
    const r1 = await call<{ id: string }>({ type: 'researchSessionCreate', input: { name: 'R', platform: 'gemini', role: 'researcher', transport: 'manual', conversationUrl: 'https://gemini.google.com/app/1' } });
    const p = await call<{ id: string; status: string }>({ type: 'researchProjectCreate', input: { title: 'E2E project', question: 'What is new?', coordinatorId: coord.id, researcherIds: [r1.id] } });
    expect(p.status).toBe('draft');
    expect(await call<{ project: { title: string }; runs: unknown[] }>({ type: 'researchProjectGet', id: p.id })).toMatchObject({ project: { title: 'E2E project' }, runs: [] });
    expect((await call<unknown[]>({ type: 'researchProjectsList' })).length).toBe(1);

    const refused = await send({ type: 'researchSessionDelete', id: r1.id });
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error.message).toContain('research project uses this session');

    await call({ type: 'researchProjectDelete', id: p.id });
    await call({ type: 'researchSessionDelete', id: r1.id });
    expect(await call<unknown[]>({ type: 'researchProjectsList' })).toEqual([]);
  });
});
