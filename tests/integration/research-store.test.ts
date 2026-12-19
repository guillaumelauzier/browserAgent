import { describe, expect, it } from 'vitest';
import { openDatabase, requestToPromise, STORES } from '../../src/storage/indexeddb/db';
import { IndexedDbResearchRepository, MemoryResearchRepository, type ResearchRepository } from '../../src/research/ResearchRepository';
import { ResearchProjects } from '../../src/research/ResearchProjects';
import { SessionRegistry } from '../../src/research/SessionRegistry';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import type { ResearchAssignment, ResearchProject, ResearchResponse, ResearchRun } from '../../src/research/types';

class MemoryArea implements KeyValueArea {
  readonly data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
}

const project = (id: string, over: Partial<ResearchProject> = {}): ResearchProject => ({
  id,
  title: `Project ${id}`,
  question: 'Q?',
  coordinatorId: 'c',
  researcherIds: ['r1', 'r2'],
  sessionNames: { c: 'Coord', r1: 'R1', r2: 'R2' },
  maxRounds: 3,
  autoDispatch: false,
  budget: {},
  status: 'draft',
  createdAt: 1,
  updatedAt: 1,
  ...over,
});
const run = (id: string, projectId: string, round: number): ResearchRun => ({ id, projectId, round, status: 'completed', corrections: 0, final: false, startedAt: round });
const assignment = (id: string, projectId: string, runId: string, t: number): ResearchAssignment => ({
  id,
  projectId,
  runId,
  sessionId: 'r1',
  prompt: 'p',
  idempotencyKey: `k-${id}`,
  state: 'completed',
  attempts: 1,
  updatedAt: t,
});
const response = (id: string, projectId: string, assignmentId: string, text: string): ResearchResponse => ({ id, projectId, assignmentId, sessionId: 'r1', text, finishReason: 'stop', receivedAt: 1 });

async function seed(repo: ResearchRepository) {
  await repo.putProject(project('p1', { createdAt: 1 }));
  await repo.putProject(project('p2', { createdAt: 2, status: 'completed' }));
  await repo.putRun(run('run2', 'p1', 2));
  await repo.putRun(run('run1', 'p1', 1));
  await repo.putRun(run('other', 'p2', 1));
  await repo.putAssignment(assignment('a1', 'p1', 'run1', 5));
  await repo.putAssignment(assignment('a2', 'p2', 'other', 5));
  // Long responses are stored whole.
  await repo.putResponse(response('res1', 'p1', 'a1', 'x'.repeat(3_000_000)));
  await repo.putArtifact({ id: 'art1', projectId: 'p1', kind: 'report', title: 'Report', markdown: '# R', createdAt: 9 });
}

const repos: [string, () => Promise<ResearchRepository>][] = [
  ['memory', async () => new MemoryResearchRepository()],
  ['indexeddb', async () => {
    const db = openDatabase(`research-${Math.random()}`);
    return new IndexedDbResearchRepository(() => db);
  }],
];

describe.each(repos)('ResearchRepository (%s)', (_name, make) => {
  it('stores and reads back a project with its records, in order', async () => {
    const repo = await make();
    await seed(repo);
    expect((await repo.listProjects()).map((p) => p.id)).toEqual(['p2', 'p1']);
    const d = (await repo.detail('p1'))!;
    expect(d.project.id).toBe('p1');
    expect(d.runs.map((r) => r.id)).toEqual(['run1', 'run2']);
    expect(d.assignments.map((a) => a.id)).toEqual(['a1']);
    expect(d.responses[0]!.text).toHaveLength(3_000_000);
    expect(d.artifacts.map((a) => a.id)).toEqual(['art1']);
    expect(await repo.detail('missing')).toBeUndefined();
  });

  it('deletes a project with everything under it, leaving other projects', async () => {
    const repo = await make();
    await seed(repo);
    await repo.deleteProject('p1');
    expect(await repo.getProject('p1')).toBeUndefined();
    expect(await repo.getRun('run1')).toBeUndefined();
    expect(await repo.getAssignment('a1')).toBeUndefined();
    expect(await repo.getResponse('res1')).toBeUndefined();
    expect(await repo.getRun('other')).toBeDefined();
    expect((await repo.detail('p2'))!.assignments).toHaveLength(1);
  });

  it('reports sessions used by active projects only', async () => {
    const repo = await make();
    await repo.putProject(project('active', { status: 'paused', researcherIds: ['r1'] }));
    await repo.putProject(project('done', { status: 'completed', coordinatorId: 'c2', researcherIds: ['r9'] }));
    expect(await repo.sessionInUse('r1')).toBe(true);
    expect(await repo.sessionInUse('c')).toBe(true);
    expect(await repo.sessionInUse('r9')).toBe(false);
    expect(await repo.sessionInUse('c2')).toBe(false);
  });
});

describe('IndexedDB schema upgrade from v2', () => {
  it('adds the research stores and keeps v2 data', async () => {
    const name = `upgrade-${Math.random()}`;
    // Build a version-2 database by hand, as Milestone 3 left it.
    const v2 = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const s of ['audit', 'tasks', 'checkpoints', 'workflows', 'jobs', 'tables']) db.createObjectStore(s, { keyPath: 'id', autoIncrement: s === 'audit' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = v2.transaction('jobs', 'readwrite');
    tx.objectStore('jobs').put({ id: 'job-1', status: 'completed' });
    await new Promise((r) => (tx.oncomplete = r));
    v2.close();

    const db = await openDatabase(name);
    expect(db.version).toBe(5);
    for (const s of [STORES.orchestrationRegistry, STORES.orchestrationPrompts, STORES.orchestrationState, STORES.researchProjects, STORES.researchRuns, STORES.researchAssignments, STORES.researchResponses, STORES.researchArtifacts]) {
      expect(db.objectStoreNames.contains(s)).toBe(true);
    }
    expect(await requestToPromise(db.transaction('jobs', 'readonly').objectStore('jobs').get('job-1'))).toEqual({ id: 'job-1', status: 'completed' });
    db.close();
  });
});

describe('ResearchProjects', () => {
  async function setup() {
    const repo = new MemoryResearchRepository();
    let n = 0;
    const sessions = new SessionRegistry(new MemoryArea(), { newId: () => `s${++n}`, inUse: (id) => repo.sessionInUse(id) });
    const coord = await sessions.create({ name: 'Coord', platform: 'chatgpt', role: 'coordinator', transport: 'manual', conversationUrl: 'https://chatgpt.com/c/1' });
    const r1 = await sessions.create({ name: 'Gem', platform: 'gemini', role: 'researcher', transport: 'manual', conversationUrl: 'https://gemini.google.com/app/1' });
    const r2 = await sessions.create({ name: 'Off', platform: 'deepseek', role: 'researcher', transport: 'manual', conversationUrl: 'https://chat.deepseek.com/a/1', enabled: false });
    const projects = new ResearchProjects(repo, sessions, { now: () => 100, newId: () => `p${++n}` });
    return { repo, sessions, projects, coord, r1, r2 };
  }

  it('creates a draft project with a snapshot of session names', async () => {
    const { projects, coord, r1 } = await setup();
    const p = await projects.create({ title: '  Battery   chemistry ', question: 'What changed in 2026?', coordinatorId: coord.id, researcherIds: [r1.id, r1.id] });
    expect(p).toMatchObject({ title: 'Battery chemistry', status: 'draft', maxRounds: 3, autoDispatch: false, researcherIds: [r1.id], sessionNames: { [coord.id]: 'Coord', [r1.id]: 'Gem' } });
    expect((await projects.detail(p.id)).runs).toEqual([]);
    expect((await projects.list()).map((x) => x.id)).toEqual([p.id]);
  });

  it('validates the input and the sessions', async () => {
    const { projects, coord, r1, r2 } = await setup();
    const base = { title: 'T', question: 'Q', coordinatorId: coord.id, researcherIds: [r1.id] };
    await expect(projects.create({ ...base, title: ' ' })).rejects.toThrow(/title/);
    await expect(projects.create({ ...base, question: '' })).rejects.toThrow(/question/);
    await expect(projects.create({ ...base, maxRounds: 0 })).rejects.toThrow(/Rounds/);
    await expect(projects.create({ ...base, maxRounds: 11 })).rejects.toThrow(/Rounds/);
    await expect(projects.create({ ...base, researcherIds: [] })).rejects.toThrow(/at least one/);
    await expect(projects.create({ ...base, researcherIds: [coord.id] })).rejects.toThrow(/cannot also be a researcher/);
    await expect(projects.create({ ...base, coordinatorId: r1.id, researcherIds: [coord.id] })).rejects.toThrow(/cannot also|not the enabled coordinator/);
    await expect(projects.create({ ...base, researcherIds: [r2.id] })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(projects.create({ ...base, researcherIds: ['nope'] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('blocks deleting a session used by an active project, and deleting a running project', async () => {
    const { repo, sessions, projects, coord, r1 } = await setup();
    const p = await projects.create({ title: 'T', question: 'Q', coordinatorId: coord.id, researcherIds: [r1.id] });
    await expect(sessions.remove(r1.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });

    await repo.putProject({ ...p, status: 'running' });
    await expect(projects.remove(p.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await repo.putProject({ ...p, status: 'stopped' });
    // Finished project: the session can go, and the project keeps its name snapshot.
    await sessions.remove(r1.id);
    expect((await projects.detail(p.id)).project.sessionNames[r1.id]).toBe('Gem');
    await projects.remove(p.id);
    await expect(projects.detail(p.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
