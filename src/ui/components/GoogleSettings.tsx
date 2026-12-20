import { useEffect, useState } from 'react';
import type { GoogleAuthStatus } from '../../integrations/google-sheets/GoogleAuth';
import { request } from '../api/client';
import { useBackground } from '../hooks/useBackground';
import { Button, Card, Field, Input } from './primitives';

/**
 * Which Google account is connected (#5 item 2). The address is shown here
 * and in the setup wizard only; it is kept on this device and never logged.
 */
export function ConnectedAccount({ account }: { account: GoogleAuthStatus['account'] }) {
  return account?.email ? (
    <div className="small" data-testid="google-account">
      Connected as <b>{account.email}</b>
    </div>
  ) : (
    <div className="small" data-testid="google-account" data-account="unknown">
      Connected; account unknown (the e-mail address was not shared). Reconnect and allow it on Google’s consent screen to see which account is used.
    </div>
  );
}

/** Google sign-in setup: built-in Chrome client, or a user-supplied OAuth web client ID. */
export function GoogleSettings() {
  const { setPage } = useBackground();
  const [st, setSt] = useState<GoogleAuthStatus | null>(null);
  const [clientId, setClientId] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    request({ type: 'googleStatus' })
      .then((s) => {
        setSt(s);
        setClientId(s.clientId ?? '');
      })
      .catch(() => undefined);
  }, []);

  if (!st) return null;
  const save = async () => {
    try {
      setSt(await request({ type: 'googleSetClientId', clientId }));
      setMsg({ ok: true, text: 'Saved.' });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <Card
      title="Google account"
      actions={
        <Button size="sm" variant={st.connected ? 'ghost' : 'primary'} onClick={() => setPage('googleSetup')}>
          Connect Google (step by step)
        </Button>
      }
    >
      {st.method === 'chrome' && (
        <div className="small">
          This build signs in with Chrome’s Google account integration, which always uses the Google account of this Chrome profile. To use another Google account, open
          a Chrome profile signed in to it. Connect from the Data tab.
        </div>
      )}
      {st.method === 'test' && <div className="small">Test build: a mock Google API is used.</div>}
      {st.method !== 'chrome' && st.method !== 'test' && (
        <>
          <div className="small">
            Used for Google Sheets. Create an OAuth client of type <em>Web application</em> in Google Cloud, enable the Google Sheets API (and the Drive API to browse
            files), and add this redirect URI:
          </div>
          <code className="redirect" data-testid="redirect-url">{st.redirectUrl}</code>
          <Field label="OAuth client ID" hint="Not a secret. The access token is kept in memory only and never shown here.">
            <Input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="…apps.googleusercontent.com" aria-label="Google OAuth client ID" />
          </Field>
          <div className="row end">
            {msg && <span className={msg.ok ? 'muted small' : 'result-error small'}>{msg.text}</span>}
            <Button size="sm" variant="primary" onClick={() => void save()}>
              Save
            </Button>
          </div>
        </>
      )}
      {st.connected && <ConnectedAccount account={st.account} />}
      <div className="muted small">
        Access requested: your spreadsheets (read and write), your Google account’s e-mail address (to show which account is connected), and file names in Drive only
        when you browse. {st.connected ? 'Connected.' : 'Not connected.'}
      </div>
    </Card>
  );
}
