import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ALL_SITES_PATTERN,
  ChromeHostPermissionManager,
  sitePermissionPattern,
  type PermissionsApi,
} from '../../src/security/permissions/HostPermissionManager';

/** In-memory chrome.permissions with a set of granted host patterns. */
function fakeApi(granted: string[] = [], answer = true) {
  const origins = new Set(granted);
  const api = {
    contains: vi.fn(async (p: chrome.permissions.Permissions) => (p.origins ?? []).every((o) => origins.has(o))),
    request: vi.fn(async (p: chrome.permissions.Permissions) => {
      if (answer) for (const o of p.origins ?? []) origins.add(o);
      return answer;
    }),
    remove: vi.fn(async (p: chrome.permissions.Permissions) => {
      for (const o of p.origins ?? []) origins.delete(o);
      return true;
    }),
    getAll: vi.fn(async () => ({ origins: [...origins] })),
  };
  return { api, origins, manager: new ChromeHostPermissionManager(api as unknown as PermissionsApi) };
}

describe('sitePermissionPattern', () => {
  it.each([
    ['https://www.example.com/path?q=1', 'https://www.example.com/*'],
    ['http://localhost:8080/x', 'http://localhost/*'],
    ['https://example.org/*', 'https://example.org/*'],
  ])('%s → %s', (url, pattern) => {
    expect(sitePermissionPattern(url)).toBe(pattern);
  });

  it.each(['chrome://settings', 'chrome-extension://abc/page.html', 'file:///tmp/x', 'javascript:alert(1)', 'https://chromewebstore.google.com/detail/x', 'not a url', ''])(
    'refuses %s',
    (url) => {
      expect(sitePermissionPattern(url)).toBeNull();
    },
  );
});

describe('ChromeHostPermissionManager', () => {
  it('checks access for the site of a URL', async () => {
    const { manager, api } = fakeApi(['https://example.com/*']);
    expect(await manager.has('https://example.com/a/b')).toBe(true);
    expect(await manager.has('https://other.example/')).toBe(false);
    expect(api.contains).toHaveBeenLastCalledWith({ origins: ['https://other.example/*'] });
  });

  it('reports no access for restricted pages without asking Chrome', async () => {
    const { manager, api } = fakeApi([ALL_SITES_PATTERN]);
    expect(await manager.has('chrome://extensions')).toBe(false);
    expect(api.contains).not.toHaveBeenCalled();
  });

  it('requests the site pattern synchronously, inside the user gesture', async () => {
    const { manager, api, origins } = fakeApi();
    const pending = manager.request('https://example.com/page');
    // No await yet: chrome.permissions.request must already have been called.
    expect(api.request).toHaveBeenCalledWith({ origins: ['https://example.com/*'] });
    expect(await pending).toBe(true);
    expect(origins.has('https://example.com/*')).toBe(true);
  });

  it('never prompts for restricted or non-http(s) pages', async () => {
    const { manager, api } = fakeApi();
    for (const url of ['chrome://settings', 'https://chrome.google.com/webstore/x', 'file:///etc/hosts', 'data:text/html,x']) {
      expect(await manager.request(url)).toBe(false);
    }
    expect(api.request).not.toHaveBeenCalled();
  });

  it('returns false when the user declines', async () => {
    const { manager, origins } = fakeApi([], false);
    expect(await manager.request('https://example.com/')).toBe(false);
    expect(origins.size).toBe(0);
  });

  it('requests all sites synchronously', async () => {
    const { manager, api } = fakeApi();
    const pending = manager.requestAllSites();
    expect(api.request).toHaveBeenCalledWith({ origins: [ALL_SITES_PATTERN] });
    expect(await pending).toBe(true);
  });

  it('lists granted patterns and revokes only granted ones', async () => {
    const { manager, api } = fakeApi(['https://example.com/*', ALL_SITES_PATTERN]);
    expect(await manager.listGranted()).toEqual(['https://example.com/*', ALL_SITES_PATTERN]);
    expect(await manager.revoke('https://not-granted.example/*')).toBe(false);
    expect(api.remove).not.toHaveBeenCalled();
    expect(await manager.revoke(ALL_SITES_PATTERN)).toBe(true);
    expect(await manager.listGranted()).toEqual(['https://example.com/*']);
  });

  it('treats a missing origins list as none granted', async () => {
    const { manager, api } = fakeApi();
    api.getAll.mockResolvedValueOnce({} as { origins: string[] });
    expect(await manager.listGranted()).toEqual([]);
  });
});

describe('side panel site access goes through the manager', () => {
  it.each(['src/ui/hooks/useActiveTab.ts', 'src/ui/components/AccessBanner.tsx', 'src/ui/pages/SettingsPage.tsx'])('%s', (file) => {
    const source = readFileSync(resolve(import.meta.dirname, '../..', file), 'utf8');
    expect(source).toContain('hostPermissions()');
    expect(source).not.toMatch(/chrome\.permissions\.(request|contains|remove|getAll)\b/);
  });
});
