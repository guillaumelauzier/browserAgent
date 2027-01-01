/**
 * Google account setup wizard (#76, Session 03 item 15): a pure state
 * machine. The current step is always derived from facts (what is already
 * configured, granted, connected and verified), so closing and reopening the
 * wizard resumes where the owner left off. No chrome APIs, no network.
 *
 * Every failure is mapped to a stable kind with a fixed, actionable message:
 * Google's raw error text is never shown.
 */
import type { AuthMethod, GoogleAuthStatus, RevokeOutcome, SignInFailure } from '../../../integrations/google-sheets/GoogleAuth';
import type { GoogleVerification } from '../../../integrations/google-sheets/googleVerify';
import type { SheetsDiagnosticKind } from '../../../integrations/google-sheets/oauthVerification';

export const WIZARD_STEPS = ['explain', 'configure', 'permission', 'connect', 'verify', 'test', 'done'] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

export const STEP_TITLE: Record<WizardStep, string> = {
  explain: 'What is requested',
  configure: 'Configure sign-in',
  permission: 'Allow Google access',
  connect: 'Connect',
  verify: 'Verify access',
  test: 'Test a spreadsheet (optional)',
  done: 'Done',
};

/** What the wizard knows. Never holds a token, e-mail address or spreadsheet ID. */
export interface WizardFacts {
  acknowledged: boolean;
  method: AuthMethod | null;
  configured: boolean;
  permission: boolean;
  connected: boolean;
  verification: Pick<GoogleVerification, 'ok' | 'missing' | 'granted' | 'required' | 'excessCount'> | null;
  /** The optional test was run or skipped. */
  testDone: boolean;
}

export const INITIAL_FACTS: WizardFacts = { acknowledged: false, method: null, configured: false, permission: false, connected: false, verification: null, testDone: false };

/** Verification passes when every required scope was granted (excess scopes only warn). */
export const verified = (f: WizardFacts) => !!f.verification && f.verification.missing.length === 0;

/** The first step that still needs the owner. */
export function firstIncomplete(f: WizardFacts): WizardStep {
  if (!f.acknowledged) return 'explain';
  if (!f.configured) return 'configure';
  if (!f.permission) return 'permission';
  if (!f.connected) return 'connect';
  if (!verified(f)) return 'verify';
  if (!f.testDone) return 'test';
  return 'done';
}

const idx = (s: WizardStep) => WIZARD_STEPS.indexOf(s);

/** A step can be opened once every step before it is complete. */
export const canOpen = (step: WizardStep, f: WizardFacts) => idx(step) <= idx(firstIncomplete(f));

export type StepState = 'complete' | 'current' | 'locked' | 'open';
export function stepState(step: WizardStep, current: WizardStep, f: WizardFacts): StepState {
  if (step === current) return 'current';
  if (idx(step) < idx(firstIncomplete(f))) return 'complete';
  return canOpen(step, f) ? 'open' : 'locked';
}

export type WizardErrorKind = SignInFailure | 'client_in_use' | 'connection_changed' | SheetsDiagnosticKind | 'permission_refused' | 'invalid_client_id' | 'not_configured' | 'invalid_link';

export interface WizardError {
  kind: WizardErrorKind;
  title: string;
  /** Fixed, actionable text. */
  fix: string;
}

const ERRORS: Record<WizardErrorKind, Omit<WizardError, 'kind'>> = {
  connection_changed: { title: 'Google connection changed', fix: 'Review the selected OAuth client, then click Connect Google and choose the authorized account.' },
  client_in_use: { title: 'Google client in use', fix: 'Finish the current sign-in and disconnect before changing clients.' },
  oauth_chrome_profile: { title: 'Chrome profile unavailable', fix: 'Check that this Chrome profile is signed in to the authorized Google account and browser sign-in is enabled.' },
  oauth_chrome_client: { title: 'Check the Chrome OAuth client', fix: 'Match the Chrome extension client to this installation’s extension ID. Web sign-in requires a separate Web application client ID.' },
  oauth_chrome_unavailable: { title: 'Built-in Chrome sign-in unavailable', fix: 'Use the authorized Chrome installation, or review Google setup and configure a separate Web application client for this browser.' },
  oauth_chrome_unknown: { title: 'Chrome returned no authorization', fix: 'Check the signed-in Chrome profile and the extension ID registered in Google Cloud. Review Google setup to use a separate Web application client.' },
  oauth_cancelled: { title: 'Sign-in cancelled', fix: 'Keep the Google window open until Chrome returns you to the extension. Click Connect Google to try again.' },
  oauth_denied: { title: 'Access denied', fix: 'Choose an eligible Google account and review the requested permissions. If the app is in testing, check the test-user list in Google Cloud.' },
  oauth_policy: { title: 'Account or app restricted', fix: 'Check the OAuth audience and Workspace administrator restrictions. Retrying cannot override a policy restriction.' },
  oauth_client: { title: 'OAuth client rejected', fix: 'Return to Configure sign-in and check the client type, ID and project. Confirm the client is active.' },
  oauth_redirect: { title: 'Redirect URI mismatch', fix: 'Register this installation’s exact redirect URI, including the trailing slash, on the Web application client in Google Cloud.' },
  oauth_callback: { title: 'Invalid sign-in response', fix: 'Close other sign-in windows and start one new connection. The response could not be verified.' },
  oauth_consent: { title: 'Google needs another sign-in', fix: 'Choose the intended account and review consent again. For Chrome sign-in, check the signed-in Chrome profile.' },
  oauth_window_create: { title: 'Chrome could not open sign-in', fix: 'Open the extension in a regular Chrome profile window. Check browser or administrator restrictions on extension sign-in windows, then choose Connect Google again.' },
  oauth_window: { title: 'Google sign-in page failed to load', fix: 'Check connectivity to Google sign-in. If the page opens but Google rejects the request, compare the selected client type and its registered redirect URI.' },
  oauth_unknown: { title: 'Sign-in incomplete', fix: 'Check any error code shown in the Google window and compare the configuration below. Do not share the callback URL.' },
  not_signed_in: { title: 'Not signed in', fix: 'Connect your Google account (step 4), then retry.' },
  auth_revoked: { title: 'Sign-in rejected', fix: 'Google did not complete or rejected the sign-in. Click Connect again. If it keeps failing, check the OAuth client ID, the redirect URI registered in Google Cloud and that your account is allowed on the OAuth consent screen (test users).' },
  scope_insufficient: { title: 'Missing scope', fix: 'Spreadsheet access was not granted. Disconnect, connect again and allow access to your Google Sheets on the consent screen.' },
  api_disabled: { title: 'API disabled', fix: 'Enable the Google Sheets API (and the Drive API to browse files) in the Google Cloud project of your OAuth client, then retry.' },
  quota: { title: 'Quota exceeded', fix: 'The Google API quota is used up. Try again later.' },
  rate_limit: { title: 'Rate limited', fix: 'Google is limiting requests. Wait a minute, then retry.' },
  protected_range: { title: 'Protected range', fix: 'Part of this worksheet is protected. Ask the spreadsheet owner for edit access to those cells (this test itself only reads).' },
  permission_denied: { title: 'No access', fix: 'Google denied access to this spreadsheet. Ask its owner to share it with the Google account you connected.' },
  not_found: { title: 'Not found', fix: 'The spreadsheet was not found or is not shared with you. Copy the link again from the spreadsheet’s address bar.' },
  bad_request: { title: 'Bad request', fix: 'Google rejected the request. Copy the link again from the spreadsheet’s address bar and retry.' },
  unavailable: { title: 'Google unavailable', fix: 'Google could not be reached. Check your connection, then retry.' },
  other: { title: 'Unexpected error', fix: 'Retry. If it persists, open Diagnostics and copy the redacted report.' },
  permission_refused: { title: 'Permission not granted', fix: 'Chrome did not grant Google access. Click “Allow Google access” again and accept Chrome’s prompt.' },
  invalid_client_id: { title: 'Invalid client ID', fix: 'Paste the OAuth client ID that ends in .apps.googleusercontent.com (Google Cloud → APIs & Services → Credentials).' },
  not_configured: { title: 'Sign-in not configured', fix: 'Save an OAuth client ID in step 2 first.' },
  invalid_link: { title: 'Not a spreadsheet link', fix: 'Paste a Google Sheets link (it contains /spreadsheets/d/).' },
};

export const WIZARD_ERROR_KINDS = Object.keys(ERRORS) as WizardErrorKind[];

export const wizardErrorOf = (kind: WizardErrorKind): WizardError => ({ kind, ...ERRORS[kind] });

const isKind = (k: unknown): k is WizardErrorKind => typeof k === 'string' && Object.hasOwn(ERRORS, k);

/**
 * Maps any failure of a wizard step to a stable kind. Only the error's code
 * and `details.kind` are read: its message (which may carry Google's text) is ignored.
 */
export function classifyWizardError(err: unknown, step: WizardStep): WizardError {
  const e = (err && typeof err === 'object' ? err : {}) as { code?: unknown; details?: { kind?: unknown } };
  const kind = e.details?.kind;
  if (isKind(kind)) {
    // A test-strategy or Chrome sign-in that fails while connecting is a rejected sign-in, not "not signed in".
    return wizardErrorOf(step === 'connect' && kind === 'not_signed_in' ? 'auth_revoked' : kind);
  }
  switch (e.code) {
    case 'PERMISSION_REQUIRED':
      return wizardErrorOf('permission_refused');
    case 'INVALID_ACTION':
      return wizardErrorOf(step === 'configure' ? 'invalid_client_id' : step === 'test' ? 'invalid_link' : 'bad_request');
    case 'AUTH_REQUIRED':
      return wizardErrorOf(step === 'connect' ? 'auth_revoked' : 'not_signed_in');
    case 'NOT_FOUND':
      return wizardErrorOf('not_found');
    case 'TIMEOUT':
    case 'DATA_SOURCE_ERROR':
      return wizardErrorOf('unavailable');
    default:
      return wizardErrorOf('other');
  }
}

export interface WizardState {
  step: WizardStep;
  facts: WizardFacts;
  error: WizardError | null;
  /** Outcome of the last disconnect (shown until the next action). */
  revoke: RevokeOutcome | null;
  /** Worksheet names of the test spreadsheet (read-only check), never its ID. */
  testSheets: { title: string; worksheets: string[] } | null;
}

export type WizardEvent =
  | { type: 'restore'; acknowledged: boolean; testDone: boolean }
  | { type: 'status'; status: Pick<GoogleAuthStatus, 'method' | 'configured' | 'connected'>; permission?: boolean }
  | { type: 'acknowledge' }
  | { type: 'permission'; granted: boolean }
  | { type: 'verified'; result: GoogleVerification }
  | { type: 'tested'; title: string; worksheets: string[] }
  | { type: 'skipTest' }
  | { type: 'disconnected'; outcome: RevokeOutcome; status: Pick<GoogleAuthStatus, 'method' | 'configured' | 'connected'> }
  | { type: 'goto'; step: WizardStep }
  | { type: 'failed'; error: WizardError };

export function initialWizardState(): WizardState {
  return { step: 'explain', facts: INITIAL_FACTS, error: null, revoke: null, testSheets: null };
}

/** Moves forward to the first incomplete step when the current one became complete. */
function advance(s: WizardState, facts: WizardFacts): WizardState {
  const first = firstIncomplete(facts);
  const step = idx(s.step) < idx(first) || !canOpen(s.step, facts) ? first : s.step;
  return { ...s, facts, step };
}

export function wizardReducer(s: WizardState, ev: WizardEvent): WizardState {
  const f = s.facts;
  switch (ev.type) {
    case 'restore': {
      const facts = { ...f, acknowledged: ev.acknowledged || f.acknowledged, testDone: ev.testDone || f.testDone };
      return { ...s, facts, step: firstIncomplete(facts) };
    }
    case 'status': {
      const connected = ev.status.connected;
      const facts: WizardFacts = {
        ...f,
        method: ev.status.method,
        configured: ev.status.configured,
        connected,
        ...(ev.permission !== undefined && { permission: ev.permission }),
        // A new or lost sign-in must be verified again.
        verification: connected && f.connected ? f.verification : null,
        testDone: connected ? f.testDone : false,
      };
      return { ...advance(s, facts), error: null };
    }
    case 'acknowledge':
      return { ...advance(s, { ...f, acknowledged: true }), error: null };
    case 'permission':
      return ev.granted ? { ...advance(s, { ...f, permission: true }), error: null } : { ...s, facts: { ...f, permission: false }, error: wizardErrorOf('permission_refused') };
    case 'verified': {
      const v = ev.result;
      const facts = { ...f, verification: { ok: v.ok, missing: v.missing, granted: v.granted, required: v.required, excessCount: v.excessCount } };
      const next = advance(s, facts);
      // Missing scopes keep the owner on the verify step, with the stable "missing scope" error.
      return v.missing.length ? { ...next, step: 'verify', error: wizardErrorOf('scope_insufficient') } : { ...next, error: null };
    }
    case 'tested':
      return { ...advance(s, { ...f, testDone: true }), error: null, testSheets: { title: ev.title, worksheets: ev.worksheets } };
    case 'skipTest':
      return { ...advance(s, { ...f, testDone: true }), error: null };
    case 'disconnected': {
      const facts: WizardFacts = { ...f, method: ev.status.method, configured: ev.status.configured, connected: ev.status.connected, verification: null, testDone: false };
      return { ...s, facts, step: firstIncomplete(facts), error: null, revoke: ev.outcome, testSheets: null };
    }
    case 'goto':
      return canOpen(ev.step, f) ? { ...s, step: ev.step, error: null } : s;
    case 'failed':
      return { ...s, error: ev.error };
  }
}

export const REVOKE_TEXT: Record<RevokeOutcome, string> = {
  revoked: 'Disconnected. Google confirmed that the access was revoked.',
  not_confirmed: 'Disconnected on this computer, but Google did not confirm the revocation. Remove the app at myaccount.google.com → Security → Third-party access to be sure.',
  no_token: 'Nothing to revoke: no Google access was held. Disconnected.',
};

/** Short names for the scopes the extension uses (for display and redacted reports). */
export const SCOPE_LABEL: Record<string, string> = {
  'https://www.googleapis.com/auth/spreadsheets': 'Google Sheets (read and write your spreadsheets)',
  'https://www.googleapis.com/auth/drive.metadata.readonly': 'Drive file names (browse, read-only)',
  'https://www.googleapis.com/auth/drive.file': 'Drive files this extension created',
  'https://www.googleapis.com/auth/drive.readonly': 'Drive files (read-only, research checks)',
  // Owner-approved identity scopes (#5 item 2): non-sensitive, never required.
  openid: 'Sign-in identity (optional)',
  email: 'Your account’s e-mail address (optional, shows which account is connected)',
  'https://www.googleapis.com/auth/userinfo.email': 'Your account’s e-mail address (optional, shows which account is connected)',
};
export const scopeLabel = (s: string) => SCOPE_LABEL[s] ?? (s.startsWith('https://') ? s.replace('https://www.googleapis.com/auth/', '') : s);
