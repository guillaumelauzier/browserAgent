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

test.describe('research projects (real extension, mock model API)', () => {
  test('runs a round end to end: coordinator, approval, researcher, report', async ({ send }) => {
    const call = async <T,>(msg: Record<string, unknown>) => {
      const r = await send<T>(msg);
      if (!r.ok) throw new Error(r.error.message);
      return r.data;
    };
    const api = { baseUrl: `${FIXTURE}/v1`, model: 'mock' };
    const coord = await call<{ id: string }>({ type: 'researchSessionCreate', input: { name: 'Mock coordinator', platform: 'custom', role: 'coordinator', transport: 'api', api, apiKey: 'k1', consent: true } });
    const res = await call<{ id: string }>({ type: 'researchSessionCreate', input: { name: 'Mock researcher', platform: 'custom', role: 'researcher', transport: 'api', api, consent: true } });
    const p = await call<{ id: string }>({ type: 'researchProjectCreate', input: { title: 'E2E research', question: 'What is MOCKTOPIC?', coordinatorId: coord.id, researcherIds: [res.id], maxRounds: 1 } });

    type Detail = { project: { status: string }; runs: { id: string; status: string }[]; assignments: { kind?: string; state: string; prompt: string }[]; artifacts: { markdown: string }[] };
    const detail = () => call<Detail>({ type: 'researchProjectGet', id: p.id });

    await call({ type: 'researchProjectStart', id: p.id });
    await expect.poll(async () => (await detail()).runs[0]?.status).toBe('awaiting_approval');
    let d = await detail();
    expect(d.project.status).toBe('awaiting_user');
    expect(d.assignments.filter((a) => a.kind === 'research')).toEqual([expect.objectContaining({ state: 'pending', prompt: 'Summarise MOCKTOPIC in one sentence.' })]);

    await call({ type: 'researchRunApprove', projectId: p.id, runId: d.runs[0]!.id });
    await expect.poll(async () => (await detail()).project.status, { timeout: 15_000 }).toBe('completed');
    d = await detail();
    expect(d.artifacts[0]!.markdown).toContain('> # Mock report\n>\n> The researcher said: Mock research answer to: Summarise MOCKTOPIC in one sentence.');
    expect(d.artifacts[0]!.markdown).toContain('## Research log');
    expect(d.assignments.every((a) => a.state === 'completed')).toBe(true);
  });

  test('stops at the request budget, continues when raised, and reports usage', async ({ send }) => {
    const call = async <T,>(msg: Record<string, unknown>) => {
      const r = await send<T>(msg);
      if (!r.ok) throw new Error(r.error.message);
      return r.data;
    };
    const api = { baseUrl: `${FIXTURE}/v1`, model: 'mock' };
    const coord = await call<{ id: string }>({ type: 'researchSessionCreate', input: { name: 'Budget coordinator', platform: 'custom', role: 'coordinator', transport: 'api', api, consent: true } });
    const res = await call<{ id: string }>({ type: 'researchSessionCreate', input: { name: 'Budget researcher', platform: 'custom', role: 'researcher', transport: 'api', api, consent: true } });
    const p = await call<{ id: string; budget: unknown }>({ type: 'researchProjectCreate', input: { title: 'Budget', question: 'What is MOCKTOPIC?', coordinatorId: coord.id, researcherIds: [res.id], maxRounds: 1, autoDispatch: true, budget: { maxRequests: 1 } } });
    expect(p.budget).toEqual({ maxRequests: 1 });
    type View = { project: { status: string; blockedReason?: string }; usage: { total: { requests: number } } };
    const view = () => call<View>({ type: 'researchProjectGet', id: p.id });

    await call({ type: 'researchProjectStart', id: p.id });
    await expect.poll(async () => (await view()).project.blockedReason ?? '').toContain('1 of 1 API requests');
    expect((await view()).usage.total.requests).toBe(1);

    await call({ type: 'researchProjectSetBudget', id: p.id, budget: { maxRequests: 5 } });
    await expect.poll(async () => (await view()).project.status, { timeout: 15_000 }).toBe('completed');
    expect((await view()).usage.total.requests).toBe(3);
    await call({ type: 'researchProjectDelete', id: p.id });
  });
});

