import { isRestrictedUrl, originPermissionPattern } from '../../shared/util/url';

/** Match pattern for every site; captureVisibleTab needs it for screenshots. */
export const ALL_SITES_PATTERN = '<all_urls>';

/**
 * Per-site host access for the side panel (#137). The single place the side
 * panel checks, requests, lists and revokes site access, so every request is
 * validated the same way:
 *  - only http(s) origins become a pattern ("https://example.com/*");
 *  - pages Chrome forbids extensions to script (chrome://, the Web Store, ...)
 *    are never requested, so no prompt is shown for them;
 *  - revoke only removes a pattern that is currently granted.
 *
 * `request*()` must be called from an extension page in response to a user
 * gesture (the side panel), never from the service worker. They call
 * chrome.permissions synchronously, before any await, so the gesture holds.
 *
 * Provider and research API origins (their own pattern rules) and the
 * `identity` permission for Google are requested by their settings screens.
 */
export interface HostPermissionManager {
  /** Whether access to the site of `url` is held. False for restricted or non-http(s) URLs. */
  has(url: string): Promise<boolean>;
  /** Asks for access to the site of `url` (or of a granted-style pattern). False without a prompt when invalid or restricted. */
  request(url: string): Promise<boolean>;
  /** Asks for access to every site. */
  requestAllSites(): Promise<boolean>;
  /** Host patterns currently granted. */
  listGranted(): Promise<string[]>;
  /** Removes a pattern exactly as listed by `listGranted()`. False if it is not granted. */
  revoke(pattern: string): Promise<boolean>;
}

/** The subset of chrome.permissions the manager uses; injectable for tests. */
export type PermissionsApi = Pick<typeof chrome.permissions, 'contains' | 'request' | 'remove' | 'getAll'>;

/** The site pattern for `url`, or null when it must not be requested. */
export function sitePermissionPattern(url: string): string | null {
  if (isRestrictedUrl(url)) return null;
  return originPermissionPattern(url);
}

export class ChromeHostPermissionManager implements HostPermissionManager {
  constructor(private readonly api: PermissionsApi = chrome.permissions) {}

  has(url: string): Promise<boolean> {
    const pattern = sitePermissionPattern(url);
    if (!pattern) return Promise.resolve(false);
    return this.api.contains({ origins: [pattern] });
  }

  request(url: string): Promise<boolean> {
    const pattern = sitePermissionPattern(url);
    if (!pattern) return Promise.resolve(false);
    return this.api.request({ origins: [pattern] });
  }

  requestAllSites(): Promise<boolean> {
    return this.api.request({ origins: [ALL_SITES_PATTERN] });
  }

  async listGranted(): Promise<string[]> {
    const all = await this.api.getAll();
    return all.origins ?? [];
  }

  async revoke(pattern: string): Promise<boolean> {
    if (!(await this.listGranted()).includes(pattern)) return false;
    return this.api.remove({ origins: [pattern] });
  }
}

let shared: HostPermissionManager | undefined;

/** The side panel's manager over chrome.permissions (created on first use). */
export function hostPermissions(): HostPermissionManager {
  return (shared ??= new ChromeHostPermissionManager());
}
