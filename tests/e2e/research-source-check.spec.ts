import { expect, FIXTURE, test } from './fixtures';

/*
 * Issue #7 (owner decision 2026-12-19): "Verify sources" fetches cited pages
 * only after the user approves the listed sites. The cited pages are fixture
 * pages on the local test server, which only the e2e build accepts as sources;
 * production builds keep refusing private-network addresses. Synthetic text only.
 */
test.describe('Research source check (real extension, fixture pages)', () => {
  test('rejecting opens nothing; approving reads the pages, records automatic verdicts and keeps the user verdict', async ({ panel, send, context }) => {
    const call = async <T,>(msg: Record<string, unknown>) => {
      const r = await send<T>(msg);
      if (!r.ok) throw new Error(r.error.message);
      return r.data;
    };
    const res = await call<{ id: string }>({ type: 'researchSessionCreate', input: { name: 'Check researcher', platform: 'gemini', role: 'researcher', transport: 'manual', conversationUrl: 'https://gemini.google.com/app/1' } });
    const coord = await call<{ id: string }>({ type: 'researchSessionCreate', input: { name: 'Check coordinator', platform: 'custom', role: 'coordinator', transport: 'api', api: { baseUrl: `${FIXTURE}/v1`, model: 'mock' }, consent: true } });
    const p = await call<{ id: string }>({ type: 'researchProjectCreate', input: { title: 'Source check example', question: 'What is MOCKTOPIC?', coordinatorId: coord.id, researcherIds: [res.id], maxRounds: 1, autoDispatch: true } });
    type Detail = { project: { status: string }; assignments: { id: string; kind: string; state: string }[] };
    const detail = () => call<Detail>({ type: 'researchProjectGet', id: p.id });
    await call({ type: 'researchProjectStart', id: p.id });
    await expect.poll(async () => (await detail()).assignments.find((a) => a.kind === 'research')?.state, { timeout: 15_000 }).toBe('needs_user');
    const research = (await detail()).assignments.find((a) => a.kind === 'research')!;
    await call({
      type: 'researchAssignmentSubmit',
      id: research.id,
      text: [
        `Found: "the Synthetic Widget Index rose by three points" ${FIXTURE}/source-synthetic.html`,
        '',
        `Wrong: "the synthetic index fell sharply in every example year" ${FIXTURE}/source-synthetic.html?v=2`,
        '',
        `Missing: "a synthetic page that does not exist on the server" ${FIXTURE}/source-missing-0000.html`,
        '',
        `Judged by the user: "a synthetic quote the user already disputed" ${FIXTURE}/source-manual-0000.html`,
        '',
        'Still refused: http://127.0.0.1:9/private-synthetic',
      ].join('\n'),
    });
    await expect.poll(async () => (await detail()).project.status, { timeout: 15_000 }).toBe('completed');

    await panel.getByRole('tab', { name: 'Research' }).click();
    await panel.locator('.card', { hasText: 'Research projects' }).getByRole('button', { name: /Source check example/ }).click();
    const sources = panel.getByTestId('research-sources');
    const row = (path: string) => sources.getByTestId('research-source').filter({ has: panel.getByRole('link', { name: `${FIXTURE}/${path}`, exact: true }) });
    await expect(sources.getByTestId('research-source')).toHaveCount(4);
    await expect(sources).toContainText('Links left out: 1 pointed to a private or local network.');

    // The user's own verdict is never replaced, and that page is not opened.
    await row('source-manual-0000.html').getByRole('button', { name: 'Dispute' }).click();
    await expect(row('source-manual-0000.html').locator('.badge')).toHaveText('Disputed');

    const pagesBefore = context.pages().length;
    const status = sources.getByTestId('source-check-status');
    const bar = panel.getByTestId('approval-bar');

    // 1. Reject: nothing is opened, nothing recorded.
    await sources.getByRole('button', { name: 'Verify sources' }).click();
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('Check 3 cited source(s) by opening them in background tabs on 1 site(s)');
    await expect(bar).toContainText('Site: 127.0.0.1');
    await expect(status).toContainText('Waiting for your approval');
    await bar.getByRole('button', { name: 'Reject' }).click();
    await expect(status).toHaveText('Check not approved: nothing was opened');
    expect(context.pages().length).toBe(pagesBefore);
    await expect(row('source-synthetic.html').locator('.badge')).toHaveText('Not checked');

    // 2. Approve: each page is read in a background tab, then closed.
    await sources.getByRole('button', { name: 'Verify sources' }).click();
    await bar.getByRole('button', { name: 'Approve' }).click();
    await expect(status).toHaveText('Check finished (3/3)', { timeout: 30_000 });
    await expect.poll(() => context.pages().length).toBe(pagesBefore);

    await expect(row('source-synthetic.html').locator('.badge')).toHaveText('Checked (auto)');
    await expect(row('source-synthetic.html').getByTestId('source-auto-check')).toContainText('The page contains the quoted text.');
    await expect(row('source-synthetic.html').getByTestId('source-auto-check')).toContainText('synthetic widget index rose by three points');
    await expect(row('source-synthetic.html?v=2').locator('.badge')).toHaveText('Disputed (auto)');
    await expect(row('source-synthetic.html?v=2').getByTestId('source-auto-check')).toContainText('Quoted text not found on the page');
    await expect(row('source-missing-0000.html').locator('.badge')).toHaveText('Disputed (auto)');
    await expect(row('source-missing-0000.html').getByTestId('source-auto-check')).toContainText('The page answered HTTP 404.');
    await expect(row('source-manual-0000.html').locator('.badge')).toHaveText('Disputed');
    await expect(row('source-manual-0000.html').getByTestId('source-auto-check')).toHaveCount(0);
    await expect(sources.getByTestId('source-check-results')).toContainText('your verdict kept');

    type Sources = { sources: { canonicalUrl: string; state: string; verification?: { by?: string } }[] };
    const stored = await call<Sources>({ type: 'researchSourcesList', projectId: p.id });
    expect(stored.sources.map((s) => [s.canonicalUrl.replace(FIXTURE, ''), s.state, s.verification?.by ?? 'user']).sort()).toEqual([
      ['/source-manual-0000.html', 'disputed', 'user'],
      ['/source-missing-0000.html', 'disputed', 'auto'],
      ['/source-synthetic.html', 'verified', 'auto'],
      ['/source-synthetic.html?v=2', 'disputed', 'auto'],
    ]);
  });
});
