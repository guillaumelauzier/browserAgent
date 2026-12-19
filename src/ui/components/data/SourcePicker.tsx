import { useEffect, useRef, useState } from 'react';
import type { GoogleAuthStatus } from '../../../integrations/google-sheets/GoogleAuth';
import type { DriveFile, SpreadsheetInfo } from '../../../integrations/google-sheets/SheetsClient';
import type { TableSourceRef } from '../../../integrations/table/types';
import type { LocalTableSummary } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { requestGooglePermissions } from '../../api/googlePermissions';
import { useBackground } from '../../hooks/useBackground';
import { Button, Card, Empty, Field, Input, Select } from '../primitives';
import { ExportWarning } from '../ExportWarning';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function GoogleSource({ onPick }: { onPick: (ref: TableSourceRef) => void }) {
  const { setPage } = useBackground();
  const [status, setStatus] = useState<GoogleAuthStatus | null>(null);
  const [url, setUrl] = useState('');
  const [sheet, setSheet] = useState<SpreadsheetInfo | null>(null);
  const [files, setFiles] = useState<DriveFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    request({ type: 'googleStatus' }).then(setStatus).catch((e: unknown) => setError(errText(e)));
  }, []);

  const run = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setError(null);
    setBusy(true);
    try {
      return await fn();
    } catch (e) {
      setError(errText(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const connect = (browse = false) => {
    const granted = requestGooglePermissions();
    void run(async () => {
      if (!(await granted)) throw new Error('Google access was not granted.');
      setStatus(await request({ type: 'googleConnect', browse }));
      if (browse) setFiles(await request({ type: 'sheetsList' }));
    });
  };

  const open = (target: string) =>
    void run(async () => {
      setSheet(await request({ type: 'sheetsOpen', url: target }));
      setFiles(null);
    });

  if (!status) return <div className="muted small">Checking Google sign-in…</div>;
  if (!status.configured) {
    return (
      <div className="stack">
        <div className="small">Google sign-in needs an OAuth client ID. Set it up once in Settings.</div>
        <div className="row end">
          <Button size="sm" variant="primary" onClick={() => setPage('settings')}>
            Open settings
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="stack">
      {!status.connected ? (
        <div className="row">
          <span className="small">Not connected.</span>
          <span style={{ flex: 1 }} />
          <Button size="sm" variant="primary" disabled={busy} onClick={() => connect(false)}>
            Connect Google
          </Button>
        </div>
      ) : (
        <>
          <div className="row">
            <span className="small">Google connected.</span>
            <span style={{ flex: 1 }} />
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => connect(true)}>
              Browse my sheets
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => setStatus(await request({ type: 'googleDisconnect' })))}>
              Disconnect
            </Button>
          </div>
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              if (url.trim()) open(url);
            }}
          >
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Paste a Google Sheets link" aria-label="Spreadsheet link" />
            <Button type="submit" size="sm" disabled={busy || !url.trim()}>
              Open
            </Button>
          </form>
          {files && (
            <ul className="task-list">
              {files.length === 0 && <li className="muted small">No spreadsheets found.</li>}
              {files.map((f) => (
                <li key={f.id} className="task-row">
                  <button type="button" className="task-row-main" onClick={() => open(f.id)}>
                    <span className="truncate">{f.name}</span>
                    {f.modifiedTime && <span className="muted small">{new Date(f.modifiedTime).toLocaleDateString()}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {sheet && (
            <Field label={`Worksheet in “${sheet.title}”`}>
              <Select
                defaultValue=""
                aria-label="Worksheet"
                onChange={(e) => {
                  const s = sheet.sheets.find((x) => String(x.sheetId) === e.target.value);
                  if (s) onPick({ kind: 'sheets', spreadsheetId: sheet.spreadsheetId, spreadsheetTitle: sheet.title, sheetId: s.sheetId, sheetTitle: s.title });
                }}
              >
                <option value="" disabled>
                  Choose a worksheet…
                </option>
                {sheet.sheets.map((s) => (
                  <option key={s.sheetId} value={s.sheetId}>
                    {s.title} ({s.rowCount} rows)
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </>
      )}
      {error && <div className="result-error small" role="alert">{error}</div>}
    </div>
  );
}

function download(name: string, text: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5_000);
}

function LocalSource({ onPick }: { onPick: (ref: TableSourceRef) => void }) {
  const [tables, setTables] = useState<LocalTableSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  /** The table waiting for the private-data confirmation before its CSV downloads (#44). */
  const [pendingExport, setPendingExport] = useState<string | null>(null);
  const load = () => void request({ type: 'tablesList' }).then(setTables).catch((e: unknown) => setError(errText(e)));
  useEffect(load, []);

  const importFile = async (f: File) => {
    setError(null);
    try {
      const t = await request({ type: 'tableImport', name: f.name, text: await f.text() });
      load();
      onPick({ kind: 'local', tableId: t.id, name: t.name });
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <div className="stack">
      <div className="row">
        <span className="small muted">Tables are stored only in this browser.</span>
        <span style={{ flex: 1 }} />
        <input
          ref={file}
          type="file"
          accept=".csv,.tsv,.txt,text/csv"
          hidden
          aria-label="CSV file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void importFile(f);
            e.target.value = '';
          }}
        />
        <Button size="sm" variant="primary" onClick={() => file.current?.click()}>
          Import CSV
        </Button>
      </div>
      {tables && tables.length === 0 && <Empty title="No local tables">Import a CSV file to work without Google.</Empty>}
      {tables && tables.length > 0 && (
        <ul className="task-list">
          {tables.map((t) => (
            <li key={t.id} className="task-row">
              <button type="button" className="task-row-main" onClick={() => onPick({ kind: 'local', tableId: t.id, name: t.name })}>
                <span className="truncate">{t.name}</span>
                <span className="muted small">
                  {t.rows} rows · {t.columns} columns
                </span>
              </button>
              <Button size="sm" variant="ghost" disabled={pendingExport !== null} onClick={() => setPendingExport(t.id)}>
                Export
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Delete ${t.name}`}
                onClick={() => {
                  if (confirm(`Delete the local table "${t.name}"?`)) void request({ type: 'tableDelete', id: t.id }).then(load).catch((e: unknown) => setError(errText(e)));
                }}
              >
                ×
              </Button>
            </li>
          ))}
        </ul>
      )}
      {pendingExport && (
        <ExportWarning
          onConfirm={() => {
            const id = pendingExport;
            setPendingExport(null);
            void request({ type: 'tableExport', id }).then((r) => download(r.name, r.csv)).catch((e: unknown) => setError(errText(e)));
          }}
          onCancel={() => setPendingExport(null)}
        />
      )}
      {error && <div className="result-error small" role="alert">{error}</div>}
    </div>
  );
}

export function SourcePicker({ onPick }: { onPick: (ref: TableSourceRef) => void }) {
  const [kind, setKind] = useState<'sheets' | 'local'>('sheets');
  return (
    <Card title="Data source">
      <div className="segmented" role="tablist" aria-label="Source type">
        <button type="button" role="tab" aria-selected={kind === 'sheets'} className={kind === 'sheets' ? 'active' : ''} onClick={() => setKind('sheets')}>
          Google Sheets
        </button>
        <button type="button" role="tab" aria-selected={kind === 'local'} className={kind === 'local' ? 'active' : ''} onClick={() => setKind('local')}>
          CSV file
        </button>
      </div>
      {kind === 'sheets' ? <GoogleSource onPick={onPick} /> : <LocalSource onPick={onPick} />}
    </Card>
  );
}
