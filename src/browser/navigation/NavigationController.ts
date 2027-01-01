import { AgentError, type TabInfo } from '../../shared/types/results';
import type { TabManager, TabsApi } from '../tabs/TabManager';

export interface NavigationPort {
  navigate(tabId: number, url: string, timeoutMs: number): Promise<TabInfo>;
  back(tabId: number, timeoutMs: number): Promise<TabInfo>;
  forward(tabId: number, timeoutMs: number): Promise<TabInfo>;
  reload(tabId: number, timeoutMs: number, bypassCache?: boolean): Promise<TabInfo>;
  waitForLoad(tabId: number, timeoutMs: number): Promise<TabInfo>;
}

/**
 * Navigation with completion detection. A navigation is complete when the tab
 * reports status "complete" after either a "loading" transition or a URL change
 * (same-document navigations never enter "loading").
 */
/**
 * Runs `history.go(delta)` inside the page. Preferred over chrome.tabs.goBack,
 * which follows Chrome's history-manipulation intervention and skips entries
 * of pages that never received real user activation — i.e. every page an
 * agent drives — so it can jump several pages back.
 * Returns false when the page cannot be scripted (no permission, restricted).
 */
export type HistoryNavigator = (tabId: number, delta: 1 | -1) => Promise<boolean>;

export const chromeHistoryNavigator: HistoryNavigator = async (tabId, delta) => {
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: (d: number) => history.go(d), args: [delta] });
    return true;
  } catch {
    return false;
  }
};

/** How long to wait for a navigation to *start* before reporting that nothing happened. */
const START_TIMEOUT_MS = 4_000;

export class NavigationController implements NavigationPort {
  constructor(
    private readonly tabs: TabsApi,
    private readonly tabManager: TabManager,
    private readonly historyNav?: HistoryNavigator,
  ) {}

  navigate(tabId: number, url: string, timeoutMs: number): Promise<TabInfo> {
    return this.run(tabId, timeoutMs, () => this.tabs.update(tabId, { url }).then(() => undefined));
  }

  back(tabId: number, timeoutMs: number): Promise<TabInfo> {
    return this.run(tabId, timeoutMs, () => this.history(tabId, -1));
  }

  forward(tabId: number, timeoutMs: number): Promise<TabInfo> {
    return this.run(tabId, timeoutMs, () => this.history(tabId, 1));
  }

  private async history(tabId: number, delta: 1 | -1): Promise<void> {
    if (this.historyNav && (await this.historyNav(tabId, delta))) return;
    await (delta < 0 ? this.tabs.goBack(tabId) : this.tabs.goForward(tabId));
  }

  reload(tabId: number, timeoutMs: number, bypassCache = false): Promise<TabInfo> {
    return this.run(tabId, timeoutMs, () => (bypassCache ? this.tabs.reload(tabId, { bypassCache }) : this.tabs.reload(tabId)), true);
  }

  /** Waits until the tab is no longer loading. */
  async waitForLoad(tabId: number, timeoutMs: number): Promise<TabInfo> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const t = await this.tabManager.get(tabId);
      if (t.status === 'complete') return t;
      if (Date.now() > deadline) throw new AgentError('TIMEOUT', `Tab ${tabId} still loading after ${timeoutMs} ms.`, true, { url: t.url });
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private async run(tabId: number, timeoutMs: number, trigger: () => Promise<void>, requireLoading = false): Promise<TabInfo> {
    const before = await this.tabManager.get(tabId);
    let sawLoading = false;
    let lastUrl = before.url;
    let errorText: string | undefined;
    const listener = (id: number, info: chrome.tabs.OnUpdatedInfo) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.url) lastUrl = info.url;
    };
    this.tabs.onUpdated.addListener(listener);
    try {
      try {
        await trigger();
      } catch (err) {
        errorText = err instanceof Error ? err.message : String(err);
        throw new AgentError('NAVIGATION_FAILED', errorText, false);
      }
      const started = Date.now();
      const deadline = started + timeoutMs;
      const startDeadline = started + Math.min(START_TIMEOUT_MS, timeoutMs);
      for (;;) {
        const t = await this.tabManager.get(tabId);
        const urlChanged = t.url !== before.url || lastUrl !== before.url;
        if (t.status === 'complete' && (sawLoading || (!requireLoading && urlChanged))) return t;
        const notStarted = !sawLoading && !urlChanged && t.status === 'complete';
        // Classify both deadlines from one observation; a clock tick between
        // checks must not turn a navigation that never started into a load timeout.
        const now = Date.now();
        if (notStarted && now >= startDeadline) {
          throw new AgentError('NAVIGATION_FAILED', 'Navigation did not start (no history entry, or it was blocked).', false, { url: t.url });
        }
        if (now >= deadline) {
          throw new AgentError('TIMEOUT', `Page did not finish loading within ${timeoutMs} ms.`, true, { url: t.url });
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      this.tabs.onUpdated.removeListener(listener);
    }
  }
}
