/**
 * Project admission (audit item 62; owner decision 2026-12-19).
 *
 * At most `maxActiveProjects` running research loops (default 3, editable in
 * Settings → Research scheduling) take research steps at once. Every other
 * running loop waits in an admission queue and shows "Queued — waiting for a
 * free project slot". Starting a project is never refused.
 *
 * Fairness: first in, first out by the time a loop started waiting; loops that
 * start waiting together are ordered least recently served first (as the
 * researcher scheduler's planDispatch does), then by creation time. A loop
 * keeps its slot for the whole wave; when it reaches a wave boundary (its
 * current round changes) while others wait, it yields its slot and joins the
 * back of the queue, so slots rotate round-robin between waves and no running
 * wave is interrupted.
 *
 * A running loop that can only wait for the owner (every unfinished assignment
 * needs them, e.g. a misplaced document) does not keep a slot from a loop that
 * can work: it yields and queues behind those. It still steps whenever a slot
 * is free, and queues normally once the owner has acted.
 *
 * A loop that is no longer running (paused, held for the owner, stopped,
 * completed, failed or deleted) releases its slot at the next engine tick and
 * leaves the queue; when it resumes it queues again. Emergency stop clears the
 * whole state.
 *
 * The state is persisted (chrome.storage.local key {@link PROJECT_ADMISSION_KEY},
 * project IDs and times only) so a worker restart keeps the active set and the
 * queue order. A storage failure never stops admission: the state is kept in
 * memory and saved again on the next change.
 *
 * Deterministic: no timers, no model calls. The engine calls {@link ProjectAdmission.sync}
 * once per tick and {@link ProjectAdmission.mayStep} before each research step.
 */
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import { createLogger } from '../../shared/logging/logger';
import type { LoopStatus } from './types';

const log = createLogger('project-admission');

export const PROJECT_ADMISSION_KEY = 'research.projectAdmission';
export const DEFAULT_MAX_ACTIVE_PROJECTS = 3;
export const QUEUED_TEXT = 'Queued — waiting for a free project slot';

interface Entry {
  projectId: string;
  /** Active: admitted at. Queued: started waiting at. */
  since: number;
  /** The loop's current round when admitted (or last seen while nobody waited). Absent: not yet seen. */
  round?: string | null;
}

export interface AdmissionState {
  version: 1;
  active: Entry[];
  queue: Entry[];
  serveSeq: number;
  /** Project → serve sequence number of its last admission (fair tie-break). */
  lastServed: Record<string, number>;
}

/** What admission reads of a loop (a LoopProject satisfies it). */
export interface AdmissionCandidate {
  id: string;
  status: LoopStatus;
  currentRoundId?: string;
  createdAt: number;
  /** Every unfinished assignment of the current wave waits for the owner (see ResearchLoopEngine.waitsForOwner). */
  waitsForOwner?: boolean;
}

export interface AdmissionView {
  max: number;
  active: { projectId: string; since: number }[];
  queue: { projectId: string; since: number; position: number }[];
}

export const emptyAdmission = (): AdmissionState => ({ version: 1, active: [], queue: [], serveSeq: 0, lastServed: {} });

const capOf = (n: number) => (Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_ACTIVE_PROJECTS);

/** Moves the head of the queue into free slots. Returns who was admitted and how long each waited. */
function admitFromQueue(s: AdmissionState, max: number, now: number, rounds: ReadonlyMap<string, string | null>): { projectId: string; waitedMs: number }[] {
  const out: { projectId: string; waitedMs: number }[] = [];
  while (s.active.length < max && s.queue.length > 0) {
    const e = s.queue.shift()!;
    const round = rounds.get(e.projectId);
    s.active.push({ projectId: e.projectId, since: now, ...(round !== undefined && { round }) });
    s.lastServed[e.projectId] = ++s.serveSeq;
    out.push({ projectId: e.projectId, waitedMs: Math.max(0, now - e.since) });
  }
  return out;
}

/**
 * One admission pass over every loop (pure; returns a new state). Drops loops
 * that stopped running, queues newly running ones fairly, rotates loops that
 * reached a wave boundary while others wait, moves loops that only wait for
 * the owner behind the ones that can work, then fills free slots.
 */
export function planAdmission(prev: AdmissionState, projects: readonly AdmissionCandidate[], maxActive: number, now: number): { state: AdmissionState; admitted: { projectId: string; waitedMs: number }[]; yielded: string[] } {
  const s = structuredClone(prev);
  const max = capOf(maxActive);
  const running = new Map(projects.filter((p) => p.status === 'running').map((p) => [p.id, p]));
  const rounds = new Map([...running.values()].map((p) => [p.id, p.currentRoundId ?? null]));
  const known = new Set(projects.map((p) => p.id));
  s.active = s.active.filter((e) => running.has(e.projectId));
  s.queue = s.queue.filter((e) => running.has(e.projectId));
  for (const id of Object.keys(s.lastServed)) if (!known.has(id)) delete s.lastServed[id];

  const seen = new Set([...s.active, ...s.queue].map((e) => e.projectId));
  const fresh = [...running.values()]
    .filter((p) => !seen.has(p.id))
    .sort((a, b) => (s.lastServed[a.id] ?? -1) - (s.lastServed[b.id] ?? -1) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const p of fresh) s.queue.push({ projectId: p.id, since: now });

  // Wave boundary: the loop moved to another round since it was admitted.
  const yielded: string[] = [];
  for (const e of [...s.active]) {
    const cur = rounds.get(e.projectId) ?? null;
    if (e.round === undefined) e.round = cur;
    if (e.round === cur) continue;
    if (s.queue.length > 0 || s.active.length > max) {
      s.active = s.active.filter((x) => x !== e);
      s.queue.push({ projectId: e.projectId, since: now, round: cur });
      yielded.push(e.projectId);
    } else e.round = cur;
  }

  const idle = (e: Entry) => running.get(e.projectId)?.waitsForOwner === true;
  if ([...s.active, ...s.queue].some(idle)) {
    // Only as many yield as there are loops able to work that would otherwise not get a slot.
    let need = s.queue.filter((e) => !idle(e)).length - Math.max(0, max - s.active.length);
    for (const e of s.active.filter(idle)) {
      if (need-- <= 0) break;
      s.active = s.active.filter((x) => x !== e);
      s.queue.push({ ...e, since: now });
      yielded.push(e.projectId);
    }
    s.queue = [...s.queue.filter((e) => !idle(e)), ...s.queue.filter(idle)];
  }
  const admitted = admitFromQueue(s, max, now, rounds);
  return { state: s, admitted, yielded };
}

function parse(raw: unknown): AdmissionState | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<AdmissionState>;
  const entries = (v: unknown): Entry[] | undefined =>
    Array.isArray(v) && v.every((e) => e && typeof e === 'object' && typeof (e as Entry).projectId === 'string' && typeof (e as Entry).since === 'number')
      ? (v as Entry[]).map((e) => ({ projectId: e.projectId, since: e.since, ...((typeof e.round === 'string' || e.round === null) && { round: e.round }) }))
      : undefined;
  const active = entries(r.active);
  const queue = entries(r.queue);
  if (r.version !== 1 || !active || !queue || typeof r.serveSeq !== 'number' || !r.lastServed || typeof r.lastServed !== 'object') return undefined;
  const lastServed: Record<string, number> = {};
  for (const [k, v] of Object.entries(r.lastServed)) if (typeof v === 'number') lastServed[k] = v;
  return { version: 1, active, queue, serveSeq: r.serveSeq, lastServed };
}

export interface ProjectAdmissionDeps {
  /** chrome.storage.local (tests: memory). Absent: memory only. */
  area?: KeyValueArea;
  /** Read on every pass, so a settings change applies without a restart. */
  maxActive: () => number;
  /** A queued loop was admitted after waiting `waitedMs` (queue-latency metric). */
  onAdmit?: (projectId: string, waitedMs: number) => void;
}

export class ProjectAdmission {
  private state: AdmissionState | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: ProjectAdmissionDeps) {}

  /** Serialises every read-modify-write (ticks and steps overlap). */
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.chain.then(f, f);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<AdmissionState> {
    if (this.state) return this.state;
    let stored: AdmissionState | undefined;
    try {
      stored = parse((await this.d.area?.get(PROJECT_ADMISSION_KEY))?.[PROJECT_ADMISSION_KEY]);
    } catch (e) {
      log.warn('admission state not read; starting empty', { error: String(e) });
    }
    this.state = stored ?? emptyAdmission();
    return this.state;
  }

  private async commit(next: AdmissionState, admitted: { projectId: string; waitedMs: number }[]): Promise<void> {
    const changed = JSON.stringify(next) !== JSON.stringify(this.state);
    this.state = next;
    if (changed && this.d.area) {
      try {
        await this.d.area.set({ [PROJECT_ADMISSION_KEY]: next });
      } catch (e) {
        log.warn('admission state not saved; kept in memory', { error: String(e) });
      }
    }
    for (const a of admitted) this.d.onAdmit?.(a.projectId, a.waitedMs);
  }

  /**
   * Once per engine tick, with every loop. `waitsForOwner` is asked only when
   * more loops run than there are slots (it reads the loop's assignments).
   */
  sync<P extends AdmissionCandidate>(projects: readonly P[], now: number, waitsForOwner?: (p: P) => Promise<boolean>): Promise<void> {
    return this.serial(async () => {
      const max = this.d.maxActive();
      const running = projects.filter((p) => p.status === 'running');
      const waiting = new Set<string>();
      if (waitsForOwner && running.length > capOf(max)) {
        await Promise.all(running.map(async (p) => (await waitsForOwner(p).catch(() => false)) && waiting.add(p.id)));
      }
      const r = planAdmission(await this.load(), waiting.size ? projects.map((p) => ({ ...p, waitsForOwner: waiting.has(p.id) })) : projects, max, now);
      await this.commit(r.state, r.admitted);
    });
  }

  /**
   * Before a research step of a running loop: true when it holds a slot. A
   * loop not seen yet (started since the last tick) joins the back of the
   * queue and is admitted at once if a slot is free and nobody waits before it.
   */
  mayStep(p: AdmissionCandidate, now: number): Promise<boolean> {
    return this.serial(async () => {
      const cur = await this.load();
      if (cur.active.some((e) => e.projectId === p.id)) return true;
      if (p.status !== 'running') return false;
      const s = structuredClone(cur);
      if (!s.queue.some((e) => e.projectId === p.id)) s.queue.push({ projectId: p.id, since: now });
      const admitted = admitFromQueue(s, capOf(this.d.maxActive()), now, new Map([[p.id, p.currentRoundId ?? null]]));
      await this.commit(s, admitted);
      return s.active.some((e) => e.projectId === p.id);
    });
  }

  /** Emergency stop: every slot and the queue are cleared. */
  clear(): Promise<void> {
    return this.serial(async () => {
      await this.load();
      await this.commit(emptyAdmission(), []);
    });
  }

  view(): Promise<AdmissionView> {
    return this.serial(async () => {
      const s = await this.load();
      return {
        max: capOf(this.d.maxActive()),
        active: s.active.map((e) => ({ projectId: e.projectId, since: e.since })),
        queue: s.queue.map((e, i) => ({ projectId: e.projectId, since: e.since, position: i + 1 })),
      };
    });
  }
}
