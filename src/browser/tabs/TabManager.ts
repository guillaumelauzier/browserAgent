import { AgentError, type TabInfo } from '../../shared/types/results';

/** Subset of chrome.tabs used by the browser layer (injectable for tests). */
export interface TabsApi {
  get(tabId: number): Promise<chrome.tabs.Tab>;
  query(q: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]>;
  create(p: chrome.tabs.CreateProperties): Promise<chrome.tabs.Tab>;
  update(tabId: number, p: chrome.tabs.UpdateProperties): Promise<chrome.tabs.Tab | undefined>;
  remove(tabId: number): Promise<void>;
  goBack(tabId: number): Promise<void>;
  goForward(tabId: number): Promise<void>;
  reload(tabId: number, options?: { bypassCache?: boolean }): Promise<void>;
  onUpdated: {
    addListener(cb: (tabId: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void): void;
    removeListener(cb: (tabId: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void): void;
  };
}

export interface SessionArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface TabsPort {
  get(tabId: number): Promise<TabInfo>;
  getActive(): Promise<TabInfo | null>;
  list(): Promise<TabInfo[]>;
  /** `makeWorking: false` opens a tab without making it the agent's working tab (research loop tabs). */
  open(url: string, active: boolean, opts?: { makeWorking?: boolean }): Promise<TabInfo>;
  close(tabId: number): Promise<void>;
  activate(tabId: number): Promise<TabInfo>;
  /** Tab the agent is currently operating, if any. */
  getWorkingTabId(): Promise<number | undefined>;
  setWorkingTab(tabId: number): Promise<void>;
}

const SESSION_KEY = 'bia.tabs';

/**
 * Tab bookkeeping. Agent-controlled tab ids are kept in chrome.storage.session
 * so they survive service-worker restarts (but not browser restarts, where tab
 * ids change anyway).
 */
export class TabManager implements TabsPort {
  private state: { working?: number; controlled: number[] } | null = null;

  constructor(
    private readonly tabs: TabsApi,
    private readonly session: SessionArea,
  ) {}

  private async load(): Promise<{ working?: number; controlled: number[] }> {
    if (!this.state) {
      const raw = (await this.session.get(SESSION_KEY))[SESSION_KEY] as { working?: number; controlled: number[] } | undefined;
      this.state = raw ?? { controlled: [] };
    }
    return this.state;
  }

  private async save(): Promise<void> {
    if (this.state) await this.session.set({ [SESSION_KEY]: this.state });
  }

  toInfo(t: chrome.tabs.Tab, controlled: number[]): TabInfo {
    if (t.id === undefined) throw new AgentError('TAB_NOT_FOUND', 'Tab has no id.');
    return {
      id: t.id,
      windowId: t.windowId,
      url: t.url ?? t.pendingUrl ?? '',
      title: t.title ?? '',
      active: t.active,
      status: (t.status as TabInfo['status']) ?? 'complete',
      agentControlled: controlled.includes(t.id),
      ...(typeof t.groupId === 'number' && t.groupId >= 0 && { groupId: t.groupId }),
    };
  }

  async get(tabId: number): Promise<TabInfo> {
    const st = await this.load();
    try {
      return this.toInfo(await this.tabs.get(tabId), st.controlled);
    } catch {
      throw new AgentError('TAB_NOT_FOUND', `Tab ${tabId} does not exist (it may have been closed).`);
    }
  }

  async getActive(): Promise<TabInfo | null> {
    const st = await this.load();
    const [t] = await this.tabs.query({ active: true, lastFocusedWindow: true });
    return t?.id !== undefined ? this.toInfo(t, st.controlled) : null;
  }

  async list(): Promise<TabInfo[]> {
    const st = await this.load();
    const all = await this.tabs.query({});
    return all.filter((t) => t.id !== undefined).map((t) => this.toInfo(t, st.controlled));
  }

  async open(url: string, active: boolean, opts: { makeWorking?: boolean } = {}): Promise<TabInfo> {
    const st = await this.load();
    const t = await this.tabs.create({ url, active });
    if (t.id === undefined) throw new AgentError('INTERNAL', 'Created tab has no id.');
    st.controlled = [...new Set([...st.controlled, t.id])];
    if (opts.makeWorking !== false) st.working = t.id;
    await this.save();
    return this.toInfo(t, st.controlled);
  }

  async close(tabId: number): Promise<void> {
    const st = await this.load();
    await this.get(tabId); // throws TAB_NOT_FOUND
    await this.tabs.remove(tabId);
    st.controlled = st.controlled.filter((id) => id !== tabId);
    if (st.working === tabId) delete st.working;
    await this.save();
  }

  async activate(tabId: number): Promise<TabInfo> {
    await this.get(tabId);
    const t = await this.tabs.update(tabId, { active: true });
    await this.setWorkingTab(tabId);
    const st = await this.load();
    return t ? this.toInfo(t, st.controlled) : this.get(tabId);
  }

  async getWorkingTabId(): Promise<number | undefined> {
    const st = await this.load();
    if (st.working === undefined) return undefined;
    try {
      await this.tabs.get(st.working);
      return st.working;
    } catch {
      delete st.working;
      await this.save();
      return undefined;
    }
  }

  async setWorkingTab(tabId: number): Promise<void> {
    const st = await this.load();
    st.working = tabId;
    await this.save();
  }

  /** Forget a tab that Chrome reports as removed. */
  async forget(tabId: number): Promise<void> {
    const st = await this.load();
    st.controlled = st.controlled.filter((id) => id !== tabId);
    if (st.working === tabId) delete st.working;
    await this.save();
  }
}
