import { useCallback, useEffect, useMemo, useState } from 'react';
import { isRestrictedUrl, originOf } from '../../shared/util/url';
import { hostPermissions } from '../../security/permissions/HostPermissionManager';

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
      setHasAccess(t?.url ? await hostPermissions().has(t.url) : false);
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
      // <all_urls> (not just http/https patterns) is what captureVisibleTab requires for screenshots.
      // Both calls reach chrome.permissions synchronously, inside the click handler's user gesture.
      const url = tab?.url;
      if (scope === 'site' && !url) return false;
      const granted = await (scope === 'all' || !url ? hostPermissions().requestAllSites() : hostPermissions().request(url));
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
