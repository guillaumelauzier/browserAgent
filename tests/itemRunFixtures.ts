/** Synthetic outside world and worker for the item-run recovery tests (issue #345). */
import {
  IndexedDbRecoveryRepository, ItemRun, openRecoveryDatabase, type CommitRequest, type ItemRunDeps, type OwnedResource, type ReconcileAnswer,
  type RecoveryItem, type RecoveryPlan, type RecoveryPorts, type RecoveryRepository, type WriteIntent, type WriteReceipt,
} from '../src/recovery';

export interface Payload {
  target: 'page' | 'sheet' | 'issue' | 'job';
  value: string;
}
export type Item = RecoveryItem<Payload>;
export const ACCOUNT = 'person@example.test';

export const page = (n: number, over: Partial<Item> = {}): Item => ({ id: `page-${n}`, kind: 'read', destination: `https://example.test/p/${n}`, contentDigest: `read-${n}`, payload: { target: 'page', value: `${n}` }, ...over });
const write = (target: 'sheet' | 'issue' | 'job') => (id: string, over: Partial<Item> = {}): Item => ({ id, kind: 'write', destination: `${target}:example/${id}`, contentDigest: `d-${id}`, payload: { target, value: `value of ${id}` }, ...over });
export const sheetRow = write('sheet');
export const issue = write('issue');
export const job = write('job');

export const plan = (items: Item[], over: Partial<RecoveryPlan<Payload>> = {}): RecoveryPlan<Payload> => ({ runId: 'run-1', projectId: 'project-a', revision: 'r1', account: ACCOUNT, items, ...over });

/** Counts every external action. A Sheet row is found by its value, an issue by the marker in its body, a submission by the site's list. */
export class World {
  account: string | undefined = ACCOUNT;
  readonly effects: Array<{ destination: string; account: string; key: string; value: string; receipt: string }> = [];
  readonly reads: string[] = [];
  readonly versions = new Map<string, string>();
  readonly closed: string[] = [];
  /** Whether a landed write can be looked up afterwards. */
  searchable = true;

  apply(item: Item, key: string): WriteReceipt {
    const e = { destination: item.destination, account: this.account ?? '', key, value: item.payload.value, receipt: `${item.payload.target}-receipt-${this.effects.length + 1}` };
    this.effects.push(e);
    this.versions.set(item.destination, `after-${e.receipt}`);
    return { id: e.receipt, destination: e.destination, account: e.account, contentDigest: item.contentDigest };
  }
  count(destination: string): number {
    return this.effects.filter((e) => e.destination === destination).length;
  }
  find(intent: WriteIntent): ReconcileAnswer {
    if (!this.searchable) return { landed: 'unknown', reason: 'The destination offers no way to look it up.' };
    const e = this.effects.find((x) => x.destination === intent.destination && x.account === intent.account && (intent.destination.startsWith('sheet:') || x.key === intent.key));
    if (e) return { landed: 'yes', receipt: { id: e.receipt, destination: e.destination, account: e.account } };
    return { landed: 'no', destination: intent.destination, account: intent.account, proof: `listed ${intent.destination}: no entry` };
  }
}

export class Clock {
  t = 1_000_000;
  readonly slept: number[] = [];
  now = () => this.t;
  sleep = async (ms: number, signal: AbortSignal) => {
    if (signal.aborted) return;
    this.slept.push(ms);
    this.t += ms;
  };
}

export const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
export const tick = async (n = 60) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

export function ports(world: World, over: Partial<RecoveryPorts<Payload>> = {}): RecoveryPorts<Payload> {
  return {
    account: async () => world.account,
    targetVersion: async (i) => world.versions.get(i.destination),
    read: async (i) => {
      world.reads.push(i.id);
      return { title: `Page ${i.payload.value}` };
    },
    write: async (i, ctx) => void (await ctx.submit(async (key) => world.apply(i, key))),
    reconcile: async (intent) => world.find(intent),
    release: async (r: OwnedResource) => void world.closed.push(r.id),
    ...over,
  };
}

/** Everything a restarted worker still has: the database, the outside world and the clock. */
export class Harness {
  readonly world = new World();
  readonly clock = new Clock();
  private workers = 0;
  constructor(readonly dbName = `item-runs-${Math.random()}`) {}

  /** A new connection and repository each time, as after a restart. */
  repo(): RecoveryRepository {
    const db = openRecoveryDatabase(this.dbName);
    return new IndexedDbRecoveryRepository(() => db);
  }
  deps(over: Partial<ItemRunDeps<Payload>> = {}): ItemRunDeps<Payload> {
    return { repo: this.repo(), ports: ports(this.world), holder: `worker-${++this.workers}`, browserSession: 'session-1', now: this.clock.now, sleep: this.clock.sleep, random: () => 0, every: () => () => undefined, ...over };
  }
  async open(p: RecoveryPlan<Payload>, over: Partial<ItemRunDeps<Payload>> = {}, previousWorkerGone = true): Promise<ItemRun<Payload>> {
    const r = await ItemRun.open(this.deps(over), p, { previousWorkerGone });
    if (!r.ok) throw new Error(`not opened: ${r.reason}`);
    return r.run;
  }
}

export type StopPoint = 'before intent stored' | 'after intent stored' | 'before action' | 'after action' | 'before outcome stored' | 'after outcome stored';
export const STOP_POINTS: StopPoint[] = ['before intent stored', 'after intent stored', 'before action', 'after action', 'before outcome stored', 'after outcome stored'];

/** A worker that disappears at `point` of `itemId`: whatever it does from then on never reaches storage or the world. */
export function dyingDeps(h: Harness, itemId: string, point: StopPoint): { deps: Partial<ItemRunDeps<Payload>>; died: Promise<void> } {
  let die!: () => void;
  let dead = false;
  const died = new Promise<void>((r) => (die = r));
  const stop = <T>(): Promise<T> => {
    dead = true;
    die();
    return never<T>();
  };
  const real = h.repo();
  const phase = (q: CommitRequest) => {
    const i = q.items?.find((x) => x.itemId === itemId);
    return i?.state === 'submitting' ? 'intent' : i?.state === 'confirmed' ? 'outcome' : '';
  };
  const repo: RecoveryRepository = {
    lease: (id, d) => real.lease(id, d),
    load: (id) => real.load(id),
    list: () => real.list(),
    delete: (id, now) => real.delete(id, now),
    commit: async (q) => {
      if (dead) return never();
      const p = phase(q);
      if (p && point === `before ${p} stored`) return stop();
      await real.commit(q);
      if (p && point === `after ${p} stored`) return stop();
    },
  };
  const write: RecoveryPorts<Payload>['write'] = async (i, ctx) => {
    await ctx.submit(async (key) => {
      if (dead) return never();
      if (i.id === itemId && point === 'before action') return stop();
      const receipt = h.world.apply(i, key);
      return i.id === itemId && point === 'after action' ? stop() : receipt;
    });
  };
  return { deps: { repo, ports: ports(h.world, { write }) }, died };
}
