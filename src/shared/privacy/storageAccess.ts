/**
 * Restricts extension storage to trusted contexts (#44): extension pages and
 * the service worker, never content scripts running inside web pages. The
 * extension's content scripts do not use chrome.storage; this makes that a
 * browser-enforced boundary where Chrome supports it.
 *
 * Chrome restricts `storage.session` to trusted contexts by default and, in
 * some versions, refuses `setAccessLevel` on `storage.local`. Both calls are
 * therefore best effort: a refusal is reported, never thrown. chrome.storage.sync
 * is never used (a unit test scans the source for it).
 */
export interface AccessLevelArea {
  setAccessLevel?: (opts: { accessLevel: 'TRUSTED_CONTEXTS' }) => Promise<void> | void;
}

export interface StorageAccessResult {
  area: 'local' | 'session';
  restricted: boolean;
  reason?: string;
}

export async function restrictStorageToTrustedContexts(areas: { local?: AccessLevelArea; session?: AccessLevelArea }): Promise<StorageAccessResult[]> {
  const out: StorageAccessResult[] = [];
  for (const name of ['local', 'session'] as const) {
    const area = areas[name];
    if (!area?.setAccessLevel) {
      out.push({ area: name, restricted: false, reason: 'setAccessLevel is not available' });
      continue;
    }
    try {
      await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      out.push({ area: name, restricted: true });
    } catch (e) {
      out.push({ area: name, restricted: false, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}
