import { AgentError } from '../types/results';

/** Rejects with a TIMEOUT AgentError if `promise` does not settle within `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AgentError('TIMEOUT', `${label} timed out after ${ms} ms`, true, { timeoutMs: ms })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Polls `check` until it returns a non-undefined value or the deadline passes. */
export async function pollUntil<T>(check: () => T | undefined | Promise<T | undefined>, opts: { timeoutMs: number; intervalMs?: number; label: string }): Promise<T> {
  const deadline = Date.now() + opts.timeoutMs;
  const interval = opts.intervalMs ?? 100;
  for (;;) {
    const v = await check();
    if (v !== undefined) return v;
    if (Date.now() >= deadline) throw new AgentError('TIMEOUT', `${opts.label} timed out after ${opts.timeoutMs} ms`, true, { timeoutMs: opts.timeoutMs });
    await sleep(interval);
  }
}
