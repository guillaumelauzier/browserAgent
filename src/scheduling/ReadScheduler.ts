/**
 * Bounded, concurrent page reads (issue #347).
 *
 * It decides when a read may start and who gets its result. It opens no
 * address, reads no page and approves nothing: `read` and `run` go through
 * BrowserController, whose policy, scope and approval checks stay as they are.
 *
 *  - Bounds: overall, per origin and per project. Projects take turns.
 *  - Identical reads of one scope that overlap share one request. Every reader
 *    keeps its own authorization, checked before the read starts and again
 *    before it gets the result.
 *  - After a rate limit nothing is sent to that origin until Retry-After is
 *    over; then it starts again with one read at a time.
 *  - Sensitive actions run one at a time.
 *
 * Not for Google APIs (googleRequestScheduler), research conversations (the
 * loop's scheduler and LimitedChatDriver, which keep the prompt order and the
 * provider limits) or manual-only sites: it refuses those addresses.
 */
import { rateLimitCooldownMs } from '../integrations/googleRequestScheduler';
import { retryAfterOf } from '../recovery/rules';
import { originKey } from '../research/adapters/SessionGate';
import { providerOfUrl } from '../research/loop/identity';
import { isManualOnlyDomain } from '../security/policy/SecurityPolicy';
import { AgentError } from '../shared/types/results';
import { hostnameOf, isRestrictedUrl } from '../shared/util/url';
import { TabPool, type TabHost, type TabLease } from './TabPool';
import {
  READ_LIMITS, scopeKey, type AccessAnswer, type AccessRequest, type ActionRequest, type Pressure, type ReadLimits, type ReadRequest, type ReadScope, type SchedulerStats,
} from './types';
import type { SessionArea } from '../browser/tabs/TabManager';

/** Reads that may wait; more fail at once (retryable). The queue length of the Google scheduler. */
export const MAX_QUEUED_READS = 1_000;

export interface ReadSchedulerDeps {
  /** Asks the project scope now, without counting an action (BrowserController counts). A failure is a refusal. */
  authorize(req: AccessRequest): Promise<AccessAnswer>;
  tabs?: TabHost;
  /** Where the ids of open tabs are kept (chrome.storage.session). */
  tabLedger?: SessionArea;
  /** Read each time. Values above `READ_LIMITS` count as `READ_LIMITS`. */
  limits?: () => Partial<ReadLimits>;
  pressure?: () => Pressure;
  /** A read that takes longer is given up. */
  timeoutMs?: number;
  /** How long a read that was given up keeps its slot when it does not stop and its tab does not close. */
  graceMs?: number;
  /** A longer Retry-After is reported to the readers instead of waited for: the browser stops an idle worker after 30 seconds. */
  maxHoldMs?: number;
  now?: () => number;
  random?: () => number;
}

interface Reader {
  req: ReadRequest<unknown>;
  resolve(v: unknown): void;
  reject(e: unknown): void;
  off(): void;
}

/** One read, with everybody who waits for it. */
interface Flight {
  key: string;
  url: string;
  origin: string;
  scope: ReadScope;
  seq: number;
  state: 'queued' | 'started';
  readers: Set<Reader>;
  ctrl: AbortController;
}

interface Action {
  req: ActionRequest<unknown>;
  start(): void;
}

interface Origin {
  running: number;
  pausedUntil: number;
  /** Rate limits in a row. */
  limited: number;
  /** Reads allowed at once after a rate limit; grows with every success. */
  allow: number;
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

const ALL = '*';
const cancelled = () => new AgentError('INVALID_STATE', 'The read was cancelled.', false, { kind: 'cancelled' });
const stopped = () => new AgentError('INVALID_STATE', 'Reading was stopped.', false, { kind: 'stopped' });
const rateLimited = (e: unknown): boolean => e instanceof AgentError && (e.details?.['status'] === 429 || e.details?.['kind'] === 'rate_limit');

/** Why this scheduler does not read an address, or undefined. */
function refusedAddress(url: string): string | undefined {
  const host = hostnameOf(url);
  if (!host || !/^https?:/i.test(url) || isRestrictedUrl(url)) return 'This address cannot be read.';
  if (isManualOnlyDomain(url)) return 'This site is handled manually.';
  if (providerOfUrl(url)) return 'Research conversations are read by the research loop only.';
  if (host.endsWith('.googleapis.com')) return 'Google APIs have their own scheduler.';
  return undefined;
}

export class ReadScheduler {
  private readonly queue: Flight[] = [];
  private readonly started = new Set<Flight>();
  /** Flights another request may still join. */
  private readonly joinable = new Map<string, Flight>();
  private readonly origins = new Map<string, Origin>();
  private readonly held = new Map<string, 'paused' | 'stopped'>();
  private readonly stopListeners = new Set<{ projectId: string; cb: () => void }>();
  private readonly actions: Action[] = [];
  private acting = false;
  /** Per scope, raised by every action: a read begun before one is not shared with a request made after it. */
  private readonly epochs = new Map<string, number>();
  private readonly served = new Map<string, number>();
  private readonly pool: TabPool | undefined;
  private wake: ReturnType<typeof setTimeout> | undefined;
  private seq = 0;
  private peakRunning = 0;
  private startedCount = 0;
  private joinedCount = 0;

  constructor(private readonly d: ReadSchedulerDeps) {
    this.pool = d.tabs && new TabPool(d.tabs, () => this.limits().global, d.tabLedger);
  }

  limits(): ReadLimits {
    const asked = this.d.limits?.() ?? {};
    const of = (k: keyof ReadLimits) => {
      const n = Math.floor(asked[k] ?? READ_LIMITS[k]);
      return n >= 1 ? Math.min(n, READ_LIMITS[k]) : n < 1 ? 1 : READ_LIMITS[k];
    };
    return { global: of('global'), perOrigin: of('perOrigin'), perProject: of('perProject') };
  }

  /* ---------------- Reads ---------------- */

  read<T>(req: ReadRequest<T>): Promise<T> {
    const no = refusedAddress(req.url);
    if (no) return Promise.reject(new AgentError('POLICY_BLOCKED', no, false));
    if (req.signal?.aborted) return Promise.reject(cancelled());
    if (this.stateOf(req.scope.projectId) === 'stopped') return Promise.reject(stopped());
    const scope = scopeKey(req.scope);
    const url = new URL(req.url).href;
    const key = JSON.stringify([scope, this.epochs.get(scope) ?? 0, url, req.what]);
    let flight = this.joinable.get(key);
    if (flight) this.joinedCount++;
    else {
      if (this.queue.length >= MAX_QUEUED_READS) return Promise.reject(new AgentError('BUDGET_EXCEEDED', 'Too many reads are waiting. Try again shortly.', true, { kind: 'queue_full' }));
      flight = { key, url, origin: originKey(req.url)!, scope: { ...req.scope }, seq: this.seq++, state: 'queued', readers: new Set(), ctrl: new AbortController() };
      this.joinable.set(key, flight);
      this.queue.push(flight);
    }
    const f = flight;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => this.leave(f, reader, cancelled());
      const reader: Reader = { req, resolve: resolve as (v: unknown) => void, reject, off: () => req.signal?.removeEventListener('abort', onAbort) };
      req.signal?.addEventListener('abort', onAbort, { once: true });
      f.readers.add(reader);
      this.pump();
    });
  }

  /* ---------------- Sensitive actions ---------------- */

  /** Runs one sensitive action at a time, in the order asked. The action keeps its own approval; this only orders. Never call it from inside an action. */
  action<T>(req: ActionRequest<T>): Promise<T> {
    const { projectId } = req.scope;
    if (req.signal?.aborted) return Promise.reject(cancelled());
    if (this.stateOf(projectId) === 'stopped') return Promise.reject(stopped());
    return new Promise<T>((resolve, reject) => {
      const drop = (e: AgentError) => {
        const i = this.actions.indexOf(entry);
        if (i < 0) return; // it has started: interrupting it would make its outcome unknown
        this.actions.splice(i, 1);
        end();
        reject(e);
      };
      const onAbort = () => drop(cancelled());
      const off = this.onStop(projectId, () => drop(stopped()));
      const end = () => {
        off();
        req.signal?.removeEventListener('abort', onAbort);
      };
      const entry: Action = {
        req,
        start: () => {
          end();
          void (async () => {
            await this.assertAllowed({ scope: req.scope, grant: req.grant, url: req.url, phase: 'action' });
            if (req.signal?.aborted) throw cancelled();
            if (this.stateOf(projectId) === 'stopped') throw stopped();
            this.newEpoch(req.scope);
            try {
              return await req.run();
            } finally {
              this.newEpoch(req.scope);
            }
          })()
            .then(resolve, reject)
            .finally(() => {
              this.acting = false;
              this.nextAction();
            });
        },
      };
      req.signal?.addEventListener('abort', onAbort, { once: true });
      this.actions.push(entry);
      this.nextAction();
    });
  }

  private nextAction(): void {
    if (this.acting) return;
    const i = this.actions.findIndex((a) => this.stateOf(a.req.scope.projectId) === 'running');
    if (i < 0) return;
    this.acting = true;
    this.actions.splice(i, 1)[0]!.start();
  }

  private newEpoch(scope: ReadScope): void {
    const k = scopeKey(scope);
    this.epochs.set(k, (this.epochs.get(k) ?? 0) + 1);
  }

  /* ---------------- Control ---------------- */

  /** Starts nothing new, for one project or for all. What runs may finish. */
  pause(projectId: string = ALL): void {
    if (this.held.get(projectId) !== 'stopped') this.held.set(projectId, 'paused');
  }

  /** Ends all reads and waiting actions, for one project or for all, and refuses new ones until `resume`. A running action finishes. */
  stop(projectId: string = ALL): void {
    this.held.set(projectId, 'stopped');
    const hit = (p: string) => projectId === ALL || p === projectId;
    // Listeners first, so that a run knows it was stopped before its reads fail.
    for (const l of [...this.stopListeners]) if (hit(l.projectId)) l.cb();
    for (const f of [...this.queue, ...this.started]) {
      if (hit(f.scope.projectId)) for (const r of [...f.readers]) this.leave(f, r, stopped());
    }
    void this.closeIdleTabs();
  }

  /** Lifts a pause or a stop of the same project (or of all). */
  resume(projectId: string = ALL): void {
    this.held.delete(projectId);
    this.pump();
    this.nextAction();
  }

  onStop(projectId: string, cb: () => void): () => void {
    const l = { projectId, cb };
    this.stopListeners.add(l);
    return () => void this.stopListeners.delete(l);
  }

  stateOf(projectId: string): 'running' | 'paused' | 'stopped' {
    const both = [this.held.get(ALL), this.held.get(projectId)];
    return both.includes('stopped') ? 'stopped' : both.includes('paused') ? 'paused' : 'running';
  }

  async closeIdleTabs(scope?: ReadScope): Promise<void> {
    await this.pool?.closeIdle(scope);
  }

  /** Closes tabs an earlier worker left open. Call it at worker start; the first read that needs a tab does it too. */
  async recoverTabs(): Promise<void> {
    await this.pool?.recover();
  }

  stats(): SchedulerStats {
    const projects: SchedulerStats['projects'] = {};
    const origins: SchedulerStats['origins'] = {};
    for (const f of [...this.queue, ...this.started]) {
      const p = (projects[f.scope.projectId] ??= { queued: 0, running: 0, state: this.stateOf(f.scope.projectId) });
      const o = (origins[f.origin] ??= { queued: 0, running: 0 });
      const k = f.state === 'queued' ? 'queued' : 'running';
      p[k]++;
      o[k]++;
    }
    const now = this.now();
    for (const [k, o] of this.origins) if (o.pausedUntil > now) (origins[k] ??= { queued: 0, running: 0 }).pausedUntil = o.pausedUntil;
    return {
      queued: this.queue.length, running: this.started.size, actionsQueued: this.actions.length, actionRunning: this.acting,
      limit: this.capacity(), pressure: this.pressure(), peakRunning: this.peakRunning, peakTabs: this.pool?.peak ?? 0, tabs: this.pool?.size ?? 0,
      started: this.startedCount, joined: this.joinedCount, projects, origins,
    };
  }

  /* ---------------- Starting ---------------- */

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private pressure(): Pressure {
    return this.d.pressure?.() ?? 'normal';
  }

  /** Under memory pressure one read at a time: slow, but never stuck. */
  private capacity(): number {
    return this.pressure() === 'high' ? 1 : this.limits().global;
  }

  private origin(key: string): Origin {
    let o = this.origins.get(key);
    if (!o) this.origins.set(key, (o = { running: 0, pausedUntil: 0, limited: 0, allow: Infinity }));
    return o;
  }

  private pump(): void {
    clearTimeout(this.wake);
    this.wake = undefined;
    this.refuseLongWaits();
    // One look at the clock for both questions: a pause that ended between two looks would leave its reads with no wake-up.
    const now = this.now();
    for (let f = this.next(now); f; f = this.next(now)) {
      this.queue.splice(this.queue.indexOf(f), 1);
      f.state = 'started';
      this.started.add(f);
      this.origin(f.origin).running++;
      this.served.set(f.scope.projectId, this.seq++);
      this.peakRunning = Math.max(this.peakRunning, this.started.size);
      void this.run(f);
    }
    // Origins that wait out a rate limit: look again when the first one is over.
    const until = Math.min(...this.queue.map((f) => this.origin(f.origin).pausedUntil).filter((t) => t > now));
    if (Number.isFinite(until)) this.wake = setTimeout(() => this.pump(), until - now);
  }

  /** The next read that fits: the project served least recently first, then the order asked. */
  private next(now: number): Flight | undefined {
    if (this.started.size >= this.capacity()) return undefined;
    const { perOrigin, perProject } = this.limits();
    const perProjectNow = new Map<string, number>();
    for (const f of this.started) perProjectNow.set(f.scope.projectId, (perProjectNow.get(f.scope.projectId) ?? 0) + 1);
    let best: Flight | undefined;
    for (const f of this.queue) {
      const o = this.origin(f.origin);
      const p = f.scope.projectId;
      if (this.waits(f, now) || o.running >= Math.min(perOrigin, o.allow) || (perProjectNow.get(p) ?? 0) >= perProject) continue;
      if (!best || this.lastServed(f) < this.lastServed(best) || (this.lastServed(f) === this.lastServed(best) && f.seq < best.seq)) best = f;
    }
    return best;
  }

  private lastServed(f: Flight): number {
    return this.served.get(f.scope.projectId) ?? -1;
  }

  private waits(f: Flight, now = this.now()): boolean {
    return this.stateOf(f.scope.projectId) !== 'running' || this.origin(f.origin).pausedUntil > now;
  }

  private refuseLongWaits(): void {
    const max = this.d.maxHoldMs ?? 20_000;
    for (const f of [...this.queue]) {
      const wait = this.origin(f.origin).pausedUntil - this.now();
      if (wait <= max) continue;
      for (const r of [...f.readers]) this.leave(f, r, new AgentError('DATA_SOURCE_ERROR', 'The site asked to wait before the next request.', true, { kind: 'rate_limit', retryAfterMs: wait }));
    }
  }

  /* ---------------- One read ---------------- */

  private async run(f: Flight): Promise<void> {
    await Promise.all([...f.readers].map((r) => this.allowed(f, r, 'start')));
    const lead = [...f.readers][0];
    if (!lead) return this.vacate(f);
    if (this.waits(f)) return this.requeue(f); // paused or rate limited while the authorization was checked
    this.startedCount++;
    const outcome = await this.perform(f, lead);
    // Nobody joins a read that has ended; the next request reads again.
    this.unlink(f);
    this.noteOrigin(f, outcome);
    this.vacate(f);
    await this.deliver(f, lead, outcome);
  }

  /** Runs the read once and gives its tab back. Comes back early, with nothing still open, when the read is given up. */
  private async perform(f: Flight, lead: Reader): Promise<Outcome> {
    let lease: Promise<TabLease> | undefined;
    const signal = f.ctrl.signal;
    const work = (async (): Promise<Outcome> => {
      try {
        const value = await lead.req.read({
          signal,
          tab: async () => {
            if (!this.pool) throw new AgentError('INVALID_STATE', 'This scheduler has no tabs.', false);
            if (signal.aborted) throw cancelled();
            lease ??= this.pool.lease(f.scope);
            const { tabId } = await lease;
            if (signal.aborted) throw cancelled();
            return tabId;
          },
        });
        return { ok: true, value };
      } catch (error) {
        return { ok: false, error };
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const givenUp = new Promise<Outcome>((resolve) => {
      onAbort = () => resolve({ ok: false, error: cancelled() });
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => resolve({ ok: false, error: new AgentError('TIMEOUT', 'The page took too long to read.', true) }), this.d.timeoutMs ?? 30_000);
    });
    if (signal.aborted) onAbort!();
    const first = await Promise.race([work.then((outcome) => ({ outcome, ended: true })), givenUp.then((outcome) => ({ outcome, ended: false }))]);
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort!);
    const release = async (reuse: boolean) => (await lease?.catch(() => undefined))?.release(reuse);
    if (first.ended) {
      await release(first.outcome.ok && this.pressure() === 'normal');
      return first.outcome;
    }
    f.ctrl.abort();
    this.unlink(f);
    // Closing the tab ends the work in it, so the slot is free then. Without a tab, the read has to stop by itself. What it still answers is dropped.
    let grace: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([lease ? release(false) : work, new Promise((r) => (grace = setTimeout(r, this.d.graceMs ?? 5_000)))]);
    clearTimeout(grace);
    return first.outcome;
  }

  private async deliver(f: Flight, lead: Reader, outcome: Outcome): Promise<void> {
    const readers = [...f.readers];
    if (!outcome.ok) {
      await Promise.all(readers.map((r) => this.allowed(f, r, 'deliver')));
      // The read ran for a reader that has left or was refused, which may be why it failed: the others read for themselves.
      if (f.readers.size && !f.readers.has(lead) && !rateLimited(outcome.error)) return this.requeue(f);
      for (const r of [...f.readers]) this.leave(f, r, outcome.error);
      return;
    }
    await Promise.all(
      readers.map(async (r) => {
        if (!(await this.allowed(f, r, 'deliver'))) return; // one that left meanwhile has its answer already
        try {
          const value = readers.length > 1 ? structuredClone(outcome.value) : outcome.value;
          f.readers.delete(r);
          r.off();
          r.resolve(value);
        } catch (e) {
          this.leave(f, r, e);
        }
      }),
    );
  }

  /** Back into the queue, at its old place. */
  private requeue(f: Flight): void {
    if (this.started.has(f)) this.vacate(f, false);
    f.state = 'queued';
    f.ctrl = new AbortController();
    if (!this.joinable.has(f.key)) this.joinable.set(f.key, f);
    this.queue.push(f);
    this.pump();
  }

  private vacate(f: Flight, pump = true): void {
    this.started.delete(f);
    const o = this.origin(f.origin);
    o.running--;
    if (!f.readers.size) this.unlink(f);
    if (!o.running && o.pausedUntil <= this.now() && !o.limited && !this.queue.some((q) => q.origin === f.origin)) this.origins.delete(f.origin);
    if (this.pressure() === 'high') void this.closeIdleTabs();
    if (pump) this.pump();
  }

  private unlink(f: Flight): void {
    if (this.joinable.get(f.key) === f) this.joinable.delete(f.key);
  }

  /** Takes one reader out. The read ends only when nobody else waits for it. */
  private leave(f: Flight, r: Reader, e: unknown): void {
    if (!f.readers.delete(r)) return;
    r.off();
    r.reject(e);
    if (f.readers.size) return;
    this.unlink(f);
    const i = this.queue.indexOf(f);
    if (i >= 0) this.queue.splice(i, 1);
    else f.ctrl.abort();
  }

  private noteOrigin(f: Flight, outcome: Outcome): void {
    const o = this.origin(f.origin);
    if (outcome.ok) {
      if (o.pausedUntil > this.now()) return; // it was sent before the rate limit
      o.limited = 0;
      o.allow = o.allow >= READ_LIMITS.perOrigin ? Infinity : o.allow + 1;
      return;
    }
    const after = retryAfterOf(outcome.error);
    if (after === undefined && !rateLimited(outcome.error)) return;
    // Retry-After is never shortened. Without one, the backoff of the Google scheduler.
    o.pausedUntil = Math.max(o.pausedUntil, this.now() + (after ?? rateLimitCooldownMs(undefined, o.limited, this.d.random)));
    o.limited++;
    o.allow = 1;
  }

  /* ---------------- Authorization ---------------- */

  /** Throws when the scope does not allow it now. */
  async assertAllowed(req: AccessRequest): Promise<void> {
    let a: AccessAnswer;
    try {
      a = await this.d.authorize(req);
    } catch {
      a = { ok: false, reason: 'The project scope could not be checked.' };
    }
    // A revoked authorization is for a person to give again; an address outside the scope is a final refusal.
    if (!a.ok) throw new AgentError(a.revoked ? 'PERMISSION_REQUIRED' : 'POLICY_BLOCKED', a.reason, false);
  }

  private async allowed(f: Flight, r: Reader, phase: 'start' | 'deliver'): Promise<boolean> {
    try {
      await this.assertAllowed({ scope: f.scope, grant: r.req.grant, url: f.url, phase });
      return true;
    } catch (e) {
      this.leave(f, r, e);
      return false;
    }
  }
}
