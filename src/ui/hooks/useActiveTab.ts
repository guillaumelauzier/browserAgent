import { useCallback, useEffect, useMemo, useState } from 'react';
import { originPermissionPattern, isRestrictedUrl, originOf } from '../../shared/util/url';

export interface ActiveTabState {
  tab: chrome.tabs.Tab | null;
  origin: string | undefined;
  restricted: boolean;
  /** Whether the extension holds host permission for the tab's origin. */
  hasAccess: boolean;
  refresh: () => void;
  requestAccess: (scope: 'site' | 'all') => Promise<boolean>;
}

/** Tracks the active tab of the side panel's window and our host access to it. */
export function useActiveTab(): ActiveTabState {
  const [tab, setTab] = useState<chrome.tabs.Tab | null>(null);
  const [hasAccess, setHasAccess] = useState(false);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const win = await chrome.windows.getCurrent();
      const [t] = await chrome.tabs.query({ active: true, windowId: win.id });
      if (cancelled) return;
      setTab(t ?? null);
      const pattern = t?.url ? originPermissionPattern(t.url) : null;
      setHasAccess(pattern ? await chrome.permissions.contains({ origins: [pattern] }) : false);
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [tick]);

  useEffect(() => {
    const onActivated = () => refresh();
    const onUpdated = (_id: number, info: chrome.tabs.OnUpdatedInfo) => {
      if (info.url || info.status === 'complete' || info.title) refresh();
    };
    const onPerms = () => refresh();
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.permissions.onAdded.addListener(onPerms);
    chrome.permissions.onRemoved.addListener(onPerms);
    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.permissions.onAdded.removeListener(onPerms);
      chrome.permissions.onRemoved.removeListener(onPerms);
    };
  }, [refresh]);

  const requestAccess = useCallback(
    async (scope: 'site' | 'all') => {
      const pattern = tab?.url ? originPermissionPattern(tab.url) : null;
      // <all_urls> (not just http/https patterns) is what captureVisibleTab requires for screenshots.
      const origins = scope === 'all' ? ['<all_urls>'] : pattern ? [pattern] : [];
      if (!origins.length) return false;
      // Must run synchronously inside the click handler's user gesture.
      const granted = await chrome.permissions.request({ origins });
      refresh();
      return granted;
    },
    [tab, refresh],
  );

  return useMemo(
    () => ({ tab, origin: originOf(tab?.url), restricted: isRestrictedUrl(tab?.url), hasAccess, refresh, requestAccess }),
    [tab, hasAccess, refresh, requestAccess],
  );
}
