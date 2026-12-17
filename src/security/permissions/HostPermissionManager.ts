import { originPermissionPattern } from '../../shared/util/url';

/**
 * Wraps chrome.permissions for per-origin host access.
 *
 * `request()` must be called from an extension page in response to a user
 * gesture (the side panel), never from the service worker.
 */
export interface HostPermissionManager {
  has(url: string): Promise<boolean>;
  request(url: string): Promise<boolean>;
  remove(url: string): Promise<boolean>;
  listGranted(): Promise<string[]>;
}

export class ChromeHostPermissionManager implements HostPermissionManager {
  async has(url: string): Promise<boolean> {
    const pattern = originPermissionPattern(url);
    if (!pattern) return false;
    return chrome.permissions.contains({ origins: [pattern] });
  }

  async request(url: string): Promise<boolean> {
    const pattern = originPermissionPattern(url);
    if (!pattern) return false;
    return chrome.permissions.request({ origins: [pattern] });
  }

  async remove(url: string): Promise<boolean> {
    const pattern = originPermissionPattern(url);
    if (!pattern) return false;
    return chrome.permissions.remove({ origins: [pattern] });
  }

  async listGranted(): Promise<string[]> {
    const all = await chrome.permissions.getAll();
    return all.origins ?? [];
  }
}
