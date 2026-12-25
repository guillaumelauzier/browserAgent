/**
 * Item runs (src/recovery, issue #345) driven through the read scheduler:
 * reads at the same time within its bounds, writes one at a time. The run
 * still decides what is ready, retries, keeps the order of dependent items
 * and stores every outcome.
 */
import type { ItemContext, ItemRun, RecoveryItem, RecoveryPorts, RecoveryReport } from '../recovery';
import { originKey } from '../research/adapters/SessionGate';
import type { ReadScheduler } from './ReadScheduler';
import type { ReadContext, ReadScope } from './types';

export interface RunAccess<P> {
  scope: ReadScope;
  /** The approved run whose authorization covers these items. */
  grant: string;
  /** Address an item acts on. Default: its destination. For a table row, the address of the spreadsheet. */
  url?(item: RecoveryItem<P>): string;
}

export type ScheduledPorts<P> = Omit<RecoveryPorts<P>, 'read'> & { read(item: RecoveryItem<P>, ctx: ItemContext & ReadContext): Promise<unknown> };

/** Ports for `ItemRun.open` whose reads and writes wait for the scheduler. The run renews its lease while they wait. */
export function scheduledPorts<P>(ports: ScheduledPorts<P>, scheduler: ReadScheduler, access: RunAccess<P>): RecoveryPorts<P> {
  const at = (item: RecoveryItem<P>) => ({ scope: access.scope, grant: access.grant, url: access.url?.(item) ?? item.destination });
  return {
    ...ports,
    read: (item, ctx) =>
      scheduler.read({ ...at(item), what: item.contentDigest, signal: ctx.signal, read: (r) => ports.read(item, { ...ctx, signal: r.signal, tab: () => r.tab() }) }),
    write: (item, ctx) =>
      scheduler.action({
        ...at(item),
        signal: ctx.signal,
        run: async () => {
          let submission: Promise<unknown> | undefined;
          try {
            await ports.write(item, {
              ...ctx,
              submit: (effect) => {
                // An approval may have taken long: ask the scope again before the intent is stored.
                const p = scheduler.assertAllowed({ ...at(item), phase: 'action' }).then(() => ctx.submit(effect));
                submission = p.catch(() => undefined);
                return p;
              },
            });
          } finally {
            await submission; // the next action waits for a submission in progress, also when the port does not
          }
        },
      }),
  };
}

/** The longest one sleep, so that a pause or a stop is not held up by a retry that is due later. */
const SLEEP_MS = 250;

export interface DriveOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Returns instead of waiting longer than this; the report then has `nextAttemptAt`. */
  maxInlineWaitMs?: number;
}

/**
 * Like `ItemRun.drive`, but with independent reads at the same time. Open the
 * run with `scheduledPorts`. Only as many items are started as the scheduler
 * can run for one project, so a stopped worker leaves few interrupted
 * attempts. `scheduler.stop` pauses the run.
 */
export async function driveRun<P>(run: ItemRun<P>, scheduler: ReadScheduler, access: RunAccess<P>, opts: DriveOptions = {}): Promise<RecoveryReport> {
  const { projectId } = access.scope;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const active = new Map<string, { origin: string; done: Promise<void> }>();
  let failed: { error: unknown } | undefined;

  const startable = (): RecoveryItem<P>[] => {
    const { perOrigin, perProject } = scheduler.limits();
    const running = new Map<string, number>();
    for (const a of active.values()) running.set(a.origin, (running.get(a.origin) ?? 0) + 1);
    const out: RecoveryItem<P>[] = [];
    for (const item of run.ready()) {
      if (active.has(item.id)) continue;
      const origin = originOf(item);
      const n = running.get(origin) ?? 0;
      if (item.kind === 'write' ? n > 0 : n >= perOrigin || active.size + out.length >= perProject) continue;
      running.set(origin, n + 1);
      out.push(item);
    }
    return out;
  };
  const originOf = (item: RecoveryItem<P>): string => (item.kind === 'write' ? 'writes' : (originKey(access.url?.(item) ?? item.destination) ?? ''));

  if (scheduler.stateOf(projectId) === 'stopped') return run.report();
  const off = scheduler.onStop(projectId, () => void run.pause().catch(() => undefined));
  try {
    while (run.status === 'running' && !failed) {
      for (const item of startable()) {
        const done = run.execute(item.id).catch((error: unknown) => void (failed ??= { error })).finally(() => active.delete(item.id));
        active.set(item.id, { origin: originOf(item), done });
      }
      if (active.size) {
        await Promise.race([...active.values()].map((a) => a.done));
        continue;
      }
      const at = run.report().nextAttemptAt;
      if (at === undefined) {
        if (run.ready().length) continue; // became ready just now
        return await run.drive(); // nothing is left to start: the run settles its own status
      }
      const wait = at - now();
      if (wait > (opts.maxInlineWaitMs ?? 20_000)) break;
      await sleep(Math.min(SLEEP_MS, Math.max(0, wait)));
    }
  } finally {
    await Promise.allSettled([...active.values()].map((a) => a.done));
    off();
    await scheduler.closeIdleTabs(access.scope);
  }
  if (failed) throw failed.error;
  return run.report();
}
