import { GOOGLE_API_ORIGINS } from '../../integrations/google-sheets/GoogleAuth';

const E2E = import.meta.env.MODE === 'e2e';

/** Asks Chrome for Google sign-in and API access. Must run synchronously inside a click. */
export function requestGooglePermissions(): Promise<boolean> {
  if (E2E) return Promise.resolve(true);
  return chrome.permissions.request({ permissions: ['identity'], origins: GOOGLE_API_ORIGINS });
}

/** Whether Chrome already holds Google sign-in and API access (read-only check, no prompt). */
export function hasGooglePermissions(): Promise<boolean> {
  if (E2E) return Promise.resolve(true);
  return chrome.permissions.contains({ permissions: ['identity'], origins: GOOGLE_API_ORIGINS }).catch(() => false);
}
