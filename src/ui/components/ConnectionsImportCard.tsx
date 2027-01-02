import { useCallback, useEffect, useRef, useState } from 'react';
import { LAWFUL_BASES, type LawfulBasis } from '../../crm/capture';
import { IMPORT_FIELDS, inspectExport, mappingProblem, readExport, type ExportInspection, type ImportField, type ImportMapping } from '../../crm/connections/exportFile';
import type { ImportPreview, ImportView } from '../../crm/connections/importer';
import type { Disposition, ImportReason } from '../../crm/connections/reconcile';
import { request } from '../api/client';
import { Badge, Button, Card, Field, Input, Select, Toggle } from './primitives';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const POLL_MS = 500;

const FIELD_LABEL: Record<ImportField, string> = {
  firstName: 'First name',
  lastName: 'Last name',
  name: 'Full name',
  crmId: 'CRM ID',
  profileUrl: 'Profile link',
  email: 'Email',
  phone: 'Phone',
  company: 'Company',
  role: 'Role',
  location: 'Location',
  website: 'Website',
};

const DISPOSITION_LABEL: Record<Disposition, string> = {
  new: 'New contacts',
  update: 'Existing, with blank cells to fill',
  unchanged: 'Existing, nothing to write',
  duplicate: 'Repeated in the file',
  ambiguous: 'Questions for you',
  excluded: 'Excluded by you earlier',
  rejected: 'Not readable or not matchable',
};

const REASON_LABEL: Record<ImportReason, string> = {
  unterminated_quote: 'an opening quote is never closed',
  text_after_quote: 'text after a closing quote',
  too_many_cells: 'more cells than the header',
  too_long: 'line too long',
  no_identity: 'no profile link or CRM ID',
  invalid_profile_url: 'the link is not a profile link',
  no_worksheet_column: 'the worksheet has no column to match it by',
  excluded_by_owner: 'you skipped or deleted this contact',
  removed_from_worksheet: 'you removed this row after an earlier import',
  keys_conflict_in_file: 'the file links this contact to contradictory CRM IDs or profile links',
  details_conflict_in_file: 'the file supplies different values for a field on the same contact',
  keys_conflict_in_worksheet: 'its CRM ID and profile link do not match one worksheet row',
  duplicate_in_worksheet: 'more than one worksheet row carries this contact',
  same_name: 'same name as a worksheet row, no shared link or ID',
};

const STATUS_LABEL: Record<ImportView['record']['status'], string> = {
  running: 'writing',
  paused: 'paused',
  blocked: 'stopped',
  needs_reconciliation: 'needs checking',
  completed: 'completed',
  cancelled: 'cancelled',
};

const list = (o: Partial<Record<string, number>>) => Object.entries(o).map(([k, n]) => `${k} ${n}`).join(', ');
const total = (o: Partial<Record<string, number>>) => Object.values(o).reduce<number>((a, b) => a + (b ?? 0), 0);
const isoDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

interface Chosen {
  file: File;
  inspection: ExportInspection;
}

/** Import of a connections export the owner downloaded themselves (#358). The file is read here; no page is opened. */
export function ConnectionsImportCard({ hasSheet, syncing }: { hasSheet: boolean; syncing: boolean }) {
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [mapping, setMapping] = useState<ImportMapping>({});
  const [date, setDate] = useState('');
  const [basis, setBasis] = useState<LawfulBasis | ''>('');
  const [confirmed, setConfirmed] = useState(false);
  const [read, setRead] = useState<number | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [newRows, setNewRows] = useState(false);
  const [fills, setFills] = useState(false);
  const [view, setView] = useState<ImportView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const run = useCallback(async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void run(async () => setView(await request({ type: 'crmImportStatus' })));
    return () => abort.current?.abort();
  }, [run]);

  const active = view?.active ?? false;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      request({ type: 'crmImportStatus' }).then(setView).catch((e: unknown) => setError(errText(e)));
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [active]);

  const forgetPreview = () => {
    if (preview) void request({ type: 'crmImportDrop', id: preview.id }).catch(() => undefined);
    setPreview(null);
  };

  const choose = (file: File | undefined) => {
    if (!file) return;
    forgetPreview();
    setChosen(null);
    setConfirmed(false);
    void run(async () => {
      const inspection = await inspectExport(file);
      setChosen({ file, inspection });
      setMapping(inspection.mapping);
      setDate(isoDay(file.lastModified));
    });
  };

  const check = () =>
    run(async () => {
      if (!chosen || !basis) return;
      const stop = new AbortController();
      abort.current = stop;
      let id: string | undefined;
      setRead(0);
      try {
        ({ id } = await request({ type: 'crmImportBegin', start: { sourceDate: { date, origin: date === isoDay(chosen.file.lastModified) ? 'file' : 'owner' }, basis, confirmed } }));
        let batch = 0;
        const stats = await readExport(chosen.file, chosen.inspection, mapping, async (rows) => {
          setRead((await request({ type: 'crmImportRows', id: id!, batch: batch++, rows })).rows);
        }, stop.signal);
        const p = await request({ type: 'crmImportPreview', id, rowsRead: stats.rows });
        setPreview(p);
        setNewRows(false);
        setFills(false);
      } catch (e) {
        if (id) await request({ type: 'crmImportDrop', id }).catch(() => undefined);
        if (!stop.signal.aborted) throw e;
      } finally {
        setRead(null);
      }
    });

  const approve = () =>
    run(async () => {
      setView(await request({ type: 'crmImportApprove', id: preview!.id, newRows, fills }));
      setPreview(null);
      setChosen(null);
      setConfirmed(false);
    });

  const act = (type: 'crmImportPause' | 'crmImportResume' | 'crmImportReconcile' | 'crmImportCancel') => void run(async () => setView(await request({ type })));
  const answer = (line: number, add: boolean) => void run(async () => setView(await request({ type: 'crmImportAnswer', line, add })));

  const headers = chosen?.inspection.headers ?? [];
  const problem = chosen ? mappingProblem(mapping, headers.length) : undefined;
  const status = view?.record.status;
  const unfinished = !!status && status !== 'completed' && status !== 'cancelled';

  return (
    <Card title="Import a connections export">
      <div className="stack" data-testid="crm-connections">
        <p className="muted small">
          Choose the connections CSV you downloaded from your own account. It is read on this computer: no profile is opened and nothing is sent to a model. New contacts and blank cells are written to your CRM worksheet after you approve them.
        </p>
        {error && <p className="result-error small" role="alert">{error}</p>}
        {view && <ImportProgress view={view} busy={busy} act={act} answer={answer} />}

        {!unfinished && (
          <>
            {!hasSheet && <p className="muted small">Choose your CRM worksheet first.</p>}
            <Field label="Connections file (CSV)">
              <input type="file" accept=".csv,text/csv" aria-label="Connections file" disabled={busy || !hasSheet || syncing} onChange={(e) => { choose(e.target.files?.[0]); e.target.value = ''; }} />
            </Field>
          </>
        )}

        {chosen && !preview && (
          <div className="stack small" data-testid="crm-connections-mapping">
            <p className="small"><b>{chosen.file.name}</b>. Check which column holds each field. Fields left unmapped are not read.</p>
            {IMPORT_FIELDS.map((f) => (
              <div key={f} className="row wrap small">
                <label className="small" style={{ minWidth: '10em' }} htmlFor={`crm-import-${f}`}>{FIELD_LABEL[f]}</label>
                <Select id={`crm-import-${f}`} aria-label={`Export column for ${FIELD_LABEL[f]}`} disabled={busy} value={mapping[f] ?? ''} onChange={(e) => { const next = { ...mapping }; if (e.target.value === '') delete next[f]; else next[f] = Number(e.target.value); setMapping(next); }}>
                  <option value="">— not mapped —</option>
                  {headers.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}{chosen.inspection.sample[0]?.[i] ? ` (${chosen.inspection.sample[0][i]!.slice(0, 40)})` : ''}</option>)}
                </Select>
              </div>
            ))}
            {problem && <p className="result-error small" role="alert">{problem}</p>}
            <Field label="Date of the export" hint={date === isoDay(chosen.file.lastModified) ? "From the file's last-modified date on this computer. Change it if you know the real date." : 'As entered by you.'}>
              <Input type="date" value={date} disabled={busy} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Processing basis (your decision)">
              <Select aria-label="Processing basis for the import" value={basis} disabled={busy} onChange={(e) => setBasis(e.target.value as LawfulBasis | '')}>
                <option value="">Choose…</option>
                {LAWFUL_BASES.map((b) => <option key={b} value={b}>{b.replace(/_/g, ' ')}</option>)}
              </Select>
            </Field>
            <Toggle checked={confirmed} onChange={setConfirmed} label="I am authorized to process the contacts in this file" />
            <div className="row end">
              {read !== null && <span className="muted small" role="status">{read.toLocaleString()} rows checked</span>}
              {read !== null && <Button size="sm" variant="ghost" onClick={() => abort.current?.abort()}>Stop</Button>}
              <Button size="sm" variant="primary" disabled={busy || syncing || !!problem || !basis || !confirmed || !date} onClick={() => void check()}>Check against the worksheet</Button>
            </div>
          </div>
        )}

        {preview && (
          <div className="stack small" data-testid="crm-connections-preview">
            <p className="small">
              {preview.summary.rows.toLocaleString()} rows read. Export date {preview.sourceDate.date} ({preview.sourceDate.origin === 'file' ? "the file's last-modified date" : 'entered by you'}). Nothing has been stored or written yet.
            </p>
            <Counts summary={preview.summary} />
            <p className="muted small">
              Email is not in the export for {preview.summary.notInExport.email} of {preview.summary.contacts} contacts, phone for {preview.summary.notInExport.phone}. This does not mean they have none, and no cell is coloured for it.
            </p>
            {total(preview.summary.kept) > 0 && <p className="small">Kept as they are in the worksheet although the export differs: {list(preview.summary.kept)}.</p>}
            {preview.summary.keptEmpty > 0 && <p className="small">{preview.summary.keptEmpty} cell(s) you emptied after an earlier import stay empty.</p>}
            {total(preview.summary.unusable) > 0 && <p className="small">Values left out because they are not valid: {list(preview.summary.unusable)}.</p>}
            {preview.summary.problems.length > 0 && (
              <details>
                <summary>First rows that need attention</summary>
                <ul>{preview.summary.problems.map((p) => <li key={p.line}>Line {p.line}: {REASON_LABEL[p.reason]}</li>)}</ul>
              </details>
            )}
            {preview.summary.samples.length > 0 && (
              <details>
                <summary>First rows to be written</summary>
                <ul>{preview.summary.samples.map((s) => <li key={s.line}>{s.disposition === 'new' ? 'New' : 'Fill'} · {Object.entries(s.values).map(([k, v]) => `${k}: “${v}”`).join(', ')}</li>)}</ul>
              </details>
            )}
            {preview.beyondQueue && <p className="warning-text">The worksheet will hold more than 5,000 rows. The review queue and “Preview changes” only read the first 5,000.</p>}
            {!preview.fits && <p className="warning-text">The new contacts do not fit: an import handles worksheets of up to 20,000 rows.</p>}
            {preview.summary.counts.new > 0 && <Toggle checked={newRows} onChange={setNewRows} label={`Add ${preview.summary.counts.new} new row(s)`} description={`Cells: ${list(preview.summary.newCells)}`} />}
            {preview.summary.counts.update > 0 && <Toggle checked={fills} onChange={setFills} label={`Fill blank cells in ${preview.summary.counts.update} existing row(s)`} description={`Cells: ${list(preview.summary.filledCells)}. A filled cell loses the grey “missing” colour if BrowserAgent set it.`} />}
            {preview.summary.counts.new + preview.summary.counts.update === 0 && <p className="small">Nothing to write.</p>}
            <div className="row end">
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => { forgetPreview(); setChosen(null); }}>Discard</Button>
              <Button size="sm" variant="primary" disabled={busy || syncing || (newRows && !preview.fits) || !(newRows || fills || preview.summary.counts.ambiguous > 0)} onClick={() => void approve()}>
                {newRows || fills ? 'Approve & write' : 'Keep the questions'}
              </Button>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

function Counts({ summary }: { summary: ImportPreview['summary'] }) {
  const reasons = Object.entries(summary.reasons) as [ImportReason, number][];
  return (
    <>
      <ul data-testid="crm-connections-counts">
        {(Object.keys(DISPOSITION_LABEL) as Disposition[]).map((d) => <li key={d} data-disposition={d} data-count={summary.counts[d]}>{DISPOSITION_LABEL[d]}: <b>{summary.counts[d]}</b></li>)}
      </ul>
      {reasons.length > 0 && <p className="muted small">Reasons: {reasons.map(([r, n]) => `${REASON_LABEL[r]} (${n})`).join('; ')}.</p>}
    </>
  );
}

function ImportProgress({ view, busy, act, answer }: { view: ImportView; busy: boolean; act: (type: 'crmImportPause' | 'crmImportResume' | 'crmImportReconcile' | 'crmImportCancel') => void; answer: (line: number, add: boolean) => void }) {
  const { record, active, done, questions } = view;
  const { status } = record;
  const open = status !== 'completed' && status !== 'cancelled';
  return (
    <div className="stack small" data-testid="crm-connections-progress">
      <p className="small">
        Import of {record.sourceDate.date}: <Badge tone={status === 'completed' ? 'success' : status === 'blocked' || status === 'needs_reconciliation' ? 'warning' : 'neutral'}><span data-testid="crm-connections-status">{STATUS_LABEL[status]}</span></Badge> {done} of {record.approved} rows done
        {total(record.results) > 0 && ` (${Object.entries(record.results).map(([k, n]) => `${n} ${k.replace(/_/g, ' ')}`).join(', ')})`}.
      </p>
      {active && <progress max={record.approved} value={done} aria-label="Import progress" />}
      {record.blockedReason && <p className="warning-text">{record.blockedReason}</p>}
      {record.notWritten.length > 0 && (
        <details>
          <summary>Rows not written</summary>
          <ul>{record.notWritten.map((r) => <li key={r.line}>Line {r.line}: {r.result.replace(/_/g, ' ')}. {r.detail}</li>)}</ul>
          <p className="muted small">Choose the same file again to retry them: rows already written are recognised and not written twice.</p>
        </details>
      )}
      <div className="row wrap">
        {active && <Button size="sm" onClick={() => act('crmImportPause')}>Pause</Button>}
        {!active && (status === 'paused' || status === 'blocked') && <Button size="sm" variant="primary" disabled={busy} onClick={() => act('crmImportResume')}>Resume</Button>}
        {!active && status === 'needs_reconciliation' && <Button size="sm" variant="primary" disabled={busy} onClick={() => act('crmImportReconcile')}>Check the sheet (reconcile)</Button>}
        {!active && open && status !== 'needs_reconciliation' && <Button size="sm" variant="ghost" disabled={busy} title="Rows already written stay; nothing else is written." onClick={() => act('crmImportCancel')}>Cancel import</Button>}
      </div>
      {questions.total > 0 && (
        <div className="stack small" data-testid="crm-connections-questions">
          <b>{questions.total} question(s)</b>
          {questions.rows.map((q) => (
            <div key={q.line} className="row wrap small">
              <span>{q.name || `Line ${q.line}`}{q.reason && `: ${REASON_LABEL[q.reason]}`}{q.rowHint && ` (worksheet row ${q.rowHint})`}</span>
              {q.canAdd && <Button size="sm" disabled={busy || active} onClick={() => answer(q.line, true)}>Another person: add</Button>}
              <Button size="sm" variant="ghost" disabled={busy || active} onClick={() => answer(q.line, false)}>Leave out</Button>
            </div>
          ))}
          <p className="muted small">If it is the same person, add the profile link to that worksheet row yourself, then choose the file again. Contacts are never merged by name.</p>
        </div>
      )}
    </div>
  );
}
