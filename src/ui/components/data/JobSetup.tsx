import { useEffect, useState } from 'react';
import { columnLetter } from '../../../integrations/table/a1';
import { describeSource, type TableSourceRef } from '../../../integrations/table/types';
import { variableNames } from '../../../integrations/table/header';
import type { ColumnRole, JobColumn, JobConfig, JobMode, JobPreview, SourceInspection } from '../../../jobs/types';
import { request } from '../../api/client';
import { useBackground } from '../../hooks/useBackground';
import { Button, Card, Field, Input, Select, TextArea, Toggle } from '../primitives';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const colLabel = (i: number, header: string) => `${columnLetter(i)} · ${header || '(no header)'}`;

/** Maps columns to inputs/outputs, chooses the mode and instruction, previews, starts the job. */
export function JobSetup({ source, onCancel }: { source: TableSourceRef; onCancel: () => void }) {
  const { activeTab } = useBackground();
  const [info, setInfo] = useState<SourceInspection | null>(null);
  const [headerRow, setHeaderRow] = useState(1);
  const [columns, setColumns] = useState<JobColumn[]>([]);
  const [mode, setMode] = useState<JobMode>('agent');
  const [instruction, setInstruction] = useState('');
  const [statusColumn, setStatusColumn] = useState<number | 'new'>('new');
  const [urlColumn, setUrlColumn] = useState<number | undefined>();
  const [dedupeColumn, setDedupeColumn] = useState<number | undefined>();
  const [overwrite, setOverwrite] = useState(false);
  const [reprocess, setReprocess] = useState(false);
  const [repeatSteps, setRepeatSteps] = useState(false);
  const [maxRows, setMaxRows] = useState('');
  const [preview, setPreview] = useState<JobPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setInfo(null);
    setError(null);
    request({ type: 'sourceInspect', source })
      .then((i) => {
        setInfo(i);
        setHeaderRow(i.headerRow);
      })
      .catch((e: unknown) => setError(errText(e)));
  }, [source]);

  // Re-derive columns when the header row changes. Columns default to inputs; an existing status column is reused.
  useEffect(() => {
    if (!info) return;
    const headers = (info.rows[headerRow - 1] ?? []).map((h) => h.trim());
    const vars = variableNames(headers);
    const statusIdx = headers.findIndex((h) => h.toLowerCase() === 'agent status');
    setColumns(headers.map((h, i) => ({ index: i + 1, header: h, variable: vars[i]!, role: i === statusIdx || !h ? 'ignore' : 'input' })));
    setStatusColumn(statusIdx >= 0 ? statusIdx + 1 : 'new');
    const urlIdx = headers.findIndex((h) => /url|link|profile|website/i.test(h));
    setUrlColumn(urlIdx >= 0 ? urlIdx + 1 : undefined);
    setPreview(null);
  }, [info, headerRow]);

  const hasOutputs = columns.some((c) => c.role === 'output');
  const config = (): JobConfig => ({
    source,
    headerRow,
    columns: columns.filter((c) => c.role !== 'ignore'),
    mode,
    instruction,
    statusColumn,
    ...(urlColumn && { urlColumn }),
    ...(dedupeColumn && { dedupeColumn }),
    overwrite,
    reprocess,
    ...(mode === 'agent' && repeatSteps && !hasOutputs && { repeatSteps: true }),
    ...(maxRows.trim() && { maxRows: Number(maxRows) }),
    ...(activeTab.tab?.id !== undefined && { tabId: activeTab.tab.id }),
  });

  const act = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const setCol = (index: number, patch: Partial<JobColumn>) => {
    setColumns((cols) => cols.map((c) => (c.index === index ? { ...c, ...patch } : c)));
    setPreview(null);
  };

  if (!info) {
    return (
      <Card title={describeSource(source)}>
        {error ? <div className="result-error small" role="alert">{error}</div> : <div className="muted small">Reading the table…</div>}
        <div className="row end">
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Back
          </Button>
        </div>
      </Card>
    );
  }

  const sample = info.rows[headerRow] ?? [];
  const inputs = columns.filter((c) => c.role === 'input');
  const options = columns.map((c) => (
    <option key={c.index} value={c.index}>
      {colLabel(c.index, c.header)}
    </option>
  ));

  return (
    <>
      <Card title={describeSource(source)} actions={<Button size="sm" variant="ghost" onClick={onCancel}>Change source</Button>}>
        <div className="row">
          <span className="small">{info.rowCount} rows. Header row:</span>
          <Input
            type="number"
            min={1}
            max={Math.min(30, info.rowCount)}
            value={headerRow}
            onChange={(e) => setHeaderRow(Math.max(1, Math.min(info.rows.length, Number(e.target.value) || 1)))}
            aria-label="Header row"
            style={{ width: 70 }}
          />
        </div>
        <table className="audit mapping">
          <thead>
            <tr>
              <th>Column</th>
              <th>Use as</th>
              <th>Variable</th>
            </tr>
          </thead>
          <tbody>
            {columns.map((c) => (
              <tr key={c.index}>
                <td>
                  <div className="truncate">{colLabel(c.index, c.header)}</div>
                  <div className="muted small truncate" title={sample[c.index - 1]}>{sample[c.index - 1] || '—'}</div>
                </td>
                <td>
                  <Select value={c.role} onChange={(e) => setCol(c.index, { role: e.target.value as ColumnRole })} aria-label={`Role of ${c.header || columnLetter(c.index)}`}>
                    <option value="input">Input</option>
                    <option value="output">Output</option>
                    <option value="ignore">Ignore</option>
                  </Select>
                </td>
                <td>
                  <Input value={c.variable} disabled={c.role === 'ignore'} onChange={(e) => setCol(c.index, { variable: e.target.value })} aria-label={`Variable for ${c.header || columnLetter(c.index)}`} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="grid-2">
          <Field label="Status column" hint="Records progress so a later run skips handled rows.">
            <Select value={String(statusColumn)} onChange={(e) => setStatusColumn(e.target.value === 'new' ? 'new' : Number(e.target.value))} aria-label="Status column">
              <option value="new">New “Agent status” column</option>
              {options}
            </Select>
          </Field>
          <Field label="Page to open" hint="For manual review. LinkedIn pages are shown as a link you open yourself.">
            <Select value={urlColumn ?? ''} onChange={(e) => setUrlColumn(e.target.value ? Number(e.target.value) : undefined)} aria-label="URL column">
              <option value="">None</option>
              {options}
            </Select>
          </Field>
          <Field label="Skip duplicates by" hint="Later rows with the same value are skipped.">
            <Select value={dedupeColumn ?? ''} onChange={(e) => setDedupeColumn(e.target.value ? Number(e.target.value) : undefined)} aria-label="Duplicate column">
              <option value="">Don’t check</option>
              {options}
            </Select>
          </Field>
          <Field label="Max rows" hint="Leave empty for all.">
            <Input type="number" min={1} value={maxRows} onChange={(e) => setMaxRows(e.target.value)} aria-label="Max rows" />
          </Field>
        </div>
        <Toggle checked={overwrite} onChange={setOverwrite} label="Replace existing values" description="Off: output cells that already have a value are kept." />
        <Toggle checked={reprocess} onChange={setReprocess} label="Process handled rows again" description="Include rows whose status is done, needs review or skipped." />
      </Card>

      <Card title="For each row">
        <div className="mode-list" role="radiogroup" aria-label="Job mode">
          <label className={`mode ${mode === 'agent' ? 'selected' : ''}`}>
            <input type="radio" name="jobmode" checked={mode === 'agent'} onChange={() => setMode('agent')} />
            <span>
              <span className="mode-title">AI agent</span>
              <span className="mode-desc">Runs your instruction with the row’s values and writes what it finds into the output columns.</span>
            </span>
          </label>
          <label className={`mode ${mode === 'manual' ? 'selected' : ''}`}>
            <input type="radio" name="jobmode" checked={mode === 'manual'} onChange={() => setMode('manual')} />
            <span>
              <span className="mode-title">Manual review</span>
              <span className="mode-desc">Opens each row’s page; you type the output values. No AI involved.</span>
            </span>
          </label>
        </div>
        {mode === 'agent' && (
          <>
            <TextArea rows={4} value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder="e.g. Find the careers page of {{company}} and remember its URL as careers_url" aria-label="Row instruction" />
            <div className="examples">
              {inputs.map((c) => (
                <button key={c.index} type="button" className="chip" onClick={() => setInstruction((s) => `${s}{{${c.variable}}}`)}>
                  {`{{${c.variable}}}`}
                </button>
              ))}
            </div>
            {!hasOutputs && (
              <Toggle
                checked={repeatSteps}
                onChange={setRepeatSteps}
                label="Repeat the first row’s steps without AI"
                description="Use this only when every row needs exactly the same steps. The agent does the first row; the others repeat it and are checked on the page. Approvals still apply. If the page looks different, the agent takes over."
              />
            )}
            <div className="muted small">The plan is made once for all rows{' '}and shown for approval (except in autonomous mode). Output columns: {columns.filter((c) => c.role === 'output').map((c) => c.variable).join(', ') || 'none'}.</div>
          </>
        )}
        <div className="muted small">LinkedIn rows are always handled manually: the job never opens LinkedIn. It waits with a link you click yourself, then you enter the values.</div>
        {preview && (
          <div className="preview" data-testid="job-preview">
            <strong>{preview.toProcess}</strong> row(s) to process
            {preview.processedBefore > 0 && <>, {preview.processedBefore} already handled</>}
            {preview.duplicates.length > 0 && <>, {preview.duplicates.length} duplicate(s) skipped</>}
            {preview.linkedin > 0 && <>, {preview.linkedin} LinkedIn row(s) for manual entry</>}.
          </div>
        )}
        {error && <div className="result-error small" role="alert">{error}</div>}
        <div className="row end">
          <Button size="sm" disabled={busy} onClick={() => void act(async () => setPreview(await request({ type: 'jobPreview', config: config() })))}>
            Preview
          </Button>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void act(async () => void (await request({ type: 'jobCreate', config: config() })))}>
            Start job
          </Button>
        </div>
      </Card>
    </>
  );
}
