/**
 * Port instrumentation for durability tests and engine benchmarks (#174, #42).
 *
 * `probe(target, name, ctl)` wraps an engine port (repository, chat driver,
 * lease store, scheduler store, Drive and Sheets reads) in a Proxy that:
 *  - counts every method call by `name.method`;
 *  - lets a test hook run before and after each call, and "kill" the worker;
 *  - once the worker is killed, never settles any further call, so the engine
 *    instance that was running stops exactly where it was (an MV3 service
 *    worker terminated mid-step: no catch block, no later write runs).
 *
 * A killed call that already reached the underlying port (`after` hook) has
 * had its effect: the message is on the page, the record is stored. The
 * caller just never learns it. Synthetic only; nothing here talks to a site.
 */

export interface CallInfo {
  /** `port.method`, e.g. `chat.submit`, `repo.putTurn`, `leases.acquire`. */
  op: string;
  args: unknown[];
}

export type Hook = (phase: 'before' | 'after', call: CallInfo, result?: unknown) => void;

export class WorkerControl {
  dead = false;
  readonly counts = new Map<string, number>();
  hook?: Hook;
  /** Resolves once the worker is killed. */
  readonly killed: Promise<void>;
  private resolveKilled!: () => void;

  constructor() {
    this.killed = new Promise((r) => (this.resolveKilled = r));
  }

  kill(): void {
    if (this.dead) return;
    this.dead = true;
    this.resolveKilled();
  }

  count(prefix = ''): number {
    let n = 0;
    for (const [k, v] of this.counts) if (k.startsWith(prefix)) n += v;
    return n;
  }

  /** Calls whose method name matches `re` (e.g. writes). */
  countMatching(re: RegExp): number {
    let n = 0;
    for (const [k, v] of this.counts) if (re.test(k)) n += v;
    return n;
  }

  reset(): void {
    this.counts.clear();
  }
}

const NEVER = new Promise<never>(() => undefined);

export function probe<T extends object>(target: T, name: string, ctl: WorkerControl): T {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const v = Reflect.get(t, prop, receiver) as unknown;
      if (typeof v !== 'function' || typeof prop !== 'string' || prop === 'constructor') return v;
      return (...args: unknown[]) => {
        if (ctl.dead) return NEVER;
        const call: CallInfo = { op: `${name}.${prop}`, args };
        ctl.counts.set(call.op, (ctl.counts.get(call.op) ?? 0) + 1);
        ctl.hook?.('before', call);
        if (ctl.dead) return NEVER;
        const out = (v as (...a: unknown[]) => unknown).apply(t, args);
        if (out instanceof Promise) {
          return out.then((r) => {
            ctl.hook?.('after', call, r);
            return ctl.dead ? NEVER : r;
          });
        }
        ctl.hook?.('after', call, out);
        return out;
      };
    },
  });
}

/** Write-like methods of the durable stores (repository, scheduler, leases). */
export const WRITE_OPS = /^(repo\.(put|add|delete)|scheduler\.save|leases\.(acquire|renew|release|unbind|takeover))/;
