import { useBackground } from '../../hooks/useBackground';
import { Button, Card } from '../primitives';

/** Settings entry point to the read-only diagnostics page. */
export function DiagnosticsLink() {
  const { setPage } = useBackground();
  return (
    <Card title="Diagnostics" actions={<Button size="sm" onClick={() => setPage('diagnostics')}>Open diagnostics</Button>}>
      <div className="muted small">Read-only readiness checklist for Google, the CRM, permissions, storage and privacy guards, with a redacted report you can copy.</div>
    </Card>
  );
}
