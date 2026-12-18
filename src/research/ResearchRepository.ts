import { STORES, requestToPromise, transactionDone, type StoreName } from '../storage/indexeddb/db';
import {
  ACTIVE_PROJECT_STATUSES,
  type AssignmentState,
  type ResearchArtifact,
  type ResearchAssignment,
  type ResearchProject,
  type ResearchProjectDetail,
  type ResearchResponse,
  type ResearchRun,
} from './types';

/** Persistence for research projects and everything recorded under them. */
export interface ResearchRepository {
  getProject(id: string): Promise<ResearchProject | undefined>;
  putProject(p: ResearchProject): Promise<void>;
  listProjects(limit?: number): Promise<ResearchProject[]>;
  /** Deletes the project and its runs, assignments, responses and artifacts in one transaction. */
  deleteProject(id: string): Promise<void>;
  putRun(r: ResearchRun): Promise<void>;
  getRun(id: string): Promise<ResearchRun | undefined>;
  putAssignment(a: ResearchAssignment): Promise<void>;
  getAssignment(id: string): Promise<ResearchAssignment | undefined>;
  /** Assignments in a given state, across projects (recovery after a restart). */
  listAssignmentsByState(state: AssignmentState): Promise<ResearchAssignment[]>;
  /** Saves an answer and its assignment together, so neither exists without the other. */
  putAssignmentWithResponse(a: ResearchAssignment, r: ResearchResponse): Promise<void>;
  putResponse(r: ResearchResponse): Promise<void>;
  getResponse(id: string): Promise<ResearchResponse | undefined>;
  putArtifact(a: ResearchArtifact): Promise<void>;
  getArtifact(id: string): Promise<ResearchArtifact | undefined>;
  /** Every report, across projects (recovery after a restart). */
  listArtifacts(): Promise<ResearchArtifact[]>;
  detail(projectId: string): Promise<ResearchProjectDetail | undefined>;
  /** True when an active (not finished) project uses the session. */
  sessionInUse(sessionId: string): Promise<boolean>;
}

const CHILD_STORES = [STORES.researchRuns, STORES.researchAssignments, STORES.researchResponses, STORES.researchArtifacts] as const;

const usesSession = (p: ResearchProject, sessionId: string) => p.coordinatorId === sessionId || p.researcherIds.includes(sessionId);
const isActive = (p: ResearchProject) => ACTIVE_PROJECT_STATUSES.includes(p.status);
const byCreated = (a: ResearchProject, b: ResearchProject) => b.createdAt - a.createdAt;

function sortDetail(d: ResearchProjectDetail): ResearchProjectDetail {
  d.runs.sort((a, b) => a.round - b.round);
  d.assignments.sort((a, b) => a.updatedAt - b.updatedAt);
  d.responses.sort((a, b) => a.receivedAt - b.receivedAt);
  d.artifacts.sort((a, b) => a.createdAt - b.createdAt);
  return d;
}

export class IndexedDbResearchRepository implements ResearchRepository {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}

  private async get<T>(store: StoreName, id: string): Promise<T | undefined> {
    const db = await this.getDb();
    return (await requestToPromise(db.transaction(store, 'readonly').objectStore(store).get(id))) as T | undefined;
  }

  private async put(store: StoreName, value: unknown): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(structuredClone(value));
    await transactionDone(tx);
  }

  private async byProject<T>(tx: IDBTransaction, store: StoreName, projectId: string): Promise<T[]> {
    return (await requestToPromise(tx.objectStore(store).index('projectId').getAll(projectId))) as T[];
  }

  getProject(id: string) {
    return this.get<ResearchProject>(STORES.researchProjects, id);
  }
  putProject(p: ResearchProject) {
    return this.put(STORES.researchProjects, p);
  }
  async listProjects(limit = 50) {
    const db = await this.getDb();
    const all = (await requestToPromise(db.transaction(STORES.researchProjects, 'readonly').objectStore(STORES.researchProjects).getAll())) as ResearchProject[];
    return all.sort(byCreated).slice(0, limit);
  }

  async deleteProject(id: string) {
    const db = await this.getDb();
    const tx = db.transaction([STORES.researchProjects, ...CHILD_STORES], 'readwrite');
    tx.objectStore(STORES.researchProjects).delete(id);
    for (const store of CHILD_STORES) {
      const keys = await requestToPromise(tx.objectStore(store).index('projectId').getAllKeys(id));
      for (const k of keys) tx.objectStore(store).delete(k);
    }
    await transactionDone(tx);
  }

  putRun(r: ResearchRun) {
    return this.put(STORES.researchRuns, r);
  }
  getRun(id: string) {
    return this.get<ResearchRun>(STORES.researchRuns, id);
  }
  putAssignment(a: ResearchAssignment) {
    return this.put(STORES.researchAssignments, a);
  }
  getAssignment(id: string) {
    return this.get<ResearchAssignment>(STORES.researchAssignments, id);
  }
  async listAssignmentsByState(state: AssignmentState) {
    const db = await this.getDb();
    const all = (await requestToPromise(db.transaction(STORES.researchAssignments, 'readonly').objectStore(STORES.researchAssignments).getAll())) as ResearchAssignment[];
    return all.filter((a) => a.state === state);
  }
  async putAssignmentWithResponse(a: ResearchAssignment, r: ResearchResponse) {
    const db = await this.getDb();
    const tx = db.transaction([STORES.researchAssignments, STORES.researchResponses], 'readwrite');
    tx.objectStore(STORES.researchResponses).put(structuredClone(r));
    tx.objectStore(STORES.researchAssignments).put(structuredClone(a));
    await transactionDone(tx);
  }
  putResponse(r: ResearchResponse) {
    return this.put(STORES.researchResponses, r);
  }
  getResponse(id: string) {
    return this.get<ResearchResponse>(STORES.researchResponses, id);
  }
  putArtifact(a: ResearchArtifact) {
    return this.put(STORES.researchArtifacts, a);
  }
  getArtifact(id: string) {
    return this.get<ResearchArtifact>(STORES.researchArtifacts, id);
  }
  async listArtifacts() {
    const db = await this.getDb();
    return (await requestToPromise(db.transaction(STORES.researchArtifacts, 'readonly').objectStore(STORES.researchArtifacts).getAll())) as ResearchArtifact[];
  }

  async detail(projectId: string) {
    const db = await this.getDb();
    // One read transaction: a consistent view of the project.
    const tx = db.transaction([STORES.researchProjects, ...CHILD_STORES], 'readonly');
    const project = (await requestToPromise(tx.objectStore(STORES.researchProjects).get(projectId))) as ResearchProject | undefined;
    if (!project) return undefined;
    const [runs, assignments, responses, artifacts] = await Promise.all([
      this.byProject<ResearchRun>(tx, STORES.researchRuns, projectId),
      this.byProject<ResearchAssignment>(tx, STORES.researchAssignments, projectId),
      this.byProject<ResearchResponse>(tx, STORES.researchResponses, projectId),
      this.byProject<ResearchArtifact>(tx, STORES.researchArtifacts, projectId),
    ]);
    return sortDetail({ project, runs, assignments, responses, artifacts });
  }

  async sessionInUse(sessionId: string) {
    return (await this.listProjects(Number.MAX_SAFE_INTEGER)).some((p) => isActive(p) && usesSession(p, sessionId));
  }
}

/** In-memory implementation for tests. */
export class MemoryResearchRepository implements ResearchRepository {
  readonly projects = new Map<string, ResearchProject>();
  readonly runs = new Map<string, ResearchRun>();
  readonly assignments = new Map<string, ResearchAssignment>();
  readonly responses = new Map<string, ResearchResponse>();
  readonly artifacts = new Map<string, ResearchArtifact>();

  private static put<T extends { id: string }>(m: Map<string, T>, v: T) {
    m.set(v.id, structuredClone(v));
    return Promise.resolve();
  }
  private static get<T>(m: Map<string, T>, id: string) {
    const v = m.get(id);
    return Promise.resolve(v ? structuredClone(v) : undefined);
  }
  private static of<T extends { projectId: string }>(m: Map<string, T>, projectId: string): T[] {
    return [...m.values()].filter((v) => v.projectId === projectId).map((v) => structuredClone(v));
  }

  getProject(id: string) {
    return MemoryResearchRepository.get(this.projects, id);
  }
  putProject(p: ResearchProject) {
    return MemoryResearchRepository.put(this.projects, p);
  }
  async listProjects(limit = 50) {
    return [...this.projects.values()].sort(byCreated).slice(0, limit).map((p) => structuredClone(p));
  }
  async deleteProject(id: string) {
    this.projects.delete(id);
    for (const m of [this.runs, this.assignments, this.responses, this.artifacts] as Map<string, { projectId: string }>[]) {
      for (const [k, v] of m) if (v.projectId === id) m.delete(k);
    }
  }
  putRun(r: ResearchRun) {
    return MemoryResearchRepository.put(this.runs, r);
  }
  getRun(id: string) {
    return MemoryResearchRepository.get(this.runs, id);
  }
  putAssignment(a: ResearchAssignment) {
    return MemoryResearchRepository.put(this.assignments, a);
  }
  getAssignment(id: string) {
    return MemoryResearchRepository.get(this.assignments, id);
  }
  async listAssignmentsByState(state: AssignmentState) {
    return [...this.assignments.values()].filter((a) => a.state === state).map((a) => structuredClone(a));
  }
  async putAssignmentWithResponse(a: ResearchAssignment, r: ResearchResponse) {
    this.responses.set(r.id, structuredClone(r));
    this.assignments.set(a.id, structuredClone(a));
  }
  putResponse(r: ResearchResponse) {
    return MemoryResearchRepository.put(this.responses, r);
  }
  getResponse(id: string) {
    return MemoryResearchRepository.get(this.responses, id);
  }
  putArtifact(a: ResearchArtifact) {
    return MemoryResearchRepository.put(this.artifacts, a);
  }
  getArtifact(id: string) {
    return MemoryResearchRepository.get(this.artifacts, id);
  }
  async listArtifacts() {
    return [...this.artifacts.values()].map((a) => structuredClone(a));
  }
  async detail(projectId: string) {
    const project = this.projects.get(projectId);
    if (!project) return undefined;
    const M = MemoryResearchRepository;
    return sortDetail({
      project: structuredClone(project),
      runs: M.of(this.runs, projectId),
      assignments: M.of(this.assignments, projectId),
      responses: M.of(this.responses, projectId),
      artifacts: M.of(this.artifacts, projectId),
    });
  }
  async sessionInUse(sessionId: string) {
    return [...this.projects.values()].some((p) => isActive(p) && usesSession(p, sessionId));
  }
}
