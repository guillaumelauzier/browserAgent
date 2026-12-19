import { useCallback, useEffect, useState } from 'react';
import { useBackground } from '../hooks/useBackground';
import { Badge, Button, Card, type Tone } from '../components/primitives';
import { collectDiagnostics } from '../components/diagnostics/collectDiagnostics';
import { STATUS_LABEL, buildDiagnostics, overallStatus, redactedReport, type CheckStatus, type DiagnosticItem } from '../components/diagnostics/diagnosticsModel';

const TONE: Record<CheckStatus, Tone> = { ready: 'success', needs_action: 'warning', not_configured: 'neutral', error: 'danger' };

/**
 * Integration readiness (Session 03 item 17). Read-only: local checks on
 * open; "Run checks" also verifies the Google grant with Google (tokeninfo).
 */
export function DiagnosticsPage() {
  const { setPage } = useBackground();
  const [items, setItems] = useState<DiagnosticItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(async (verify: boolean) => {
    setBusy(true);
    try {
      setItems(buildDiagnostics(await collectDiagnostics(verify)));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const copy = () => {
    if (!items) return;
    void navigator.clipboard
      .writeText(redactedReport(items, new Date()))
      .then(() => setCopied('Redacted report copied.'))
      .catch(() => setCopied('Could not copy to the clipboard.'));
  };

  return (
    <div className="page" data-testid="diagnostics-page">
      <Card
        title="Diagnostics"
        actions={
          <>
            <Button size="sm" variant="ghost" onClick={() => setPage('settings')}>
              Back to settings
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void load(true)}>
              Run checks
            </Button>
          </>
        }
      >
        <p className="muted small">
          Read-only integration readiness. Opening this page reads local state only; “Run checks” also asks Google which access your sign-in carries. Nothing is written.
        </p>
        {items && (
          <p className="small" data-testid="diagnostics-overall">
            Overall: <Badge tone={TONE[overallStatus(items)]}>{STATUS_LABEL[overallStatus(items)]}</Badge>
          </p>
        )}
        <div className="row end">
          {copied && <span className="muted small" role="status">{copied}</span>}
          <Button size="sm" disabled={!items} onClick={copy}>
            Copy redacted report
          </Button>
        </div>
      </Card>
      {!items ? (
        <p className="muted">Checking…</p>
      ) : (
        <Card title="Checklist">
          <ul className="diagnostics-list" data-testid="diagnostics-list">
            {items.map((i) => (
              <li key={i.id} data-testid={`diag-${i.id}`} data-status={i.status}>
                <div className="row">
                  <b className="small">{i.label}</b>
                  <span style={{ flex: 1 }} />
                  <Badge tone={TONE[i.status]}>{STATUS_LABEL[i.status]}</Badge>
                </div>
                <div className="small">{i.detail}</div>
                {i.status !== 'ready' && <div className="muted small">Fix: {i.fix}</div>}
                {(i.id === 'google' || i.id === 'scopes' || i.id === 'permissions') && i.status !== 'ready' && (
                  <Button size="sm" variant="ghost" onClick={() => setPage('googleSetup')}>
                    Open Google setup
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
