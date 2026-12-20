/**
 * A first-in, first-out counting semaphore whose limit is read on every
 * acquire and release, so an owner's settings change applies to the next
 * waiter without a restart. Lowering the limit never interrupts holders: the
 * surplus drains as they release. Used by the research loop's browser action
 * limiter (./chatActionLimiter.ts) and local inference limiter
 * (./localInferenceLimit.ts). No timers, no model calls.
 */
export interface SemaphoreStats {
  limit: number;
  active: number;
  waiting: number;
  /** Most permits held at once since creation. */
  peak: number;
  /** Permits granted since creation. */
  granted: number;
}

export class Semaphore {
  private active = 0;
  private peak = 0;
  private granted = 0;
  private readonly waiters: (() => void)[] = [];

  /** `limit` is read each time; a value below 1 (or not a number) counts as 1. */
  constructor(private readonly limit: () => number) {}

  private cap(): number {
    const n = Math.floor(this.limit());
    return Number.isFinite(n) && n >= 1 ? n : 1;
  }

  private grant(): void {
    this.active += 1;
    this.granted += 1;
    if (this.active > this.peak) this.peak = this.active;
  }

  /** Resolves with a release function once a permit is free. Release is idempotent. */
  async acquire(): Promise<() => void> {
    if (this.waiters.length === 0 && this.active < this.cap()) this.grant();
    else
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        // A raised limit admits waiters at once, not only at the next release.
        this.drain();
      });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.drain();
    };
  }

  private drain(): void {
    while (this.waiters.length > 0 && this.active < this.cap()) {
      this.grant();
      this.waiters.shift()!();
    }
  }

  /** Runs `fn` while holding a permit. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  stats(): SemaphoreStats {
    return { limit: this.cap(), active: this.active, waiting: this.waiters.length, peak: this.peak, granted: this.granted };
  }
}
