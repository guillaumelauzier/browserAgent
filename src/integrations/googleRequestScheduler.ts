/**
 * Quota-aware scheduling of Google API requests (#174 Google perf PR-2; #5).
 *
 * One scheduler serves every DriveClient and SheetsClient of the worker:
 *
 * - **API lanes.** At most 6 Drive and 4 Sheets requests are in flight at
 *   once (owner decision). A request holds its slot for one HTTP attempt, not
 *   while it sleeps between attempts.
 * - **Priority.** When several requests wait for a slot of a lane,
 *   verification starts first, then default work, then CRM work (CRM yields
 *   to verification; CRM can never hold back a waiting verification request).
 *   Requests of one priority start in the order they asked.
 * - **Shared quota cooldown.** When Google answers a request with a rate
 *   limit (429, or 403 `rateLimitExceeded` / `userRateLimitExceeded`), the
 *   whole lane pauses: every request of that API waits until the cooldown
 *   ends, whoever sent the rate-limited one. The pause is Retry-After when
 *   Google sends it, else exponential backoff with full jitter, both capped.
 * - **Bounded queue and abort.** A lane holds at most `maxQueued` waiting
 *   requests; past that a request fails at once (retryable). A request whose
 *   AbortSignal fires while it waits leaves the queue and fails; neither ever
 *   counts as a pass.
 *
 * Retries themselves stay in the clients: only idempotent reads are retried
 * (GET, values.get / batchGet, export), writes never are. The scheduler only
 * decides when an attempt may start. It keeps no URL, id or token.
 */
import { AgentError } from '../shared/types/results';
import type { IntegrationLane } from '../agent/types';

/** The Google APIs that have a lane of their own. */
export type GoogleApiLane = 'drive' | 'sheets';

/** Requests in flight per API (owner decision: 6 Drive, 4 Sheets). */
export const GOOGLE_LANE_LIMITS: Readonly<Record<GoogleApiLane, number>> = { drive: 6, sheets: 4 };
/** Requests that may wait for a slot of one lane; more fail at once (retryable). */
export const GOOGLE_MAX_QUEUED = 1_000;
/**
 * Rate-limit cooldown: Retry-After when sent, capped at `capMs`; otherwise
 * full jitter, a random wait in [0, min(capMs, baseMs × 2^attempt)).
 */
export const GOOGLE_RATE_LIMIT_BACKOFF = { baseMs: 1_000, capMs: 30_000 } as const;

/** Lower number starts first. */
const PRIORITY: Record<IntegrationLane, number> = { verification: 0, default: 1, crm: 2 };

/**
 * Google's rate-limit reasons. Google answers a rate limit either with 429
 * or with 403 and one of these reasons (items 21, 33): such a 403 is a wait,
 * never a refusal.
 */
export const GOOGLE_RATE_LIMIT_REASONS: ReadonlySet<string> = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED']);

/** Google's machine reasons from an error body (`error.errors[].reason`, `error.details[].reason`, `error.status`), never its free text. */
export function googleErrorReasons(body: unknown): string[] {
  const err = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  if (!err || typeof err !== 'object') return typeof err === 'string' ? [err] : [];
  const e = err as { status?: unknown; errors?: unknown; details?: unknown };
  const out: string[] = [];
  for (const list of [e.errors, e.details]) {
    if (Array.isArray(list)) for (const x of list) if (x && typeof x === 'object' && typeof (x as { reason?: unknown }).reason === 'string') out.push((x as { reason: string }).reason);
  }
  if (typeof e.status === 'string') out.push(e.status);
  return out;
}

/** A 403 whose body names a rate limit (read from a clone, so the body stays readable). */
export async function isRateLimited403(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  try {
    return googleErrorReasons(await res.clone().json()).some((r) => GOOGLE_RATE_LIMIT_REASONS.has(r));
  } catch {
    return false;
  }
}

/** Retry-After as milliseconds: delay-seconds or an HTTP date. Undefined when absent or unparsable. */
export function parseRetryAfter(header: string | null, now: number): number | undefined {
  const h = header?.trim();
  if (!h) return undefined;
  if (/^\d+$/.test(h)) return Number(h) * 1000;
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/**
 * How long a lane pauses after a rate limit: Retry-After (capped), else full
 * jitter on attempt `attempt` (0 for the first rate limit of a call).
 */
export function rateLimitCooldownMs(retryAfterMs: number | undefined, attempt: number, random: () => number = Math.random): number {
  const { baseMs, capMs } = GOOGLE_RATE_LIMIT_BACKOFF;
  if (retryAfterMs !== undefined && retryAfterMs > 0) return Math.min(retryAfterMs, capMs);
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  const r = random();
  return Math.floor((Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 1) * ceiling);
}

/** The error of a request whose AbortSignal fired before it was answered. Never a pass: verification reads it as `error`. */
export function abortedRequestError(): AgentError {
  return new AgentError('DATA_SOURCE_ERROR', 'The Google request was cancelled.', true, { kind: 'aborted' });
}

export interface GoogleSchedulerOptions {
  limits?: Partial<Record<GoogleApiLane, number>>;
  maxQueued?: number;
  now?: () => number;
  /** Waits out a cooldown; the default honours `signal`. */
  sleep?: (ms: number) => Promise<void>;
}

export interface AcquireOptions {
  priority?: IntegrationLane;
  signal?: AbortSignal;
  /**
   * The caller already waited out the cooldown that ends at this time (it set
   * it and slept itself): a pause ending at or before it is not waited again.
   */
  waitedUntil?: number;
}

/** A slot of a lane, held for one attempt. `release` is idempotent. */
export interface GoogleSlot {
  /** Time this request waited for a cooldown it did not set (ms). */
  readonly cooldownWaitedMs: number;
  release(): void;
}

interface Waiter {
  priority: number;
  seq: number;
  grant: () => void;
}

class Lane {
  inFlight = 0;
  maxInFlight = 0;
  pausedUntil = 0;
  queue: Waiter[] = [];
  started = 0;
}

/** Counts for tests and the bench (numbers only). */
export interface LaneStats {
  inFlight: number;
  queued: number;
  /** Most requests seen in flight at once since the scheduler was made. */
  maxInFlight: number;
  /** Attempts started. */
  started: number;
  pausedUntil: number;
}

export class GoogleRequestScheduler {
  private readonly lanes: Record<GoogleApiLane, Lane> = { drive: new Lane(), sheets: new Lane() };
  private readonly limits: Record<GoogleApiLane, number>;
  private readonly maxQueued: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private seq = 0;

  constructor(opts: GoogleSchedulerOptions = {}) {
    this.limits = { drive: Math.max(1, opts.limits?.drive ?? GOOGLE_LANE_LIMITS.drive), sheets: Math.max(1, opts.limits?.sheets ?? GOOGLE_LANE_LIMITS.sheets) };
    this.maxQueued = Math.max(0, opts.maxQueued ?? GOOGLE_MAX_QUEUED);
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  stats(api: GoogleApiLane): LaneStats {
    const l = this.lanes[api];
    return { inFlight: l.inFlight, queued: l.queue.length, maxInFlight: l.maxInFlight, started: l.started, pausedUntil: l.pausedUntil };
  }

  /**
   * Pauses the lane for `ms` from now (never shortens a pause already set).
   * Returns the time the pause ends.
   */
  cooldown(api: GoogleApiLane, ms: number): number {
    const l = this.lanes[api];
    l.pausedUntil = Math.max(l.pausedUntil, this.now() + Math.max(0, ms));
    return l.pausedUntil;
  }

  /**
   * Waits for a slot of `api` (by priority, then arrival), then for any
   * cooldown of the lane, and returns the held slot. Fails at once when the
   * lane's queue is full, and when `signal` fires before the slot is granted.
   */
  async acquire(api: GoogleApiLane, opts: AcquireOptions = {}): Promise<GoogleSlot> {
    const l = this.lanes[api];
    const signal = opts.signal;
    if (signal?.aborted) throw abortedRequestError();
    if (l.inFlight >= this.limits[api] || l.queue.length > 0) {
      if (l.queue.length >= this.maxQueued) throw new AgentError('DATA_SOURCE_ERROR', 'Too many Google requests are waiting. Try again shortly.', true, { kind: 'queue_full' });
      await new Promise<void>((resolve, reject) => {
        const w: Waiter = { priority: PRIORITY[opts.priority ?? 'default'] ?? PRIORITY.default, seq: this.seq++, grant: () => {} };
        const onAbort = () => {
          const i = l.queue.indexOf(w);
          if (i < 0) return;
          l.queue.splice(i, 1);
          reject(abortedRequestError());
        };
        w.grant = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        // Sorted insert: priority first, then arrival.
        let i = l.queue.length;
        while (i > 0 && (l.queue[i - 1]!.priority > w.priority || (l.queue[i - 1]!.priority === w.priority && l.queue[i - 1]!.seq > w.seq))) i--;
        l.queue.splice(i, 0, w);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      // The slot was handed over by `release` (inFlight already counted).
    } else {
      this.take(l);
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      l.inFlight--;
      const next = l.queue.shift();
      if (next) {
        this.take(l);
        next.grant();
      }
    };
    // A cooldown set by another request: wait it out, holding the slot (nothing of this lane may start meanwhile).
    let waited = 0;
    try {
      for (let rounds = 0; rounds < 100; rounds++) {
        const until = l.pausedUntil;
        const now = this.now();
        if (until <= now || (opts.waitedUntil !== undefined && until <= opts.waitedUntil)) break;
        waited += until - now;
        await this.abortable(this.sleep(until - now), signal);
        // Extended meanwhile by another rate limit: wait again. Otherwise go (a fake sleep never spins).
        if (l.pausedUntil === until) break;
      }
    } catch (e) {
      release();
      throw e;
    }
    return { cooldownWaitedMs: waited, release };
  }

  private take(l: Lane): void {
    l.inFlight++;
    l.started++;
    l.maxInFlight = Math.max(l.maxInFlight, l.inFlight);
  }

  private abortable(p: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    if (!signal) return p;
    if (signal.aborted) return Promise.reject(abortedRequestError());
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(abortedRequestError());
      signal.addEventListener('abort', onAbort, { once: true });
      p.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (e: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });
  }
}

/**
 * The worker's scheduler: every DriveClient and SheetsClient that uses the
 * real `fetch` shares it, so the 6 / 4 limits and cooldowns hold across all
 * of them. A client given its own fetch (tests, the bench) gets a private
 * scheduler unless one is passed in.
 */
export const googleRequestScheduler = new GoogleRequestScheduler();

/** The real fetch, as the clients' default (identity marks "production"). */
export const googleFetch = (input: string, init: RequestInit): Promise<Response> => fetch(input, init);

/** An AbortController that aborts when either the timeout or `outer` fires. */
export function attemptController(timeoutMs: number, outer?: AbortSignal): { ctrl: AbortController; done: () => void; outerAborted: () => boolean } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onOuter = () => ctrl.abort();
  if (outer) {
    if (outer.aborted) ctrl.abort();
    else outer.addEventListener('abort', onOuter, { once: true });
  }
  return {
    ctrl,
    done: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuter);
    },
    outerAborted: () => outer?.aborted === true,
  };
}
