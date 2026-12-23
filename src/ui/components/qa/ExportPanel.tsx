import { useState } from 'react';
import type { ReportFile, ReportFormat } from '../../../qa/report/export';
import type { ReportFilter } from '../../../qa/report/view';
import { request } from '../../api/client';
import { ExportWarning } from '../ExportWarning';
import { Button, Field, Select } from '../primitives';
import { download, errText } from '../research/labels';

const LABELS: Record<ReportFormat, string> = {
  markdown: 'Markdown',
  html: 'Web page, for printing or PDF',
  json: 'JSON, can be imported again',
  csv: 'CSV, retest queue',
};

/** Shows the exact file first; only Download saves it. The parent remounts this when the report changes. */
export function ExportPanel({ runId, filter, filtered }: { runId: string; filter: ReportFilter; filtered: boolean }) {
  const [format, setFormat] = useState<ReportFormat>('markdown');
  const [file, setFile] = useState<ReportFile | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const preview = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      setFile(await request({ type: 'qaReportExport', runId, filter, format }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <Field label="Format">
        <Select
          value={format}
          disabled={busy}
          onChange={(e) => {
            setFormat(e.target.value as ReportFormat);
            setFile(null);
            setMessage(null);
          }}
        >
          {(Object.keys(LABELS) as ReportFormat[]).map((f) => (
            <option key={f} value={f}>
              {LABELS[f]}
            </option>
          ))}
        </Select>
      </Field>
      {format === 'html' && <div className="muted small">For a PDF, open the saved file and choose Print, then Save as PDF.</div>}
      {format === 'json' && filtered && <div className="small">The JSON file always holds the whole run. The filter is only noted in it.</div>}
      <div className="row">
        <Button size="sm" disabled={busy} onClick={() => void preview()}>
          Preview export
        </Button>
      </div>
      {error && (
        <div className="error-text" role="alert">
          {error}
        </div>
      )}
      {file && (
        <>
          <div className="small">
            Preview of {file.name}. Private data was removed automatically. Names of people or companies can remain, so read it before you share it.
          </div>
          {format === 'html' ? (
            <iframe className="qa-preview" title="Export preview" sandbox="" srcDoc={file.text} />
          ) : (
            <pre className="text-out" tabIndex={0} role="region" aria-label="Export preview">
              {file.text}
            </pre>
          )}
          <ExportWarning
            onConfirm={() => {
              download(file.name, file.text, file.type);
              setFile(null);
              setMessage(`Saved ${file.name}.`);
            }}
            onCancel={() => setFile(null)}
          />
        </>
      )}
      <div role="status" className="small">
        {message}
      </div>
    </div>
  );
}
