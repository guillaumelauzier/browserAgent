import type { BrowserAction } from '../../shared/types/actions';
import type { ActionResult, TabInfo } from '../../shared/types/results';

/**
 * Post-navigation document synchronization (#279).
 *
 * An action on a page can start a navigation: a link click, Enter in a search
 * field, a select that submits its form. The content script reports that as soon as the old
 * document starts unloading ("page started navigating"), before the browser has
 * committed the new document. Until it commits, the browser's tab record keeps the
 * old address and title, often with status `complete`. The old document can also still
 * answer a page read. A step that reads "the resulting page" right after the
 * click could therefore report the page the task just left.
 *
 * `settleNavigation` waits, on the task's own tab, until the navigation is
 * settled: the new document committed and finished loading, or an in-page (SPA)
 * address change. The wait is bounded; an unfinished navigation is reported as
 * such and never as the new page.
 */

/** Actions on a page that can start a navigation of the tab they act in. */
export const NAVIGATING_ACTIONS: ReadonlySet<BrowserAction['type']> = new Set(['click', 'clickAt', 'type', 'pressKey', 'select', 'check']);

/** Longest wait for a started navigation to commit and load. */
export const NAVIGATION_SETTLE_MS = 15_000;
/** A navigation reported by the page but never seen by the browser within this long was cancelled (or was a download). */
export const NAVIGATION_START_GRACE_MS = 1_500;
export const NAVIGATION_POLL_MS = 100;

export type NavigationSignal = 'document' | 'address';

/**
 * What the action's evidence says about navigation: a new document is coming
 * (`document`), the address changed in place (`address`, an SPA), or nothing.
 * Only the main document counts: an embedded frame's navigation does not
 * change the tab's page.
 */
export function navigationSignalOf(action: BrowserAction, result: ActionResult): NavigationSignal | undefined {
  if (!result.success || !NAVIGATING_ACTIONS.has(action.type)) return undefined;
  const evidence = result.verification.evidence ?? [];
  if (evidence.some((e) => /^page started navigating\b|^page navigated to\b/.test(e))) return 'document';
  if (evidence.some((e) => /^URL changed to\b/.test(e))) return 'address';
  return undefined;
}

export type NavigationOutcome =
  /** A new document committed and finished loading. */
  | { kind: 'committed'; tab: TabInfo; waitedMs: number }
  /** The address changed without a new document (history API); the tab is loaded. */
  | { kind: 'spa'; tab: TabInfo; waitedMs: number }
  /** The page reported a navigation the browser never started (cancelled, a download): the tab still shows the same page. */
  | { kind: 'none'; tab: TabInfo; waitedMs: number }
  /** Still loading (or never confirmed) when the wait ended. */
  | { kind: 'timeout'; tab: TabInfo | undefined; waitedMs: number }
  /** The tab was closed. */
  | { kind: 'closed'; waitedMs: number };

export interface SettleDeps {
  getTab: (tabId: number) => Promise<TabInfo | undefined>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/**
 * Waits until the navigation the action started is settled on `tabId` (see
 * the module comment). `before` is the tab's address when the action started.
 */
export async function settleNavigation(
  deps: SettleDeps,
  tabId: number,
  before: { url: string | undefined; title?: string | undefined },
  signal: NavigationSignal,
  opts: { timeoutMs?: number; graceMs?: number; pollMs?: number } = {},
): Promise<NavigationOutcome> {
  const timeoutMs = opts.timeoutMs ?? NAVIGATION_SETTLE_MS;
  const graceMs = opts.graceMs ?? NAVIGATION_START_GRACE_MS;
  const pollMs = opts.pollMs ?? NAVIGATION_POLL_MS;
  const t0 = deps.now();
  let seenLoading = false;
  let last: TabInfo | undefined;
  for (;;) {
    const waitedMs = Math.max(0, deps.now() - t0);
    const tab = await deps.getTab(tabId).catch(() => undefined);
    if (!tab) return { kind: 'closed', waitedMs };
    last = tab;
    if (tab.status === 'loading') seenLoading = true;
    else if (tab.status === 'complete') {
      const moved = !!before.url && !sameAddress(tab.url, before.url);
      // A document navigation is settled once the browser has loaded the new document. A new address alone is not
      // enough: the tab record can show it while the old document (and its title) is still there. So: the load was
      // seen, or the address and the title are both new, or the address is new and has stayed so past the grace period
      // (a fast load between two polls, to a page titled like the one left).
      const retitled = !!tab.title && tab.title !== tab.url && tab.title !== before.title;
      if (signal === 'document' && (seenLoading || (moved && (retitled || waitedMs >= graceMs)))) return { kind: 'committed', tab, waitedMs };
      if (signal === 'address') {
        if (seenLoading) return { kind: 'committed', tab, waitedMs };
        if (moved) return { kind: 'spa', tab, waitedMs };
      }
      if (!moved && waitedMs >= graceMs) return { kind: 'none', tab, waitedMs };
    }
    if (waitedMs >= timeoutMs) return { kind: 'timeout', tab: last, waitedMs };
    await deps.sleep(pollMs);
  }
}

/** Same address, ignoring only a trailing fragment-less slash difference. */
export function sameAddress(a: string, b: string): boolean {
  const norm = (u: string) => u.replace(/\/$/, '');
  return norm(a) === norm(b);
}
