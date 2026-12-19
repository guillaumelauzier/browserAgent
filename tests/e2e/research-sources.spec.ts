import { expect, FIXTURE, test } from './fixtures';

/*
 * Issue #7 follow-up: the Sources card (mark checked, dispute, clear), project
 * search and archive/unarchive, in the real extension against the local mock
 * model API. Synthetic answers and example.* links only; nothing is fetched.
 */
test.describe('Research sources, search and archive (real extension, mock model API)', () => {
  test('marks sources checked, disputed and cleared; searches; archives and unarchives without losing evidence', async ({ panel, send }) => {
    const call = async <T,>(msg: Record<string, unknown>) => {
      const r = await send<T>(msg);
      if (!r.ok) throw new Error(r.error.message);
      return r.data;
    };
    // The manual researcher is listed first, so the mock coordinator assigns to it.
    const res = await call<{ id: string }>({ type: 'researchSessionCreate', input: { name: 'Sources researcher', platform: 'gemini', role: 'researcher', transport: 'manual', conversationUrl: 'https://gemini.google.com/app/1' } });
    const coord = await call<{ id: string }>({ type: 'researchSessionCreate', input: { name: 'Sources coordinator', platform: 'custom', role: 'coordinator', transport: 'api', api: { baseUrl: `${FIXTURE}/v1`, model: 'mock' }, consent: true } });
    const p = await call<{ id: string }>({
      type: 'researchProjectCreate',
      input: { title: 'Provenance example', question: 'What is MOCKTOPIC?', coordinatorId: coord.id, researcherIds: [res.id], maxRounds: 1, autoDispatch: true },
    });
    // A second project that never matches the search below.
    await call({ type: 'researchProjectCreate', input: { title: 'Unrelated draft', question: 'Something else entirely.', coordinatorId: coord.id, researcherIds: [res.id], maxRounds: 1 } });

    type Detail = { project: { status: string }; assignments: { id: string; kind: string; state: string }[] };
    const detail = () => call<Detail>({ type: 'researchProjectGet', id: p.id });
    await call({ type: 'researchProjectStart', id: p.id });
    await expect.poll(async () => (await detail()).assignments.find((a) => a.kind === 'research')?.state, { timeout: 15_000 }).toBe('needs_user');
    const research = (await detail()).assignments.find((a) => a.kind === 'research')!;
    // The pasted answer cites two public sources and two links the URL policy refuses.
    await call({
      type: 'researchAssignmentSubmit',
      id: research.id,
      text: 'MOCKTOPIC is a placeholder. See https://example.com/synthetic-source-a and https://example.org/synthetic-report-0000. Not http://127.0.0.1:9/private-synthetic nor http://192.168.0.1/synthetic-file.',
    });
    await expect.poll(async () => (await detail()).project.status, { timeout: 15_000 }).toBe('completed');

    // Open the finished project from the list (finished projects are not opened automatically).
    await panel.getByRole('tab', { name: 'Research' }).click();
    const list = panel.locator('.card', { hasText: 'Research projects' });
    await list.getByRole('button', { name: /Provenance example/ }).click();

    const sources = panel.getByTestId('research-sources');
    await expect(sources.getByTestId('research-source')).toHaveCount(2);
    await expect(sources).toContainText('Links left out: 2 pointed to a private or local network.');
    const a = sources.getByTestId('research-source').filter({ hasText: 'https://example.com/synthetic-source-a' });
    await expect(a.locator('.badge')).toHaveText('Not checked');
    await expect(a).toContainText(/src-[0-9a-f]{16} · mentioned by Sources researcher · retrieved /);
    // Nothing offers to open or fetch it except the user's own link.
    await expect(a.getByRole('link')).toHaveAttribute('rel', 'noopener noreferrer');

    await a.getByRole('button', { name: 'Mark checked' }).click();
    await expect(a.locator('.badge')).toHaveText('Checked');
    await expect(a).toContainText(' · checked ');
    await expect(a.getByRole('button', { name: 'Mark checked' })).toHaveCount(0);

    await a.getByRole('button', { name: 'Dispute' }).click();
    await expect(a.locator('.badge')).toHaveText('Disputed');

    await a.getByRole('button', { name: 'Clear' }).click();
    await expect(a.locator('.badge')).toHaveText('Not checked');
    await expect(a.getByRole('button', { name: 'Clear' })).toHaveCount(0);

    // Leave one verdict in place to prove archiving keeps it.
    const b = sources.getByTestId('research-source').filter({ hasText: 'https://example.org/synthetic-report-0000' });
    await b.getByRole('button', { name: 'Mark checked' }).click();
    await expect(b.locator('.badge')).toHaveText('Checked');

    // Search: title, question and session names; every word must match.
    const search = panel.getByLabel('Search research projects');
    const rows = list.locator('.task-row');
    await expect(rows).toHaveCount(2);
    await search.fill('provenance mocktopic');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Provenance example');
    await search.fill('sources researcher');
    await expect(rows).toHaveCount(2);
    await search.fill('no-such-synthetic-words');
    await expect(list).toContainText('No matching projects.');
    await search.fill('');
    await expect(rows).toHaveCount(2);

    // Archive: hidden from the default list, nothing deleted.
    await panel.getByRole('button', { name: 'Archive', exact: true }).click();
    await expect(panel.locator('.card').filter({ has: panel.getByTestId('research-project') })).toContainText('Archived');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Unrelated draft');
    await search.fill('provenance');
    await expect(list).toContainText('No matching projects.');
    await list.getByLabel('Show archived').check();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Provenance example');
    await expect(rows.first()).toContainText('Archived');

    type Sources = { sources: { canonicalUrl: string; state: string }[] };
    const kept = await call<Sources>({ type: 'researchSourcesList', projectId: p.id });
    expect(kept.sources.map((s) => [s.canonicalUrl, s.state]).sort()).toEqual([
      ['https://example.com/synthetic-source-a', 'unverified'],
      ['https://example.org/synthetic-report-0000', 'verified'],
    ]);
    // A project that has not finished (the draft) cannot be archived.
    const refused = await send({ type: 'researchProjectArchive', id: (await call<{ id: string; title: string }[]>({ type: 'researchProjectsSearch', query: 'unrelated' }))[0]!.id, archived: true });
    expect(refused.ok).toBe(false);

    // Unarchive: back in the default list, with its sources and verdicts.
    await rows.first().getByRole('button').click();
    await panel.getByRole('button', { name: 'Unarchive', exact: true }).click();
    await list.getByLabel('Show archived').uncheck();
    await search.fill('');
    await expect(rows).toHaveCount(2);
    await expect(list.locator('.task-row', { hasText: 'Provenance example' })).not.toContainText('Archived');
    await expect(panel.getByTestId('research-sources').getByTestId('research-source').filter({ hasText: 'synthetic-report-0000' }).locator('.badge')).toHaveText('Checked');
  });
});
