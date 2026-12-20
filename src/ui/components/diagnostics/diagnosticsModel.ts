/**
 * Integration readiness diagnostics (Session 03 item 17, #76, #70): a pure
 * model. `buildDiagnostics` turns read-only facts into a checklist;
 * `redactedReport` turns the checklist into plain text the owner can paste
 * into an issue. The report is built only from fixed strings, enums and
 * numbers (never from titles, URLs, IDs, e-mail addresses, tokens or contact
 * data), then scrubbed again as a second line of defence.
 */
import type { AuthMethod } from '../../../integrations/google-sheets/GoogleAuth';
import type { SyncJobStatus } from '../../../crm/sync';
import { redactCrmText } from '../../../crm/redact';

export type CheckStatus = 'ready' | 'needs_action' | 'not_configured' | 'error';

export const STATUS_LABEL: Record<CheckStatus, string> = { ready: 'Ready', needs_action: 'Needs action', not_configured: 'Not configured', error: 'Error' };

export type CheckId = 'build' | 'google' | 'scopes' | 'permissions' | 'crmSheet' | 'crmSync' | 'provider' | 'storage' | 'guards';

export interface DiagnosticItem {
  id: CheckId;
  label: string;
  status: CheckStatus;
  /** Shown on screen only. May name the worksheet title (already shown on the CRM tab); never copied into the report. */
  detail: string;
  /** One-line fix (fixed text). */
  fix: string;
  /** Redacted line for the report: fixed text, enums and numbers only. */
  report: string;
}

/** Build identity. `commit`/`builtAt` come from src/shared/buildInfo.ts once it lands on main. */
export interface BuildFacts {
  version: string;
  commit?: string;
  builtAt?: string;
  /** True while build identity (commit, date) is not compiled into this build. */
  placeholder?: boolean;
}

export interface DiagnosticFacts {
  build: BuildFacts;
  /** `accountKnown`: whether the connected account could be identified (never the address itself). */
  google: { method: AuthMethod | null; configured: boolean; connected: boolean; grantedScopeCount: number; accountKnown?: boolean } | { error: true };
  /** Result of the owner-started tokeninfo check: absent until "Run checks". */
  verification?: { missingCount: number; excessCount: number; sheetsGranted: boolean } | { errorKind: string };
  /** `google`: the optional "identity" permission and Google's API hosts are both held. */
  permissions: { google: boolean; siteCount: number; allSites: boolean } | { error: true };
  crm:
    | {
        sheetConfigured: boolean;
        /** Shown on screen only (the CRM tab shows it too). */
        sheetTitle?: string;
        mappingProblems: number;
        jobs: SyncJobStatus[];
        /** CRM account binding (#5 item 9): `mismatch`/`unbound` mean CRM sync is paused until the owner confirms. */
        accountBinding?: 'bound' | 'mismatch' | 'unbound' | 'none' | 'unknown';
      }
    | { error: true };
  provider: { configured: boolean; hasApiKey: boolean; localOnly: boolean } | { error: true };
  storage: { localBytes?: number; usageBytes?: number; quotaBytes?: number };
  guards: { linkedinManualOnly: boolean; crmEndpointGuard: boolean; externalModelText: boolean; externalModelScreenshots: boolean };
}

const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const isErr = (x: object): x is { error: true } => 'error' in x;
const SAFE_VERSION = /^\d{1,5}(\.\d{1,5}){0,3}$/;
const SAFE_COMMIT = /^[0-9a-f]{7,40}$/i;
const SAFE_DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;

function build(b: BuildFacts): DiagnosticItem {
  const version = SAFE_VERSION.test(b.version) ? b.version : 'unknown';
  const commit = b.commit && SAFE_COMMIT.test(b.commit) ? b.commit.slice(0, 12) : undefined;
  const date = b.builtAt && SAFE_DATE.test(b.builtAt) ? b.builtAt : undefined;
  if (b.placeholder || !commit) {
    return {
      id: 'build',
      label: 'Build identity',
      status: 'needs_action',
      detail: `Version ${version}. Build commit and date are not compiled into this build yet.`,
      fix: 'Rebuild from a git checkout (npm run build, or scripts/update-local.sh), then reload the extension at chrome://extensions.',
      report: `version ${version}; commit and build date not available in this build`,
    };
  }
  return { id: 'build', label: 'Build identity', status: 'ready', detail: `Version ${version}, commit ${commit}${date ? `, built ${date}` : ''}.`, fix: 'Nothing to do.', report: `version ${version}; commit ${commit}${date ? `; built ${date}` : ''}` };
}

function google(f: DiagnosticFacts): DiagnosticItem[] {
  const g = f.google;
  if (isErr(g)) {
    const e = { status: 'error' as const, detail: 'The Google sign-in status could not be read.', fix: 'Reload the extension, then run the checks again.', report: 'status could not be read' };
    return [
      { id: 'google', label: 'Google connection', ...e },
      { id: 'scopes', label: 'Google access scopes', ...e },
    ];
  }
  const method = g.method ?? 'none';
  const conn: DiagnosticItem = !g.configured
    ? { id: 'google', label: 'Google connection', status: 'not_configured', detail: 'No Google sign-in method is set up.', fix: 'Open Settings → Connect Google (setup wizard) and save an OAuth client ID.', report: `method ${method}; not configured` }
    : !g.connected
      ? { id: 'google', label: 'Google connection', status: 'needs_action', detail: 'Sign-in is set up but Google is not connected in this browser session.', fix: 'Open the setup wizard and click Connect Google.', report: `method ${method}; configured; not connected` }
      : g.accountKnown === false
        ? { id: 'google', label: 'Google connection', status: 'ready', detail: `Connected (${method} sign-in); account unknown (the e-mail identity access was not granted).`, fix: 'Optional: disconnect and connect again, and allow the e-mail address on Google’s consent screen to see which account is connected.', report: `method ${method}; connected; account unknown` }
        : { id: 'google', label: 'Google connection', status: 'ready', detail: `Connected (${method} sign-in).`, fix: 'Nothing to do.', report: `method ${method}; connected` };

  let scopes: DiagnosticItem;
  const v = f.verification;
  if (!g.connected) scopes = { id: 'scopes', label: 'Google access scopes', status: g.configured ? 'needs_action' : 'not_configured', detail: 'Not checked: Google is not connected.', fix: 'Connect Google first.', report: 'not checked (not connected)' };
  else if (!v) scopes = { id: 'scopes', label: 'Google access scopes', status: 'needs_action', detail: `${g.grantedScopeCount} scope(s) recorded at sign-in; not yet verified with Google.`, fix: 'Click “Run checks” to verify the granted access with Google (read-only).', report: `${g.grantedScopeCount} scope(s) recorded; not verified` };
  else if ('errorKind' in v) scopes = { id: 'scopes', label: 'Google access scopes', status: 'error', detail: `Verification failed (${safeKind(v.errorKind)}).`, fix: 'Open the setup wizard, reconnect Google and run the check again.', report: `verification failed: ${safeKind(v.errorKind)}` };
  else if (v.missingCount > 0 || !v.sheetsGranted) scopes = { id: 'scopes', label: 'Google access scopes', status: 'needs_action', detail: `Missing ${v.missingCount} required scope(s): spreadsheet access was not granted.`, fix: 'Disconnect, connect again and allow spreadsheet access on Google’s consent screen.', report: `missing ${v.missingCount} required scope(s)` };
  else if (v.excessCount > 0) scopes = { id: 'scopes', label: 'Google access scopes', status: 'needs_action', detail: `Spreadsheet access granted, plus ${v.excessCount} scope(s) this extension never asks for.`, fix: 'Disconnect and reconnect to narrow the access.', report: `required scopes granted; ${v.excessCount} excess scope(s)` };
  else scopes = { id: 'scopes', label: 'Google access scopes', status: 'ready', detail: 'Spreadsheet access verified with Google.', fix: 'Nothing to do.', report: 'required scopes granted; no excess scope' };
  return [conn, scopes];
}

const KINDS = new Set(['not_signed_in', 'auth_revoked', 'scope_insufficient', 'api_disabled', 'quota', 'rate_limit', 'protected_range', 'permission_denied', 'not_found', 'bad_request', 'unavailable', 'other', 'not_configured']);
const safeKind = (k: string) => (KINDS.has(k) ? k : 'other');

function permissions(f: DiagnosticFacts): DiagnosticItem {
  const p = f.permissions;
  if (isErr(p)) return { id: 'permissions', label: 'Optional permissions', status: 'error', detail: 'Chrome permissions could not be read.', fix: 'Reload the extension, then run the checks again.', report: 'could not be read' };
  const sites = p.allSites ? 'all sites' : `${p.siteCount} site(s)`;
  const report = `Google sign-in and API hosts ${p.google ? 'granted' : 'not granted'}; site access: ${sites}`;
  if (p.google) return { id: 'permissions', label: 'Optional permissions', status: 'ready', detail: `Google sign-in and Google API access granted. Site access: ${sites}.`, fix: 'Nothing to do.', report };
  return { id: 'permissions', label: 'Optional permissions', status: 'needs_action', detail: `Google sign-in or Google API access is not granted. Site access: ${sites}.`, fix: 'Open the setup wizard and click “Allow Google access”.', report };
}

const RUNNING: SyncJobStatus[] = ['running', 'ready'];

function crm(f: DiagnosticFacts): DiagnosticItem[] {
  const c = f.crm;
  if (isErr(c)) {
    const e = { status: 'error' as const, detail: 'The CRM state could not be read.', fix: 'Reload the extension; if it persists, open the CRM tab for the error.', report: 'could not be read' };
    return [
      { id: 'crmSheet', label: 'CRM worksheet and mapping', ...e },
      { id: 'crmSync', label: 'CRM sync jobs', ...e },
    ];
  }
  const sheet: DiagnosticItem = !c.sheetConfigured
    ? { id: 'crmSheet', label: 'CRM worksheet and mapping', status: 'not_configured', detail: 'No CRM worksheet is selected.', fix: 'Open the CRM tab, paste the spreadsheet link and click “Use this worksheet”.', report: 'no worksheet selected' }
    : c.mappingProblems > 0
      ? { id: 'crmSheet', label: 'CRM worksheet and mapping', status: 'needs_action', detail: `Worksheet selected${c.sheetTitle ? ` (${c.sheetTitle})` : ''}; the column mapping has ${c.mappingProblems} problem(s).`, fix: 'Open the CRM tab and fix the column mapping.', report: `worksheet selected; ${c.mappingProblems} mapping problem(s)` }
      : { id: 'crmSheet', label: 'CRM worksheet and mapping', status: 'ready', detail: `Worksheet selected${c.sheetTitle ? ` (${c.sheetTitle})` : ''}; mapping valid.`, fix: 'Nothing to do.', report: 'worksheet selected; mapping valid' };
  const count = (st: SyncJobStatus[]) => c.jobs.filter((j) => st.includes(j)).length;
  const running = count(RUNNING);
  const paused = count(['paused']);
  const reconcile = count(['needs_reconciliation']);
  const blocked = count(['blocked']);
  const waiting = count(['awaiting_approval']);
  const report = `${c.jobs.length} job(s): ${running} running, ${paused} paused, ${reconcile} need reconciliation, ${blocked} blocked, ${waiting} awaiting approval`;
  const sync: DiagnosticItem =
    c.accountBinding === 'mismatch' || c.accountBinding === 'unbound'
      ? {
          id: 'crmSync',
          label: 'CRM sync jobs',
          status: 'needs_action',
          detail: c.accountBinding === 'mismatch' ? 'CRM sync is paused: the connected Google account is not the one the CRM is set up for.' : 'CRM sync is paused until you confirm the connected Google account for the CRM.',
          fix: 'Open the CRM tab and confirm the account, or reconnect the original Google account.',
          report: `${report}; account ${c.accountBinding === 'mismatch' ? 'mismatch' : 'unconfirmed'}`,
        }
      : reconcile + blocked > 0
      ? { id: 'crmSync', label: 'CRM sync jobs', status: 'needs_action', detail: `${reconcile} job(s) need reconciliation and ${blocked} are blocked.`, fix: 'Open the CRM tab. “Check the sheet (reconcile)” reads the sheet back before anything is retried; a blocked job shows its reason (Resume once fixed, or Discard and Preview again after a column change).', report }
      : paused > 0
        ? { id: 'crmSync', label: 'CRM sync jobs', status: 'needs_action', detail: `${paused} job(s) paused.`, fix: 'Open the CRM tab and click “Resume” or “Discard” on the paused job.', report }
        : { id: 'crmSync', label: 'CRM sync jobs', status: 'ready', detail: running ? `${running} job(s) running.` : 'No job running, paused or needing reconciliation.', fix: 'Nothing to do.', report };
  return [sheet, sync];
}

function provider(f: DiagnosticFacts): DiagnosticItem {
  const p = f.provider;
  if (isErr(p)) return { id: 'provider', label: 'Model provider', status: 'error', detail: 'The provider settings could not be read.', fix: 'Reload the extension, then run the checks again.', report: 'could not be read' };
  const report = `configured ${p.configured ? 'yes' : 'no'}; API key ${p.hasApiKey ? 'present' : 'absent'}; local-only ${p.localOnly ? 'on' : 'off'}`;
  if (!p.configured) return { id: 'provider', label: 'Model provider', status: 'not_configured', detail: 'No model provider is configured (not needed for the CRM).', fix: 'Settings → Model provider, if you use the agent or research features.', report };
  return { id: 'provider', label: 'Model provider', status: 'ready', detail: `Configured${p.hasApiKey ? ', API key saved' : ''}${p.localOnly ? ', local-only' : ''}.`, fix: 'Nothing to do.', report };
}

function storage(f: DiagnosticFacts): DiagnosticItem {
  const s = f.storage;
  const parts = [s.localBytes !== undefined ? `extension settings ${fmtBytes(s.localBytes)}` : 'extension settings unknown', s.usageBytes !== undefined ? `browser storage ${fmtBytes(s.usageBytes)}${s.quotaBytes ? ` of ${fmtBytes(s.quotaBytes)}` : ''}` : 'browser storage unknown'];
  const ratio = s.usageBytes !== undefined && s.quotaBytes ? s.usageBytes / s.quotaBytes : 0;
  const text = parts.join('; ');
  if (s.localBytes === undefined && s.usageBytes === undefined) return { id: 'storage', label: 'Storage usage', status: 'error', detail: 'Storage usage could not be read.', fix: 'Reload the extension, then run the checks again.', report: text };
  if (ratio > 0.8) return { id: 'storage', label: 'Storage usage', status: 'needs_action', detail: `${text}. Storage is over 80% full.`, fix: 'Delete old tables, research projects or CRM data you no longer need.', report: text };
  return { id: 'storage', label: 'Storage usage', status: 'ready', detail: `${text}.`, fix: 'Nothing to do.', report: text };
}

function guards(f: DiagnosticFacts): DiagnosticItem {
  const g = f.guards;
  const report = `LinkedIn manual-only ${g.linkedinManualOnly ? 'active' : 'INACTIVE'}; CRM endpoint guard ${g.crmEndpointGuard ? 'active' : 'INACTIVE'}; page text to external models ${g.externalModelText ? 'allowed' : 'blocked'}; screenshots to external models ${g.externalModelScreenshots ? 'allowed' : 'blocked'}`;
  if (!g.linkedinManualOnly || !g.crmEndpointGuard) return { id: 'guards', label: 'Privacy guards', status: 'error', detail: 'A built-in privacy guard did not pass its self-test.', fix: 'Do not use the CRM. Reinstall a released build and report the problem.', report };
  return { id: 'guards', label: 'Privacy guards', status: 'ready', detail: `LinkedIn manual-only guard and CRM endpoint guard active. Page text to external models: ${g.externalModelText ? 'allowed' : 'blocked'}; screenshots: ${g.externalModelScreenshots ? 'allowed' : 'blocked'}.`, fix: 'Nothing to do.', report };
}

export function buildDiagnostics(f: DiagnosticFacts): DiagnosticItem[] {
  return [build(f.build), ...google(f), permissions(f), ...crm(f), provider(f), storage(f), guards(f)];
}

/** The overall status: the worst item. */
export function overallStatus(items: readonly DiagnosticItem[]): CheckStatus {
  if (items.some((i) => i.status === 'error')) return 'error';
  if (items.some((i) => i.status === 'needs_action')) return 'needs_action';
  if (items.some((i) => i.status === 'not_configured')) return 'not_configured';
  return 'ready';
}

/**
 * Removes anything that looks private from report text: URLs, e-mail
 * addresses, long opaque tokens/IDs, Google client IDs and phone numbers.
 */
export function scrubReport(text: string): string {
  // The CRM redactor (e-mails, phones, profile links, spreadsheet IDs, bearer tokens) runs first.
  return redactCrmText(text)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[redacted-url]')
    .replace(/\b[\w.-]+\.apps\.googleusercontent\.com\b/gi, '[redacted-client-id]')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[redacted-email]')
    .replace(/\b(ya29\.|gh[pousr]_|sk-)[\w.-]+/g, '[redacted-token]')
    .replace(/[A-Za-z0-9_-]{25,}/g, '[redacted-id]')
    .replace(/\+\d[\d\s().-]{7,}\d|\(\d{2,4}\)\s?\d{3}[\s.-]?\d{3,4}|\b\d{3}[\s.-]\d{3}[\s.-]\d{4}\b/g, '[redacted-number]');
}

/** Plain-text report with no private data (see module comment). */
export function redactedReport(items: readonly DiagnosticItem[], generatedAt: Date): string {
  // The header and the build line hold only validated dates, versions and hex commits
  // (the phone pattern of the scrubber would mangle dates); every other line is scrubbed.
  const line = (i: DiagnosticItem) => `- ${i.label}: ${STATUS_LABEL[i.status]} (${i.report})`;
  const lines = [
    'Browser Agent integration diagnostics (redacted)',
    `Generated: ${generatedAt.toISOString().slice(0, 10)}`,
    `Overall: ${STATUS_LABEL[overallStatus(items)]}`,
    '',
    ...items.map((i) => (i.id === 'build' && TRUSTED_BUILD_LINE.test(i.report) ? line(i) : scrubReport(line(i)))),
    '',
    'No IDs, links, e-mail addresses, tokens, titles or contact data are included.',
  ];
  return lines.join('\n');
}

/** A build report line made only of validated parts (see `build`). */
const TRUSTED_BUILD_LINE = /^version (\d{1,5}(\.\d{1,5}){0,3}|unknown)(; commit [0-9a-f]{7,12}(; built \d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?)?|; commit and build date not available in this build)$/i;
