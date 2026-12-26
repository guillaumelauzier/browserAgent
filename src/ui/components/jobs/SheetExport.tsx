import { useEffect, useState } from 'react';
import type { GoogleAuthStatus } from '../../../integrations/google-sheets/GoogleAuth';
import type { ExportResult, SheetLink, SheetPreview } from '../../../jobsearch/application/statusSheet';
import type { ApplicationRecord } from '../../../jobsearch/application/submission';
import { request } from '../../api/client';
import { requestGooglePermissions } from '../../api/googlePermissions';
import { useBackground } from '../../hooks/useBackground';
import { Badge, Button, Field, Input } from '../primitives';
import { applicationLedger } from './applications';

/** Chosen application statuses in the owner's Google Sheet (#364): choose, compare, approve, write. */
export function SheetExport({ records }: { records: readonly ApplicationRecord[] }) {
  const { setPage } = useBackground();
  const [google, setGoogle] = useState<GoogleAuthStatus | null>(null);
  const [link, setLink] = useState<SheetLink | null>(null);
  const [url, setUrl] = useState('');
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [preview, setPreview] = useState<SheetPreview | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setResult(null);
    try {
      await fn();
    } catch (e) {
      setPreview(null);
      setError(e instanceof Error ? e.message : 'That did not work.');
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void run(async () => {
      setGoogle(await request({ type: 'googleStatus' }));
      setLink(await request({ type: 'applicationSheetView' }));
    });
  }, []);
  // A status changed: what was reviewed is no longer what would be written.
  useEffect(() => setPreview(null), [records]);

  // Drafts were never sent, so they are nothing to report.
  const choices = records.filter((r) => r.status !== 'draft' && r.status !== 'awaiting_approval' && r.status !== 'submitting');
  const chosen = choices.filter((r) => !left.has(r.id)).map((r) => r.id);
  const connect = () => {
    const granted = requestGooglePermissions();
    void run(async () => {
      if (!(await granted)) throw new Error('Google access was not granted.');
      setGoogle(await request({ type: 'googleConnect' }));
    });
  };
  const compare = () => run(async () => setPreview(await request({ type: 'applicationSheetPreview', rows: await applicationLedger().exportEntries(chosen) })));
  const write = (hash: string) =>
    run(async () => {
      const r = await request({ type: 'applicationSheetApply', rows: await applicationLedger().exportEntries(chosen), hash });
      setPreview(null);
      setResult(r);
    });

  const edited = preview?.changes.flatMap((c) => c.cells).filter((x) => x.edited).length ?? 0;
  return (
    <details className="small" data-testid="sheet-export">
      <summary>Export to Google Sheets</summary>
      <div className="stack">
        <div className="muted">Employer, role, requisition, status, dates and reference go to a worksheet named “Applications”. Everyone who can open the spreadsheet can see them.</div>
        {google && !google.configured && <Button size="sm" onClick={() => setPage('settings')}>Set up Google in Settings</Button>}
        {google?.configured && !google.connected && <Button size="sm" disabled={busy} onClick={connect}>Connect Google</Button>}
        {google?.connected && !link && (
          <>
            <Field label="Link of your spreadsheet">
              <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/…" />
            </Field>
            <Button size="sm" disabled={busy || !url.trim()} onClick={() => void run(async () => { setLink(await request({ type: 'applicationSheetLink', url })); setUrl(''); })}>Use this spreadsheet</Button>
          </>
        )}
        {google?.connected && link && (
          <>
            <div className="row wrap">
              <span>Goes to <strong>{link.spreadsheetTitle}</strong></span>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => { await request({ type: 'applicationSheetUnlink' }); setLink(null); setPreview(null); })}>Use another</Button>
            </div>
            {choices.length === 0 && <div className="muted">No sent applications yet.</div>}
            {choices.map((r) => (
              <label key={r.id} className="check-inline">
                <input
                  type="checkbox"
                  checked={!left.has(r.id)}
                  disabled={busy}
                  onChange={(e) => {
                    const next = new Set(left);
                    if (e.target.checked) next.delete(r.id);
                    else next.add(r.id);
                    setLeft(next);
                    setPreview(null);
                  }}
                />
                <span>{r.title} · {r.employer} ({r.status})</span>
              </label>
            ))}
            <Button size="sm" disabled={busy || !chosen.length} onClick={() => void compare()}>Compare with the Sheet</Button>
          </>
        )}
        {busy && <div role="status">Working…</div>}
        {preview && !busy && (
          <div className="stack" data-testid="sheet-preview">
            {preview.newWorksheet && <div>A new worksheet “Applications” is added to <strong>{preview.spreadsheetTitle}</strong>. The other worksheets are not touched.</div>}
            <ul>
              {preview.changes.map((c) => (
                <li key={c.id}>
                  <Badge>{c.kind === 'add' ? 'New row' : 'Update'}</Badge> {c.label}
                  <ul>
                    {c.cells.filter((x) => x.column !== 'Application ID').map((x) => (
                      <li key={x.column}>{x.column}: {x.before && <><s>{x.before}</s> → </>}<strong>{x.after}</strong>{x.edited && <span className="warning-text"> Changed in the Sheet since the last export. This replaces it.</span>}</li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
            {preview.unchanged > 0 && <div className="muted">Already up to date: {preview.unchanged}</div>}
            {preview.notes.map((n) => <div key={n} className="warning-text">{n}</div>)}
            {preview.changes.length > 0
              ? <Button variant="primary" onClick={() => void write(preview.hash)}>Write {preview.changes.length} {preview.changes.length === 1 ? 'row' : 'rows'}{edited > 0 && ` and replace ${edited} edited ${edited === 1 ? 'cell' : 'cells'}`}</Button>
              : <div>Nothing to write.</div>}
          </div>
        )}
        {result && (
          <div role="status" data-testid="sheet-result">
            {result.uncertain
              ? <><Badge tone="warning">Unclear</Badge> Google did not answer clearly. Look at the Sheet, then compare again in five minutes. Nothing is sent twice by itself.</>
              : result.confirmed === result.total
                ? <><Badge tone="success">Written</Badge> {result.confirmed} {result.confirmed === 1 ? 'row' : 'rows'}, read back from the Sheet.</>
                : <><Badge tone="warning">In part</Badge> {result.confirmed} of {result.total} rows are in the Sheet as approved. Compare again to see the rest.</>}
          </div>
        )}
        {error && <div className="result-error" role="alert">{error}</div>}
      </div>
    </details>
  );
}
