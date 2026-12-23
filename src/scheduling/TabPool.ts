/**
 * The tabs of the read scheduler (issue #347). It hands out only tabs it
 * opened itself, one read at a time, and reuses a tab only within one scope,
 * so a page of one project or account is never shown to another. Leases are
 * worker-local: every holder is a read of this worker's scheduler, so the
 * stored, fenced leases of src/research/orchestration/leases.ts are not needed.
 */
import type { SessionArea } from '../browser/tabs/TabManager';
import { AgentError } from '../shared/types/results';
import { scopeKey, type ReadScope } from './types';

export interface TabHost {
  /** Opens an empty background tab. The read itself navigates, through the usual checks. */
  open(scope: ReadScope): Promise<number>;
  close(tabId: number): Promise<void>;
}

export interface TabLease {
  tabId: number;
  /** `reuse: false` closes the tab: its page may still be loading, or gone. Resolves when the tab is given back. */
  release(reuse: boolean): Promise<void>;
}

interface Tab {
  id?: number;
  scope: string;
  state: 'opening' | 'busy' | 'idle' | 'closing';
  timer?: ReturnType<typeof setTimeout>;
  closed?: Promise<void>;
}

const LEDGER = 'scheduling.readTabs';

export class TabPool {
  private readonly tabs = new Set<Tab>();
  private recovered: Promise<void> | undefined;
  private saves: Promise<void> = Promise.resolve();
  peak = 0;

  constructor(
    private readonly host: TabHost,
    private readonly max: () => number,
    /** chrome.storage.session: it survives a worker restart and is empty after a browser restart, when the same ids can be a user's tabs. */
    private readonly area?: SessionArea,
    private readonly idleMs = 5_000,
  ) {}

  get size(): number {
    return this.tabs.size;
  }

  /** Closes what an earlier worker of this browser session left open. Runs once, before the first lease. */
  recover(): Promise<void> {
    return (this.recovered ??= (async () => {
      const left = (await this.area?.get(LEDGER))?.[LEDGER];
      if (!Array.isArray(left)) return;
      await Promise.all(left.filter((id): id is number => typeof id === 'number').map((id) => this.host.close(id).catch(() => undefined)));
      await this.save();
    })().catch((e: unknown) => {
      this.recovered = undefined;
      throw e;
    }));
  }

  async lease(scope: ReadScope): Promise<TabLease> {
    await this.recover();
    const key = scopeKey(scope);
    for (;;) {
      const all = [...this.tabs];
      const idle = all.find((t) => t.state === 'idle' && t.scope === key);
      if (idle) {
        clearTimeout(idle.timer);
        idle.state = 'busy';
        return this.leaseOf(idle);
      }
      if (all.length < this.max()) break;
      const spare = all.find((t) => t.state === 'idle');
      const closing = spare ? this.close(spare) : all.find((t) => t.state === 'closing')?.closed;
      if (!closing) throw new AgentError('BUDGET_EXCEEDED', 'All tabs for reading are in use.', true);
      await closing;
    }
    const tab: Tab = { scope: key, state: 'opening' };
    this.tabs.add(tab);
    this.peak = Math.max(this.peak, this.tabs.size);
    try {
      tab.id = await this.host.open(scope);
      tab.state = 'busy';
      await this.save();
    } catch (e) {
      if (tab.id === undefined) this.tabs.delete(tab);
      else await this.close(tab);
      throw e;
    }
    return this.leaseOf(tab);
  }

  /** Closes the tabs no read is using. */
  async closeIdle(scope?: ReadScope): Promise<void> {
    const key = scope && scopeKey(scope);
    await Promise.all([...this.tabs].filter((t) => t.state === 'idle' && (key === undefined || t.scope === key)).map((t) => this.close(t)));
  }

  private leaseOf(tab: Tab): TabLease {
    let released: Promise<void> | undefined;
    return {
      tabId: tab.id!,
      release: (reuse) =>
        (released ??= (async () => {
          if (!reuse || this.tabs.size > this.max()) return this.close(tab);
          tab.state = 'idle';
          tab.timer = setTimeout(() => void this.close(tab), this.idleMs);
        })()),
    };
  }

  private close(tab: Tab): Promise<void> {
    clearTimeout(tab.timer);
    tab.state = 'closing';
    return (tab.closed ??= (async () => {
      await this.host.close(tab.id!).catch(() => undefined); // already closed, by the user for example
      this.tabs.delete(tab);
      await this.save().catch(() => undefined);
    })());
  }

  private save(): Promise<void> {
    const area = this.area;
    if (!area) return Promise.resolve();
    const next = this.saves.then(() => area.set({ [LEDGER]: [...this.tabs].flatMap((t) => (t.id === undefined ? [] : [t.id])) }));
    this.saves = next.catch(() => undefined);
    return next;
  }
}
