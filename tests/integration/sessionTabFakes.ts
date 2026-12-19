/**
 * Fake tab layer and local storage area for session-tab tests (#66).
 * Synthetic only: no browser, no network.
 */
import type { SessionTabServiceDeps } from '../../src/research/loop/sessionTabs';
import type { TabInfo } from '../../src/shared/types/results';

export class FakeTabs {
  private next = 1;
  readonly tabs = new Map<number, string>();
  readonly ops: string[] = [];
  /** URLs passed to open(), in order. */
  readonly opened: string[] = [];

  /** A tab the user opened themselves. */
  userOpen(url: string): number {
    const id = this.next++;
    this.tabs.set(id, url);
    return id;
  }
  /** A browser restart: every tab comes back with a new id. */
  restart(): void {
    const urls = [...this.tabs.values()];
    this.tabs.clear();
    this.next += 100;
    for (const u of urls) this.tabs.set(this.next++, u);
  }
  private info(id: number): TabInfo {
    const url = this.tabs.get(id);
    if (url === undefined) throw new Error('TAB_NOT_FOUND');
    return { id, windowId: 1, url, title: '', active: false, status: 'complete', agentControlled: false };
  }
  port(): SessionTabServiceDeps['tabs'] {
    return {
      get: async (id) => this.info(id),
      list: async () => [...this.tabs.keys()].map((id) => this.info(id)),
      open: async (url, active) => {
        const id = this.next++;
        this.ops.push(`open:${active ? 'active' : 'background'}`);
        this.opened.push(url);
        this.tabs.set(id, url);
        return this.info(id);
      },
      close: async (id) => {
        this.ops.push(`close:${id}`);
        this.tabs.delete(id);
      },
      activate: async (id) => {
        this.ops.push(`activate:${id}`);
        return this.info(id);
      },
    };
  }
}

export class MemoryArea {
  data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
}
