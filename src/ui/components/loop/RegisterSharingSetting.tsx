import { useEffect, useState } from 'react';
import type { RegisterSharingView } from '../../../research/verification/registerSharing';
import { request } from '../../api/client';
import { errText } from '../research/labels';

/** Owner setting of a saved pool: its register worksheet is shared with other projects (#42). Saved at once, on this computer only. */
export function RegisterSharingSetting({ projectId }: { projectId: string }) {
  const [view, setView] = useState<RegisterSharingView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    request({ type: 'orchRegisterSharingGet', projectId })
      .then(setView)
      .catch((e: unknown) => setError(errText(e)));
  }, [projectId]);
  const set = async (shared: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setView(await request({ type: 'orchRegisterSharingSet', projectId, shared }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const off = view?.others.filter((o) => !o.shared) ?? [];
  return (
    <div data-testid="register-sharing">
      <label className="small">
        <input type="checkbox" checked={view?.shared ?? false} disabled={!view || busy} onChange={(e) => void set(e.target.checked)} /> Other projects use this register worksheet too
      </label>
      <p className="muted small">Saved at once. Needs a project_id column, filled in on every row; a row without it holds &quot;Next&quot;. Turn it on for every project on the worksheet.</p>
      {view && view.others.length > 0 && (
        <p className={off.length || !view.shared ? 'warning-text small' : 'muted small'}>
          Also on this worksheet: {view.others.map((o) => `${o.name} (${o.shared ? 'on' : 'off'})`).join(', ')}.{(off.length > 0 || !view.shared) && ' "Next" is held for all of them until it is on everywhere.'}
        </p>
      )}
      {error && <p className="error-text small">{error}</p>}
    </div>
  );
}
