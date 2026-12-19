import { describe, expect, it, vi } from 'vitest';
import { routeResearch, type ResearchDeps } from '../../src/background/researchRoutes';
import { MAX_UPLOAD_BYTES, type DriveWriteOutcome } from '../../src/integrations/google-drive/DriveClient';
import { ReportPublisher, type DriveApi } from '../../src/research/ReportPublisher';
import { ResearchProjects } from '../../src/research/ResearchProjects';
import { MemoryResearchRepository } from '../../src/research/ResearchRepository';
import type { SessionRegistry } from '../../src/research/SessionRegistry';
import type { ResearchArtifact, ResearchAssignment, ResearchProject, ResearchResponse } from '../../src/research/types';

/* Synthetic fixtures only: example.org/.test hosts, no real accounts or files. */

const DAY = 86_400_000;

const project = (id: string, over: Partial<ResearchProject> = {}): ResearchProject => ({
  id,
  title: `Project ${id}`,
  question: 'What limits grid storage?',
  coordinatorId: 'c',
  researcherIds: ['r1', 'r2'],
  sessionNames: { c: 'Coordinator', r1: 'Gemini', r2: 'Perplexity' },
  maxRounds: 2,
  autoDispatch: false,
  budget: {},
  status: 'completed',
  createdAt: 1,
  updatedAt: 1,
  ...over,
});
const assignment = (id: string, projectId: string, sessionId: string, responseId: string, over: Partial<ResearchAssignment> = {}): ResearchAssignment => ({
  id,
  projectId,
  runId: `${projectId}-run1`,
  sessionId,
  prompt: 'p',
  idempotencyKey: `k-${id}`,
  state: 'completed',
  attempts: 1,
  responseId,
  updatedAt: 1,
  ...over,
});
const response = (id: string, projectId: string, assignmentId: string, sessionId: string, text: string, receivedAt: number, citations?: string[]): ResearchResponse => ({
  id,
  projectId,
  assignmentId,
  sessionId,
  text,
  finishReason: 'stop',
  receivedAt,
  ...(citations && { citations }),
});

async function setup() {
  const repo = new MemoryResearchRepository();
  let t = 10 * DAY;
  const projects = new ResearchProjects(repo, {} as SessionRegistry, { now: () => t });
  await repo.putProject(project('p1', { title: 'Solar storage', createdAt: 3 }));
  await repo.putProject(project('p2', { title: 'Wind turbines', question: 'Blade recycling?', createdAt: 2, status: 'running' }));
  await repo.putProject(project('p3', { title: 'Solar panels recycling', createdAt: 1, status: 'failed' }));
  await repo.putRun({ id: 'p1-run1', projectId: 'p1', round: 1, status: 'completed', corrections: 0, final: false, startedAt: 1 });
  await repo.putAssignment(assignment('a1', 'p1', 'r1', 'res1'));
  await repo.putAssignment(assignment('a2', 'p1', 'r2', 'res2'));
  await repo.putAssignment(assignment('k1', 'p1', 'c', 'kres', { kind: 'coordinate' }));
  await repo.putResponse(response('res1', 'p1', 'a1', 'r1', 'Costs: https://data.example.org/costs#t1 and http://127.0.0.1:9/admin', 1 * DAY, ['https://data.example.org/costs?utm_source=chat']));
  await repo.putResponse(response('res2', 'p1', 'a2', 'r2', 'See https://data.example.org/costs and https://journal.example.org/paper', 2 * DAY));
  await repo.putResponse(response('kres', 'p1', 'k1', 'c', 'Coordinator mentions https://coordinator.example.org/x', 2 * DAY));
  await repo.putArtifact({ id: 'art1', projectId: 'p1', kind: 'report', title: 'Report', markdown: '# Report', createdAt: 9 });
  return { repo, projects, tick: (ms: number) => (t += ms) };
}

describe('research project search and archive', () => {
  it('searches title, question and session names, newest first', async () => {
    const { projects } = await setup();
    expect((await projects.search({ query: 'solar' })).map((p) => p.id)).toEqual(['p1', 'p3']);
    expect((await projects.search({ query: 'BLADE recycling' })).map((p) => p.id)).toEqual(['p2']);
    expect((await projects.search({ query: 'perplexity solar panels' })).map((p) => p.id)).toEqual(['p3']);
    expect((await projects.search({ query: 'nothing matches' })).map((p) => p.id)).toEqual([]);
    expect((await projects.search({})).map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
    await expect(projects.search({ query: 'x'.repeat(201) })).rejects.toMatchObject({ code: 'INVALID_ACTION' });
    await expect(projects.search({ limit: 0 })).rejects.toMatchObject({ code: 'INVALID_ACTION' });
  });

  it('archives finished projects without deleting any evidence, and hides them from search unless asked', async () => {
    const { repo, projects } = await setup();
    const before = await repo.detail('p1');
    const archived = await projects.archive('p1');
    expect(archived.archivedAt).toBe(10 * DAY);
    // Everything recorded for the project is still there, unchanged.
    const after = await repo.detail('p1');
    expect({ ...after, project: { ...after!.project, archivedAt: undefined, updatedAt: 1 } }).toEqual({ ...before, project: { ...before!.project, archivedAt: undefined } });
    expect(after!.responses).toHaveLength(3);
    expect(after!.artifacts).toEqual([expect.objectContaining({ id: 'art1', markdown: '# Report' })]);

    expect((await projects.search({ query: 'solar' })).map((p) => p.id)).toEqual(['p3']);
    expect((await projects.search({ query: 'solar', includeArchived: true })).map((p) => p.id)).toEqual(['p1', 'p3']);
    // Archiving twice is a no-op; unarchiving restores it to the list.
    expect((await projects.archive('p1')).archivedAt).toBe(10 * DAY);
    expect((await projects.unarchive('p1')).archivedAt).toBeUndefined();
    expect((await projects.search({ query: 'solar' })).map((p) => p.id)).toEqual(['p1', 'p3']);
    // Sources stay readable on an archived project.
    await projects.archive('p3');
    await projects.archive('p1');
    expect((await projects.sources('p1')).sources.length).toBe(2);
  });

  it('refuses to archive a project that is still running or a draft, and unknown projects', async () => {
    const { repo, projects } = await setup();
    await expect(projects.archive('p2')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await repo.putProject(project('p4', { status: 'draft' }));
    await expect(projects.archive('p4')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(projects.archive('nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await repo.getProject('p2'))!.archivedAt).toBeUndefined();
  });
});

describe('research source provenance', () => {
  it('records provenance on the answers once and groups sources by canonical URL', async () => {
    const { repo, projects } = await setup();
    const { sources, rejected } = await projects.sources('p1');
    expect(sources.map((s) => s.canonicalUrl)).toEqual(['https://data.example.org/costs', 'https://journal.example.org/paper']);
    expect(sources[0]).toMatchObject({
      evidenceId: expect.stringMatching(/^src-[0-9a-f]{16}$/),
      citedBy: ['Gemini', 'Perplexity'],
      fromPlatform: true,
      firstRetrievedAt: 1 * DAY,
      lastRetrievedAt: 2 * DAY,
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      state: 'unverified',
      occurrences: 2,
    });
    expect(rejected).toEqual({ private_host: 1 });
    // Stored on the answers; coordinator turns are not research evidence.
    const res1 = (await repo.getResponse('res1'))!;
    expect(res1.sources).toEqual([expect.objectContaining({ canonicalUrl: 'https://data.example.org/costs', retrievedAt: 1 * DAY, fromPlatform: true })]);
    expect(res1.rejectedSources).toEqual({ private_host: 1 });
    expect(res1.text).toContain('127.0.0.1'); // the answer text itself is never altered
    expect((await repo.getResponse('kres'))!.sources).toBeUndefined();
    // A second read does not re-derive (stable IDs and fingerprints).
    const again = await projects.sources('p1');
    expect(again.sources).toEqual(sources);
  });

  it('records verdicts against the current evidence and marks them stale when a new answer cites the source', async () => {
    const { repo, projects, tick } = await setup();
    const { sources } = await projects.sources('p1');
    const costs = sources[0]!;
    const checked = await projects.verifySource('p1', costs.evidenceId, { state: 'verified', note: ' matches the table ' });
    expect(checked.sources[0]).toMatchObject({ state: 'verified', verification: { state: 'verified', at: 10 * DAY, fingerprint: costs.fingerprint, note: 'matches the table' } });
    expect(checked.sources[1]!.state).toBe('unverified');

    // A later round cites the same source again: the earlier check no longer covers all evidence.
    tick(DAY);
    await repo.putAssignment(assignment('a3', 'p1', 'r1', 'res3'));
    await repo.putResponse(response('res3', 'p1', 'a3', 'r1', 'Updated figures: https://data.example.org/costs', 11 * DAY));
    const stale = (await projects.sources('p1')).sources[0]!;
    expect(stale).toMatchObject({ evidenceId: costs.evidenceId, state: 'stale', staleReason: 'Cited again after it was checked.', occurrences: 3 });
    expect(stale.fingerprint).not.toBe(costs.fingerprint);

    // Checking again clears it; then it ages out.
    tick(1);
    expect((await projects.verifySource('p1', costs.evidenceId, { state: 'verified' })).sources[0]!.state).toBe('verified');
    tick(31 * DAY);
    expect((await projects.sources('p1')).sources[0]).toMatchObject({ state: 'stale', staleReason: expect.stringMatching(/more than 30 day/) });

    // A dispute and a reset are recorded too.
    expect((await projects.verifySource('p1', costs.evidenceId, { state: 'disputed' })).sources[0]!.state).toBe('disputed');
    const cleared = (await projects.verifySource('p1', costs.evidenceId, { state: 'unverified' })).sources[0]!;
    expect(cleared.state).toBe('unverified');
    expect(cleared.verification).toBeUndefined();
  });

  it('refuses unknown sources, unknown verdicts and over-long notes', async () => {
    const { projects } = await setup();
    const { sources } = await projects.sources('p1');
    await expect(projects.verifySource('p1', 'src-0000000000000000', { state: 'verified' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(projects.verifySource('p1', sources[0]!.evidenceId, { state: 'trusted' as 'verified' })).rejects.toMatchObject({ code: 'INVALID_ACTION' });
    await expect(projects.verifySource('p1', sources[0]!.evidenceId, { state: 'verified', note: 'n'.repeat(501) })).rejects.toMatchObject({ code: 'INVALID_ACTION' });
    await expect(projects.sources('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // Another project's evidence ID is not found here.
    await expect(projects.verifySource('p3', sources[0]!.evidenceId, { state: 'verified' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('accepts private hosts only when configured', async () => {
    const repo = new MemoryResearchRepository();
    const projects = new ResearchProjects(repo, {} as SessionRegistry, { now: () => 1, sourcePolicy: { allowPrivateHosts: true } });
    await repo.putProject(project('p1'));
    await repo.putAssignment(assignment('a1', 'p1', 'r1', 'res1'));
    await repo.putResponse(response('res1', 'p1', 'a1', 'r1', 'Lab wiki http://192.168.0.20/notes and http://user:pw@192.168.0.20/', 1));
    const { sources, rejected } = await projects.sources('p1');
    expect(sources.map((s) => s.canonicalUrl)).toEqual(['http://192.168.0.20/notes']);
    expect(rejected).toEqual({ credentials: 1 });
  });
});

describe('research routes for search, archive and sources', () => {
  it('routes to the project service', async () => {
    const { projects } = await setup();
    const deps = { projects } as unknown as ResearchDeps;
    expect((await routeResearch({ type: 'researchProjectsSearch', query: 'solar' }, deps)) as ResearchProject[]).toHaveLength(2);
    expect(await routeResearch({ type: 'researchProjectArchive', id: 'p1', archived: true }, deps)).toMatchObject({ id: 'p1', archivedAt: 10 * DAY });
    expect((await routeResearch({ type: 'researchProjectsSearch', query: 'solar', includeArchived: false }, deps)) as ResearchProject[]).toHaveLength(1);
    expect(await routeResearch({ type: 'researchProjectArchive', id: 'p1', archived: false }, deps)).not.toHaveProperty('archivedAt');
    const listed = (await routeResearch({ type: 'researchSourcesList', projectId: 'p1' }, deps)) as Awaited<ReturnType<ResearchProjects['sources']>>;
    const verified = (await routeResearch({ type: 'researchSourceVerify', projectId: 'p1', evidenceId: listed.sources[1]!.evidenceId, state: 'verified' }, deps)) as typeof listed;
    expect(verified.sources[1]!.state).toBe('verified');
  });
});

/* ------------------- Publication keeps the draft (Drive) ------------------- */

class FailingDrive implements DriveApi {
  uploads = 0;
  mode: 'refused' | 'throws' | 'ok' = 'refused';
  async account() {
    return { email: 'me@example.test', name: 'Me', canConvertMarkdown: true };
  }
  async findByAppProperty() {
    return [];
  }
  async getFile(id: string) {
    return { id, name: 'R.md' };
  }
  async createFolder(): Promise<DriveWriteOutcome> {
    return { status: 'failed', message: 'quota', code: 'DATA_SOURCE_ERROR' };
  }
  async uploadMarkdown(meta: { name: string }): Promise<DriveWriteOutcome> {
    this.uploads++;
    if (this.mode === 'throws') throw new Error('sign-in window closed');
    if (this.mode === 'refused') return { status: 'failed', message: 'Google Drive denied access', code: 'DATA_SOURCE_ERROR' };
    return { status: 'created', file: { id: 'file1', name: meta.name } };
  }
}

async function publisher(markdown: string) {
  const repo = new MemoryResearchRepository();
  const draft: ResearchArtifact = { id: 'a1', projectId: 'p1', kind: 'report', title: 'Report', markdown, createdAt: 1 };
  await repo.putArtifact(draft);
  const drive = new FailingDrive();
  const auth = { getToken: vi.fn(async () => 'tok') };
  let n = 0;
  const pub = new ReportPublisher({ repo, drive, auth, audit: async () => undefined, now: () => 1_000, newId: () => `id${++n}` });
  return { repo, drive, auth, pub, draft };
}

describe('failed publication retains the draft', () => {
  it('keeps the report byte-for-byte after a refused or failed upload, and allows publishing again', async () => {
    for (const mode of ['refused', 'throws'] as const) {
      const t = await publisher('# Report\n\nÉnergie — 100 %\n');
      t.drive.mode = mode;
      const p = await t.pub.prepare('a1');
      const after = await t.pub.confirm(p.prepareId, { format: 'markdown', folder: 'root' });
      expect(after.publications).toEqual([expect.objectContaining({ state: 'failed' })]);
      const stored = (await t.repo.getArtifact('a1'))!;
      expect(stored.markdown).toBe(t.draft.markdown);
      expect(stored.title).toBe(t.draft.title);
      expect(t.drive.uploads).toBe(1);
      // A failed upload does not block a new attempt.
      t.drive.mode = 'ok';
      const p2 = await t.pub.prepare('a1');
      const ok = await t.pub.confirm(p2.prepareId, { format: 'markdown', folder: 'root' });
      expect(ok.publications!.map((x) => x.state)).toEqual(['failed', 'published']);
      expect((await t.repo.getArtifact('a1'))!.markdown).toBe(t.draft.markdown);
    }
  });

  it('keeps the draft when the app folder cannot be created, uploading nothing', async () => {
    const t = await publisher('# Report');
    const p = await t.pub.prepare('a1');
    const after = await t.pub.confirm(p.prepareId, { format: 'markdown', folder: 'app' });
    expect(after.publications![0]).toMatchObject({ state: 'failed', error: expect.stringContaining('Nothing was uploaded') });
    expect(t.drive.uploads).toBe(0);
    expect((await t.repo.getArtifact('a1'))!.markdown).toBe('# Report');
  });

  it('refuses a report over the Drive limit (counted in UTF-8 bytes) before signing in, keeping the draft', async () => {
    // Under the limit in characters, over it in bytes.
    const markdown = 'é'.repeat(Math.floor(MAX_UPLOAD_BYTES / 2) + 1);
    expect(markdown.length).toBeLessThan(MAX_UPLOAD_BYTES);
    const t = await publisher(markdown);
    await expect(t.pub.prepare('a1')).rejects.toMatchObject({ code: 'INVALID_ACTION', message: expect.stringContaining('Download it as Markdown') });
    expect(t.auth.getToken).not.toHaveBeenCalled();
    expect(t.drive.uploads).toBe(0);
    const stored = (await t.repo.getArtifact('a1'))!;
    expect(stored.markdown).toBe(markdown);
    expect(stored.publications).toBeUndefined();
  });
});
