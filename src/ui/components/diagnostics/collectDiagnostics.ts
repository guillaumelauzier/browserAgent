/**
 * Gathers the read-only facts for the diagnostics page. Local reads only
 * (extension messages, chrome.permissions, storage estimates and pure guard
 * self-tests), except the Google tokeninfo check, which runs only when
 * `verifyGoogle` is true (the owner clicked "Run checks").
 */
import { assertCrmApiUrl, assertNotAutomatedOnManualOnly } from '../../../crm/guard';
import { buildInfo } from '../../../shared/buildInfo';
import { validateSchema } from '../../../crm/schema';
import { GOOGLE_API_ORIGINS, SCOPES, type GoogleAuthStatus } from '../../../integrations/google-sheets/GoogleAuth';
import { hostPermissions } from '../../../security/permissions/HostPermissionManager';
import { request } from '../../api/client';
import { hasGooglePermissions } from '../../api/googlePermissions';
import type { BuildFacts, DiagnosticFacts } from './diagnosticsModel';

const throws = (fn: () => void) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

/** Self-tests of the built-in guards with synthetic URLs: they must refuse LinkedIn and any non-Sheets host. */
export function guardSelfTest(): { linkedinManualOnly: boolean; crmEndpointGuard: boolean } {
  const linkedin = 'https://www.linkedin.com/in/synthetic-example';
  return {
    linkedinManualOnly: (['navigate', 'read', 'extract', 'click', 'fetch'] as const).every((op) => throws(() => assertNotAutomatedOnManualOnly(op, linkedin))),
    crmEndpointGuard: throws(() => assertCrmApiUrl('https://example.invalid/v4/spreadsheets')) && throws(() => assertCrmApiUrl(linkedin)) && !throws(() => assertCrmApiUrl('https://sheets.googleapis.com/v4/spreadsheets')),
  };
}

/**
 * Build identity. PLACEHOLDER: src/shared/buildInfo.ts (commit and build
 * date) is added by a separate PR and was not on main when this was written;
 * until it lands only the manifest version is known.
 */
export function buildFacts(): BuildFacts {
  const version = buildInfo.version !== 'unknown' ? buildInfo.version : chrome.runtime.getManifest().version;
  if (buildInfo.commit === 'unknown') return { version, placeholder: true };
  return { version, commit: buildInfo.commit, ...(buildInfo.buildDate !== 'unknown' && { builtAt: buildInfo.buildDate }) };
}

/**
 * The Google facts kept for diagnostics: an allow-list. The connected
 * account's e-mail is never copied, only whether the account is known.
 */
export function googleFacts(status: GoogleAuthStatus): Exclude<DiagnosticFacts['google'], { error: true }> {
  return { method: status.method, configured: status.configured, connected: status.connected, grantedScopeCount: status.scopes.length, ...(status.account && { accountKnown: status.account.known }) };
}

const settle = async <T, E>(p: Promise<T>, onError: E): Promise<T | E> => {
  try {
    return await p;
  } catch {
    return onError;
  }
};

export async function collectDiagnostics(verifyGoogle: boolean): Promise<DiagnosticFacts> {
  const err = { error: true as const };
  const [status, perms, googleAccess, crm, provider, settings, localBytes, estimate] = await Promise.all([
    settle(request({ type: 'googleStatus' }), null),
    settle(hostPermissions().listGranted(), null),
    settle(hasGooglePermissions(), null),
    settle(request({ type: 'crmView' }), null),
    settle(request({ type: 'getProvider' }), null),
    settle(request({ type: 'getSettings' }), null),
    settle(chrome.storage.local.getBytesInUse(null), undefined),
    settle(navigator.storage.estimate(), undefined),
  ]);

  let verification: DiagnosticFacts['verification'];
  if (verifyGoogle && status?.connected) {
    try {
      const v = await request({ type: 'googleVerify' });
      verification = { missingCount: v.missing.length, excessCount: v.excessCount, sheetsGranted: v.granted.includes(SCOPES.sheets) };
    } catch (e) {
      const kind = (e as { details?: { kind?: unknown } }).details?.kind;
      verification = { errorKind: typeof kind === 'string' ? kind : 'other' };
    }
  }

  const origins = perms ?? [];
  const google = new Set(GOOGLE_API_ORIGINS);
  return {
    build: buildFacts(),
    google: status ? googleFacts(status) : err,
    ...(verification && { verification }),
    permissions: perms && googleAccess !== null ? { google: googleAccess, allSites: origins.includes('<all_urls>'), siteCount: origins.filter((o) => o !== '<all_urls>' && !google.has(o)).length } : err,
    crm: crm ? { sheetConfigured: !!crm.config.sheet, ...(crm.config.sheet && { sheetTitle: crm.config.sheet.sheetTitle }), mappingProblems: validateSchema(crm.config.schema).length, jobs: crm.jobs.map((j) => j.status), ...(crm.account && { accountBinding: crm.account.status }) } : err,
    provider: provider ? { configured: provider.configured, hasApiKey: provider.hasApiKey, localOnly: provider.localOnly === true } : err,
    storage: {
      ...(typeof localBytes === 'number' && { localBytes }),
      ...(estimate?.usage !== undefined && { usageBytes: estimate.usage }),
      ...(estimate?.quota !== undefined && { quotaBytes: estimate.quota }),
    },
    guards: { ...guardSelfTest(), externalModelText: settings?.privacy.allowExternalModelText === true, externalModelScreenshots: settings?.privacy.allowExternalModelScreenshots === true },
  };
}
