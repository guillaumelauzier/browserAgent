/**
 * Paces requests: one at a time per session, a minimum gap between requests
 * to the same session, and a cap on simultaneous requests overall.
 *
 * PERF-14 (#174): requests may also name the origin they go to. A local
 * origin (this computer, or a `.local` host on the LAN) gets its own, lower
 * cap — by default 1, Ollama's `OLLAMA_NUM_PARALLEL` default — because one
 * local model server runs one request at a time and parallel requests only
 * add memory pressure. Remote origins keep the overall cap only.
 */

/** Loopback host names. `URL.hostname` keeps the brackets on IPv6. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function hostOf(origin: string): { url: URL; host: string } | undefined {
  try {
    const url = new URL(origin);
    return { url, host: url.hostname.toLowerCase().replace(/\.$/, '') };
  } catch {
    return undefined;
  }
}

/** True when `origin` (or any URL) points at this computer or a `.local` host. */
export function isLocalOrigin(origin: string): boolean {
  const h = hostOf(origin);
  if (!h) return false;
  return LOOPBACK_HOSTS.has(h.host) || h.host.endsWith('.localhost') || h.host.endsWith('.local');
}

/**
 * The key a request is capped under: the origin of `baseUrl`. Loopback names
 * share one key per port (localhost and 127.0.0.1 are the same server).
 * Undefined when the URL does not parse: such a request is capped overall only.
 */
export function originKey(baseUrl: string): string | undefined {
  const h = hostOf(baseUrl);
  if (!h) return undefined;
  if (LOOPBACK_HOSTS.has(h.host) || h.host.endsWith('.localhost')) {
    const port = h.url.port || (h.url.protocol === 'https:' ? '443' : '80');
    return `${h.url.protocol}//loopback:${port}`;
  }
  return h.url.origin;
}

export interface SessionGateOptions {
  minIntervalMs?: number;
  /** Simultaneous requests overall (default 3). */
  maxConcurrent?: number;
  /**
   * Simultaneous requests per local origin (default 1, as `OLLAMA_NUM_PARALLEL`).
   * Raise it to the server's own parallelism; never above `maxConcurrent`.
   */
  localMaxConcurrent?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Waiter {
  key: string | undefined;
  go: () => void;
}

export class SessionGate {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly lastStart = new Map<string, number>();
  private running = 0;
  /** Running requests per local origin key. */
  private readonly perOrigin = new Map<string, number>();
  private readonly waiters: Waiter[] = [];

  constructor(private readonly opts: SessionGateOptions = {}) {}

  /** `origin`: where the request goes (any URL; see `originKey`). Omitted: capped overall only. */
  run<T>(sessionId: string, fn: () => Promise<T>, origin?: string): Promise<T> {
    const key = origin !== undefined && isLocalOrigin(origin) ? originKey(origin) : undefined;
    const prev = this.tails.get(sessionId) ?? Promise.resolve();
    const next = prev.then(
      () => this.slot(sessionId, fn, key),
      () => this.slot(sessionId, fn, key),
    );
    const tail = next.catch(() => undefined);
    this.tails.set(sessionId, tail);
    void tail.then(() => {
      if (this.tails.get(sessionId) === tail) this.tails.delete(sessionId);
    });
    return next;
  }

  private get globalCap(): number {
    return this.opts.maxConcurrent ?? 3;
  }

  private originCap(): number {
    return Math.max(1, Math.min(this.globalCap, this.opts.localMaxConcurrent ?? 1));
  }

  private fits(key: string | undefined): boolean {
    return this.running < this.globalCap && (key === undefined || (this.perOrigin.get(key) ?? 0) < this.originCap());
  }

  private take(key: string | undefined): void {
    this.running++;
    if (key !== undefined) this.perOrigin.set(key, (this.perOrigin.get(key) ?? 0) + 1);
  }

  private release(key: string | undefined): void {
    this.running--;
    if (key !== undefined) {
      const n = (this.perOrigin.get(key) ?? 1) - 1;
      if (n > 0) this.perOrigin.set(key, n);
      else this.perOrigin.delete(key);
    }
    // Hand freed capacity to the oldest waiters that fit, in arrival order, so
    // neither caps are ever exceeded nor a waiter overtaken by a later one of its kind.
    for (let i = 0; i < this.waiters.length && this.running < this.globalCap; ) {
      const w = this.waiters[i]!;
      if (this.fits(w.key)) {
        this.waiters.splice(i, 1);
        this.take(w.key);
        w.go();
      } else i++;
    }
  }

  private async slot<T>(sessionId: string, fn: () => Promise<T>, key: string | undefined): Promise<T> {
    const now = this.opts.now ?? Date.now;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const gap = (this.lastStart.get(sessionId) ?? -Infinity) + (this.opts.minIntervalMs ?? 1000) - now();
    if (gap > 0) await sleep(gap);
    // Capacity is reserved for a waiter when it is handed over, so no cap is ever exceeded.
    if (this.fits(key)) this.take(key);
    else await new Promise<void>((go) => this.waiters.push({ key, go }));
    this.lastStart.set(sessionId, now());
    try {
      return await fn();
    } finally {
      this.release(key);
    }
  }
}
