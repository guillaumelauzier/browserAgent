/** Synthetic scopes, tabs and authorization for the read scheduler tests and benchmark (issue #347). */
import type { SessionArea } from '../src/browser/tabs/TabManager';
import { ReadScheduler, type AccessAnswer, type AccessRequest, type ReadRequest, type ReadSchedulerDeps, type ReadScope, type TabHost } from '../src/scheduling';

export const scope = (projectId = 'project-a', over: Partial<ReadScope> = {}): ReadScope => ({ projectId, environmentId: 'staging', account: 'person@example.test', ...over });

/** The browser: tabs with ids, and the tabs a user has open. Closing one that is not there fails, as in Chrome. */
export class FakeTabs implements TabHost {
  readonly open_ = new Map<number, string>();
  readonly closed: number[] = [];
  opened = 0;
  peak = 0;
  constructor(private next = 1) {}
  async open(s: ReadScope): Promise<number> {
    const id = this.next++;
    this.opened++;
    this.open_.set(id, s.projectId);
    this.peak = Math.max(this.peak, this.open_.size);
    return id;
  }
  async close(id: number): Promise<void> {
    if (!this.open_.delete(id)) throw new Error(`No tab with id: ${id}.`);
    this.closed.push(id);
  }
}

/** chrome.storage.session: kept over a worker restart, empty after a browser restart. */
export class FakeSessionArea implements SessionArea {
  data: Record<string, unknown> = {};
  async get(key: string) {
    return structuredClone({ [key]: this.data[key] });
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
}

/** Grants that can be revoked, and every question asked. */
export class FakeAccess {
  readonly asked: AccessRequest[] = [];
  readonly revoked = new Set<string>();
  /** Called with each question before it is answered. */
  onAsk?: (r: AccessRequest) => void | Promise<void>;
  authorize = async (r: AccessRequest): Promise<AccessAnswer> => {
    this.asked.push(r);
    await this.onAsk?.(r);
    return this.revoked.has(r.grant) ? { ok: false, reason: 'The run was ended.', revoked: true } : { ok: true };
  };
}

export function harness(over: Partial<ReadSchedulerDeps> = {}) {
  const access = new FakeAccess();
  const tabs = new FakeTabs();
  const area = new FakeSessionArea();
  const scheduler = new ReadScheduler({ authorize: access.authorize, tabs, tabLedger: area, random: () => 1, ...over });
  return { access, tabs, area, scheduler };
}

/** A read that ends when the test says so. */
export function manualRead<T = string>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const calls: AbortSignal[] = [];
  const read: ReadRequest<T>['read'] = ({ signal }) => {
    calls.push(signal);
    return new Promise<T>((a, b) => {
      resolve = a;
      reject = b;
    });
  };
  return { read, calls, resolve: (v: T) => resolve(v), reject: (e: unknown) => reject(e) };
}
