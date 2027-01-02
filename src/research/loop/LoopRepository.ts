import { STORES, requestToPromise, transactionDone, type StoreName } from '../../storage/indexeddb/db';
import type { ChatTurn, LoopAssignment, LoopEvent, LoopProject, LoopProjectDetail, LoopRound, TurnState } from './types';

/** Persistence for research loops: every round, assignment, chat turn and timeline event. */
export interface LoopRepository {
  getProject(id: string): Promise<LoopProject | undefined>;
  putProject(p: LoopProject): Promise<void>;
  listProjects(): Promise<LoopProject[]>;
  deleteProject(id: string): Promise<void>;
  getRound(id: string): Promise<LoopRound | undefined>;
  putRound(r: LoopRound): Promise<void>;
  getAssignment(id: string): Promise<LoopAssignment | undefined>;
  putAssignment(a: LoopAssignment): Promise<void>;
  getTurn(id: string): Promise<ChatTurn | undefined>;
  /**
   * Compare-and-set (#174 D1): stores the turn only when the stored `version`
   * equals `t.version` (absent = 0), then sets `t.version` to the stored
   * revision. Otherwise throws `TurnConflictError` and stores nothing.
   */
  putTurn(t: ChatTurn): Promise<void>;
  /** Commit a new coordinator intent and both records that make it reachable. */
  putCoordinatorCheckpoint(p: LoopProject, r: LoopRound, t: ChatTurn): Promise<void>;
  /** Turns in a state, across projects (recovery after a restart). */
  listTurnsByState(state: TurnState): Promise<ChatTurn[]>;
  addEvent(e: LoopEvent): Promise<void>;
  detail(projectId: string, eventLimit?: number): Promise<LoopProjectDetail | undefined>;
}

/** Another worker (or step) changed the turn since it was read: nothing was stored. Transient: read it again. */
export class TurnConflictError extends Error {
  constructor(readonly turnId: string) {
    super('The message record was changed elsewhere; it is read again at the next step.');
    this.name = 'TurnConflictError';
  }
}

/** The revision to store for `t` over `cur`, or a conflict. */
function nextTurnVersion(cur: ChatTurn | undefined, t: ChatTurn): number {
  if ((cur?.version ?? 0) !== (t.version ?? 0)) throw new TurnConflictError(t.id);
  return (t.version ?? 0) + 1;
}

const CHILD = [STORES.loopRounds, STORES.loopAssignments, STORES.loopTurns, STORES.loopEvents] as const;
export const MAX_EVENTS_PER_PROJECT = 2_000;
/** Events a project may hold past the cap before one pruning pass trims it back (detail() still returns at most its limit). */
export const EVENT_PRUNE_SLACK = 200;

function sortDetail(d: LoopProjectDetail, eventLimit: number): LoopProjectDetail {
  d.rounds.sort((a, b) => a.seq - b.seq);
  d.assignments.sort((a, b) => a.createdAt - b.createdAt || a.order - b.order);
  d.turns.sort((a, b) => a.createdAt - b.createdAt);
  d.events.sort((a, b) => a.at - b.at);
  const keep = Math.min(eventLimit, MAX_EVENTS_PER_PROJECT);
  if (d.events.length > keep) d.events = d.events.slice(-keep);
  return d;
}

export class IndexedDbLoopRepository implements LoopRepository {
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

  private async all<T>(store: StoreName): Promise<T[]> {
    const db = await this.getDb();
    return (await requestToPromise(db.transaction(store, 'readonly').objectStore(store).getAll())) as T[];
  }

  getProject(id: string) {
    return this.get<LoopProject>(STORES.loopProjects, id);
  }
  putProject(p: LoopProject) {
    return this.put(STORES.loopProjects, p);
  }
  async listProjects() {
    return (await this.all<LoopProject>(STORES.loopProjects)).sort((a, b) => b.createdAt - a.createdAt);
  }
  async deleteProject(id: string) {
    const db = await this.getDb();
    const tx = db.transaction([STORES.loopProjects, ...CHILD], 'readwrite');
    tx.objectStore(STORES.loopProjects).delete(id);
    for (const store of CHILD) {
      const keys = await requestToPromise(tx.objectStore(store).index('projectId').getAllKeys(id));
      for (const k of keys) tx.objectStore(store).delete(k);
    }
    await transactionDone(tx);
  }
  getRound(id: string) {
    return this.get<LoopRound>(STORES.loopRounds, id);
  }
  putRound(r: LoopRound) {
    return this.put(STORES.loopRounds, r);
  }
  getAssignment(id: string) {
    return this.get<LoopAssignment>(STORES.loopAssignments, id);
  }
  putAssignment(a: LoopAssignment) {
    return this.put(STORES.loopAssignments, a);
  }
  getTurn(id: string) {
    return this.get<ChatTurn>(STORES.loopTurns, id);
  }
  async putTurn(t: ChatTurn) {
    const db = await this.getDb();
    const tx = db.transaction(STORES.loopTurns, 'readwrite');
    const store = tx.objectStore(STORES.loopTurns);
    const cur = (await requestToPromise(store.get(t.id))) as ChatTurn | undefined;
    let version: number;
    try {
      version = nextTurnVersion(cur, t);
    } catch (e) {
      tx.abort();
      await transactionDone(tx).catch(() => undefined);
      throw e;
    }
    store.put(structuredClone({ ...t, version }));
    await transactionDone(tx);
    t.version = version;
  }
  async putCoordinatorCheckpoint(p: LoopProject, r: LoopRound, t: ChatTurn): Promise<void> {
    const checkpoint = structuredClone({ project: p, round: r, turn: { ...t, version: 1 } });
    const db = await this.getDb();
    const tx = db.transaction([STORES.loopProjects, STORES.loopRounds, STORES.loopTurns], 'readwrite');
    tx.objectStore(STORES.loopTurns).add(checkpoint.turn);
    tx.objectStore(STORES.loopRounds).put(checkpoint.round);
    tx.objectStore(STORES.loopProjects).put(checkpoint.project);
    await transactionDone(tx);
    t.version = checkpoint.turn.version;
  }
  async listTurnsByState(state: TurnState) {
    return (await this.all<ChatTurn>(STORES.loopTurns)).filter((t) => t.state === state);
  }
  async addEvent(e: LoopEvent) {
    const db = await this.getDb();
    const tx = db.transaction(STORES.loopEvents, 'readwrite');
    const store = tx.objectStore(STORES.loopEvents);
    store.put(structuredClone(e));
    // Keep the history bounded per project. Counting through the index is cheap;
    // the full read and sort happen only once a project is EVENT_PRUNE_SLACK past
    // the cap, and then trim back to the cap (amortized, append stays O(1) reads).
    const count = await requestToPromise(store.index('projectId').count(e.projectId));
    if (count > MAX_EVENTS_PER_PROJECT + EVENT_PRUNE_SLACK) {
      const events = (await requestToPromise(store.index('projectId').getAll(e.projectId))) as LoopEvent[];
      for (const old of events.sort((a, b) => a.at - b.at).slice(0, events.length - MAX_EVENTS_PER_PROJECT)) store.delete(old.id);
    }
    await transactionDone(tx);
  }
  async detail(projectId: string, eventLimit = 300) {
    const db = await this.getDb();
    const tx = db.transaction([STORES.loopProjects, ...CHILD], 'readonly');
    const project = (await requestToPromise(tx.objectStore(STORES.loopProjects).get(projectId))) as LoopProject | undefined;
    if (!project) return undefined;
    const by = <T>(s: StoreName) => requestToPromise(tx.objectStore(s).index('projectId').getAll(projectId)) as Promise<T[]>;
    const [rounds, assignments, turns, events] = await Promise.all([by<LoopRound>(STORES.loopRounds), by<LoopAssignment>(STORES.loopAssignments), by<ChatTurn>(STORES.loopTurns), by<LoopEvent>(STORES.loopEvents)]);
    return sortDetail({ project, rounds, assignments, turns, events }, eventLimit);
  }
}

/** In-memory implementation for tests. */
export class MemoryLoopRepository implements LoopRepository {
  readonly projects = new Map<string, LoopProject>();
  readonly rounds = new Map<string, LoopRound>();
  readonly assignments = new Map<string, LoopAssignment>();
  readonly turns = new Map<string, ChatTurn>();
  readonly events = new Map<string, LoopEvent>();

  private static put<T extends { id: string }>(m: Map<string, T>, v: T) {
    m.set(v.id, structuredClone(v));
    return Promise.resolve();
  }
  private static get<T>(m: Map<string, T>, id: string) {
    const v = m.get(id);
    return Promise.resolve(v ? structuredClone(v) : undefined);
  }
  private static of<T extends { projectId: string }>(m: Map<string, T>, id: string): T[] {
    return [...m.values()].filter((v) => v.projectId === id).map((v) => structuredClone(v));
  }

  getProject(id: string) {
    return MemoryLoopRepository.get(this.projects, id);
  }
  putProject(p: LoopProject) {
    return MemoryLoopRepository.put(this.projects, p);
  }
  async listProjects() {
    return [...this.projects.values()].sort((a, b) => b.createdAt - a.createdAt).map((p) => structuredClone(p));
  }
  async deleteProject(id: string) {
    this.projects.delete(id);
    for (const m of [this.rounds, this.assignments, this.turns, this.events] as Map<string, { projectId: string }>[]) {
      for (const [k, v] of m) if (v.projectId === id) m.delete(k);
    }
  }
  getRound(id: string) {
    return MemoryLoopRepository.get(this.rounds, id);
  }
  putRound(r: LoopRound) {
    return MemoryLoopRepository.put(this.rounds, r);
  }
  getAssignment(id: string) {
    return MemoryLoopRepository.get(this.assignments, id);
  }
  putAssignment(a: LoopAssignment) {
    return MemoryLoopRepository.put(this.assignments, a);
  }
  getTurn(id: string) {
    return MemoryLoopRepository.get(this.turns, id);
  }
  async putTurn(t: ChatTurn) {
    // No await between read and write: concurrent callers are serialised by the event loop.
    const version = nextTurnVersion(this.turns.get(t.id), t);
    this.turns.set(t.id, structuredClone({ ...t, version }));
    t.version = version;
  }
  async putCoordinatorCheckpoint(p: LoopProject, r: LoopRound, t: ChatTurn): Promise<void> {
    if (this.turns.has(t.id)) throw new TurnConflictError(t.id);
    const checkpoint = structuredClone({ project: p, round: r, turn: { ...t, version: 1 } });
    this.turns.set(t.id, checkpoint.turn);
    this.rounds.set(r.id, checkpoint.round);
    this.projects.set(p.id, checkpoint.project);
    t.version = checkpoint.turn.version;
  }
  async listTurnsByState(state: TurnState) {
    return [...this.turns.values()].filter((t) => t.state === state).map((t) => structuredClone(t));
  }
  addEvent(e: LoopEvent) {
    return MemoryLoopRepository.put(this.events, e);
  }
  async detail(projectId: string, eventLimit = 300) {
    const project = this.projects.get(projectId);
    if (!project) return undefined;
    const M = MemoryLoopRepository;
    return sortDetail(
      { project: structuredClone(project), rounds: M.of(this.rounds, projectId), assignments: M.of(this.assignments, projectId), turns: M.of(this.turns, projectId), events: M.of(this.events, projectId) },
      eventLimit,
    );
  }
}
