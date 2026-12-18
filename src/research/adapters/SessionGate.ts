/**
 * Paces requests: one at a time per session, a minimum gap between requests
 * to the same session, and a cap on simultaneous requests overall.
 */
export class SessionGate {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly lastStart = new Map<string, number>();
  private running = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(
    private readonly opts: { minIntervalMs?: number; maxConcurrent?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
  ) {}

  run<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(sessionId) ?? Promise.resolve();
    const next = prev.then(
      () => this.slot(sessionId, fn),
      () => this.slot(sessionId, fn),
    );
    const tail = next.catch(() => undefined);
    this.tails.set(sessionId, tail);
    void tail.then(() => {
      if (this.tails.get(sessionId) === tail) this.tails.delete(sessionId);
    });
    return next;
  }

  private async slot<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const now = this.opts.now ?? Date.now;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const gap = (this.lastStart.get(sessionId) ?? -Infinity) + (this.opts.minIntervalMs ?? 1000) - now();
    if (gap > 0) await sleep(gap);
    // A released slot is handed straight to the next waiter, so the cap is never exceeded.
    if (this.running >= (this.opts.maxConcurrent ?? 3)) await new Promise<void>((r) => this.waiters.push(r));
    else this.running++;
    this.lastStart.set(sessionId, now());
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.running--;
    }
  }
}
