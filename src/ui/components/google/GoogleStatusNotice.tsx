import { useEffect, useState } from 'react';
import { SCOPES, type GoogleAuthStatus } from '../../../integrations/google-sheets/GoogleAuth';
import { request } from '../../api/client';
import { useBackground } from '../../hooks/useBackground';
import { Badge, Button } from '../primitives';

export type GoogleReadiness = 'connected' | 'not_configured' | 'not_connected' | 'missing_scope' | 'unknown';

/** Local, read-only assessment of the sign-in held (no network). */
export function googleReadiness(st: Pick<GoogleAuthStatus, 'configured' | 'connected' | 'scopes'> | null): GoogleReadiness {
  if (!st) return 'unknown';
  if (!st.configured) return 'not_configured';
  if (!st.connected) return 'not_connected';
  return st.scopes.includes(SCOPES.sheets) ? 'connected' : 'missing_scope';
}

const TEXT: Record<GoogleReadiness, string> = {
  connected: 'Google connected with spreadsheet access.',
  not_configured: 'Google sign-in is not set up yet.',
  not_connected: 'Google is not connected.',
  missing_scope: 'Google is connected without spreadsheet access.',
  unknown: 'Google sign-in status could not be read.',
};

/** Google connection status for the CRM tab, with a link to the setup wizard when something is missing (#76). */
export function GoogleStatusNotice() {
  const { setPage } = useBackground();
  const [st, setSt] = useState<GoogleAuthStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    request({ type: 'googleStatus' })
      .then(setSt)
      .catch(() => undefined)
      .finally(() => setLoaded(true));
  }, []);
  if (!loaded) return null;
  const r = googleReadiness(st);
  return (
    <div className="row" data-testid="crm-google-status" data-readiness={r}>
      <Badge tone={r === 'connected' ? 'success' : 'warning'}>Google</Badge>
      <span className="small">{TEXT[r]}</span>
      <span style={{ flex: 1 }} />
      {r !== 'connected' && (
        <Button size="sm" variant="primary" onClick={() => setPage('googleSetup')}>
          Set up Google
        </Button>
      )}
    </div>
  );
}
