import { useCallback, useEffect, useReducer, useState } from 'react';
import type { GoogleAuthStatus } from '../../../integrations/google-sheets/GoogleAuth';
import { request } from '../../api/client';
import { hasGooglePermissions, requestGooglePermissions } from '../../api/googlePermissions';
import { useBackground } from '../../hooks/useBackground';
import { ConnectedAccount } from '../GoogleSettings';
import { Badge, Button, Card, Field, Input } from '../primitives';
import {
  REVOKE_TEXT,
  STEP_TITLE,
  WIZARD_STEPS,
  canOpen,
  classifyWizardError,
  initialWizardState,
  scopeLabel,
  stepState,
  wizardReducer,
  type WizardStep,
} from './wizardModel';

/** Only progress flags are kept (no token, e-mail, client ID or spreadsheet). */
const PROGRESS_KEY = 'ui.googleSetupWizard';

function CopyValue({ value, label, testId }: { value: string; label: string; testId: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="row">
      <code className="redirect" data-testid={testId}>
        {value}
      </code>
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Copy ${label}`}
        onClick={() =>
          void navigator.clipboard
            .writeText(value)
            .then(() => setCopied(true))
            .catch(() => undefined)
        }
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

/**
 * Guided, resumable Google account setup (#76, item 15). Each step reads
 * real state; the current step is always the first one not yet done.
 * Read-only apart from sign-in: nothing is written to any spreadsheet.
 */
export function GoogleSetupWizard() {
  const { setPage } = useBackground();
  const [s, dispatch] = useReducer(wizardReducer, undefined, initialWizardState);
  const [status, setStatus] = useState<GoogleAuthStatus | null>(null);
  const [clientId, setClientId] = useState('');
  const [configureWeb, setConfigureWeb] = useState(false);
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const applyStatus = useCallback((st: GoogleAuthStatus, permission?: boolean) => {
    setStatus(st);
    dispatch({ type: 'status', status: st, ...(permission !== undefined && { permission }) });
  }, []);

  useEffect(() => {
    void (async () => {
      const saved = ((await chrome.storage.local.get(PROGRESS_KEY).catch(() => ({}))) as Record<string, { acknowledged?: boolean; testDone?: boolean } | undefined>)[PROGRESS_KEY];
      dispatch({ type: 'restore', acknowledged: saved?.acknowledged === true, testDone: saved?.testDone === true });
      try {
        const [st, perm] = await Promise.all([request({ type: 'googleStatus' }), hasGooglePermissions()]);
        setClientId(st.clientId ?? '');
        applyStatus(st, perm);
      } catch (e) {
        dispatch({ type: 'failed', error: classifyWizardError(e, 'configure') });
      }
      setLoaded(true);
    })();
  }, [applyStatus]);

  // Resume later: remember only which steps the owner has passed.
  useEffect(() => {
    if (loaded) void chrome.storage.local.set({ [PROGRESS_KEY]: { acknowledged: s.facts.acknowledged, testDone: s.facts.testDone } }).catch(() => undefined);
  }, [loaded, s.facts.acknowledged, s.facts.testDone]);

  const run = async (step: WizardStep, fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      dispatch({ type: 'failed', error: classifyWizardError(e, step) });
    } finally {
      setBusy(false);
    }
  };

  const allow = () => {
    // chrome.permissions.request must be called synchronously inside the click.
    const granted = requestGooglePermissions();
    void run('permission', async () => dispatch({ type: 'permission', granted: await granted }));
  };

  const disconnect = () =>
    void run('done', async () => {
      const r = await request({ type: 'googleDisconnect' });
      setStatus(r);
      dispatch({ type: 'disconnected', outcome: r.revoke ?? 'not_confirmed', status: r });
    });

  if (!loaded || !status) return <div className="page muted">Checking Google sign-in…</div>;
  const f = s.facts;
  const extensionId = chrome.runtime.id;
  const switchToWeb = f.method === 'chrome' && !status.connected && (
    <Button size="sm" disabled={busy} onClick={() => {
      setConfigureWeb(true);
      dispatch({ type: 'goto', step: 'configure' });
    }}>Use a Web application client instead</Button>
  );
  const saveClient = (id: string) => void run('configure', async () => {
    const updated = await request({ type: 'googleSetClientId', clientId: id });
    setConfigureWeb(false);
    setClientId(updated.clientId ?? '');
    applyStatus(updated);
  });

  return (
    <div className="page" data-testid="google-wizard">
      <Card title="Connect Google" actions={<Button size="sm" variant="ghost" onClick={() => setPage('settings')}>Back to settings</Button>}>
        <ol className="wizard-steps" aria-label="Setup steps">
          {WIZARD_STEPS.map((step, i) => {
            const st = stepState(step, s.step, f);
            return (
              <li key={step} data-state={st}>
                <button type="button" className={`btn btn-ghost btn-sm ${st === 'current' ? 'active' : ''}`} disabled={!canOpen(step, f)} aria-current={st === 'current' ? 'step' : undefined} onClick={() => dispatch({ type: 'goto', step })}>
                  {i + 1}. {STEP_TITLE[step]} {st === 'complete' && <Badge tone="success">done</Badge>}
                </button>
              </li>
            );
          })}
        </ol>
        {s.error && (
          <div className="result-error small" role="alert" data-testid="wizard-error" data-kind={s.error.kind}>
            <b>{s.error.title}.</b> {s.error.fix}
          </div>
        )}
        {s.revoke && (
          <p className="small" role="status" data-testid="wizard-revoke" data-outcome={s.revoke}>
            {REVOKE_TEXT[s.revoke]}
          </p>
        )}
      </Card>

      <Card title={`Step ${WIZARD_STEPS.indexOf(s.step) + 1}: ${STEP_TITLE[s.step]}`}>
        {s.step === 'explain' && (
          <div className="stack" data-testid="wizard-explain">
            <p className="small">The CRM and table jobs read and update Google Sheets you choose. Google will ask you to allow:</p>
            <ul className="small">
              <li>
                <b>{scopeLabel('https://www.googleapis.com/auth/spreadsheets')}</b>: required for any spreadsheet access.
              </li>
              <li>
                <b>{scopeLabel('https://www.googleapis.com/auth/drive.metadata.readonly')}</b>: only when you click “Browse my sheets”.
              </li>
              <li>
                <b>{scopeLabel('email')}</b>: shown in Settings so you can see which account is connected, and used to keep each account’s CRM settings separate.
                Optional; kept on this computer only.
              </li>
            </ul>
            <p className="small">
              The access token stays in Chrome’s in-memory session storage: it is never written to disk, never shown here and is forgotten when Chrome closes. Nothing is
              written to a spreadsheet during this setup. Writes happen only after you approve a preview on the CRM or Data tab.
            </p>
            <div className="row end">
              <Button variant="primary" size="sm" onClick={() => dispatch({ type: 'acknowledge' })}>
                Continue
              </Button>
            </div>
          </div>
        )}

        {s.step === 'configure' && (
          <div className="stack" data-testid="wizard-configure">
            {f.method === 'test' && <p className="small">Test build: a mock Google API is used. Nothing to configure.</p>}
            {f.method === 'chrome' && !configureWeb && (
              <>
                <p className="small">
                  This build signs in with Chrome’s Google account integration. In Google Cloud, its OAuth client of type <em>Chrome extension</em> must name this extension ID:
                </p>
                <CopyValue value={extensionId} label="extension ID" testId="wizard-extension-id" />
                {switchToWeb}
              </>
            )}
            {(f.method !== 'chrome' || configureWeb) && f.method !== 'test' && (
              <>
                {status.hasChromeClient && !status.connected && <>
                  <p className="small">Saving a Web application client changes Google sign-in for Drive and Sheets on this device. Use an authorized client and enter only its public client ID. Never enter a secret.</p>
                  <Button size="sm" disabled={busy} onClick={() => f.method === 'chrome' ? setConfigureWeb(false) : saveClient('')}>Use built-in Chrome client</Button>
                </>}
                <ol className="small">
                  <li>In the Google Cloud console, create or pick a project and enable the Google Sheets API (and the Google Drive API to browse files).</li>
                  <li>Configure the OAuth consent screen; while it is in testing, add your Google account as a test user.</li>
                  <li>
                    Create an OAuth client ID of type <em>Web application</em> and add this <b>authorized redirect URI</b>:
                  </li>
                </ol>
                <CopyValue value={status.redirectUrl ?? `https://${extensionId}.chromiumapp.org/`} label="redirect URI" testId="wizard-redirect-url" />
                <p className="muted small">It is computed from this installation’s extension ID ({extensionId}); it changes if the extension is loaded from another folder or another computer.</p>
                <Field label="OAuth client ID" hint="Not a secret. Stored on this computer only.">
                  <Input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="…apps.googleusercontent.com" aria-label="Wizard OAuth client ID" />
                </Field>
                <div className="row end">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy || !clientId.trim() || !!(status.hasChromeClient && status.connected)}
                    onClick={() => saveClient(clientId)}
                  >
                    Save client ID
                  </Button>
                </div>
              </>
            )}
          </div>
        )}

        {s.step === 'permission' && (
          <div className="stack" data-testid="wizard-permission">
            <p className="small">Chrome asks you to allow Google sign-in and access to Google’s API hosts (sheets.googleapis.com, www.googleapis.com, oauth2.googleapis.com). Nothing else is requested.</p>
            <div className="row end">
              <Button size="sm" variant="primary" disabled={busy} onClick={allow}>
                Allow Google access
              </Button>
            </div>
          </div>
        )}

        {s.step === 'connect' && (
          <div className="stack" data-testid="wizard-connect">
            <p className="small">
              {f.method === 'chrome'
                ? 'Chrome uses this profile’s Google account and may return without opening a separate window. Check the signed-in Chrome profile before connecting.'
                : 'Choose the authorized account in the Google window and allow spreadsheet access.'}
            </p>
            {s.error && <>
              {f.method === 'webAuthFlow' && status.redirectUrl && <>
                <p className="small">Web application client · Authorized redirect URI for this installation</p>
                <CopyValue value={status.redirectUrl} label="redirect URI" testId="wizard-connect-redirect" />
              </>}
              {f.method === 'chrome' && <>
                <p className="small">Chrome extension client · Registered extension ID</p>
                <CopyValue value={extensionId} label="extension ID" testId="wizard-connect-extension" />
                {switchToWeb}
              </>}
              <Button size="sm" disabled={busy} onClick={() => dispatch({ type: 'goto', step: 'configure' })}>Review sign-in settings</Button>
              {f.method === 'webAuthFlow' && !['oauth_client', 'oauth_redirect', 'oauth_policy', 'permission_refused'].includes(s.error.kind) && (
                <Button size="sm" disabled={busy} onClick={() => void run('connect', async () => applyStatus(await request({ type: 'googleConnect', freshConsent: true })))}>
                  Choose account and review consent again
                </Button>
              )}
            </>}
            <div className="row end">
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void run('connect', async () => applyStatus(await request({ type: 'googleConnect' })))}>
                Connect Google
              </Button>
            </div>
          </div>
        )}

        {s.step === 'verify' && (
          <div className="stack" data-testid="wizard-verify">
            <p className="small">Checks with Google which access the sign-in carries (read-only; nothing is changed).</p>
            {f.verification && (
              <table className="small" data-testid="wizard-scopes">
                <thead>
                  <tr>
                    <th>Access</th>
                    <th>Required</th>
                    <th>Granted</th>
                  </tr>
                </thead>
                <tbody>
                  {[...new Set([...f.verification.required, ...f.verification.granted])].map((sc) => (
                    <tr key={sc} data-scope-missing={f.verification!.missing.includes(sc) ? 'true' : 'false'}>
                      <td>{scopeLabel(sc)}</td>
                      <td>{f.verification!.required.includes(sc) ? 'yes' : 'no'}</td>
                      <td>{f.verification!.granted.includes(sc) ? 'yes' : 'missing'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {f.verification && f.verification.excessCount > 0 && <p className="small">Google also granted {f.verification.excessCount} access scope(s) this extension never asks for. Disconnect and reconnect to narrow it.</p>}
            <div className="row end">
              <Button size="sm" variant="ghost" disabled={busy} onClick={disconnect}>
                Disconnect
              </Button>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void run('verify', async () => dispatch({ type: 'verified', result: await request({ type: 'googleVerify' }) }))}>
                Check access
              </Button>
            </div>
          </div>
        )}

        {s.step === 'test' && (
          <div className="stack" data-testid="wizard-test">
            <p className="small">Optional: paste the link of a test spreadsheet. It is opened read-only and its worksheets are listed. Nothing is written.</p>
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                void run('test', async () => {
                  const info = await request({ type: 'sheetsOpen', url: link });
                  dispatch({ type: 'tested', title: info.title, worksheets: info.sheets.map((x) => x.title) });
                });
              }}
            >
              <Input value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/…" aria-label="Test spreadsheet link" />
              <Button type="submit" size="sm" disabled={busy || !link.trim()}>
                Open read-only
              </Button>
            </form>
            <div className="row end">
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => dispatch({ type: 'skipTest' })}>
                Skip
              </Button>
            </div>
          </div>
        )}

        {s.step === 'done' && (
          <div className="stack" data-testid="wizard-done">
            <p className="small">
              <Badge tone="success">Connected</Badge> Google is connected and spreadsheet access is verified.
            </p>
            {status.connected && <ConnectedAccount account={status.account} />}
            {s.testSheets && (
              <p className="small" data-testid="wizard-test-result">
                Test spreadsheet <b>{s.testSheets.title}</b>: {s.testSheets.worksheets.length} worksheet(s): {s.testSheets.worksheets.join(', ')}.
              </p>
            )}
            <div className="row end">
              <Button size="sm" variant="ghost" disabled={busy} onClick={disconnect}>
                Disconnect
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPage('diagnostics')}>
                Open diagnostics
              </Button>
              <Button size="sm" variant="primary" onClick={() => setPage('crm')}>
                Go to CRM
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
