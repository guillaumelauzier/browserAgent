import { useCallback, useEffect, useState } from 'react';
import { CAPTURE_SOURCES, LAWFUL_BASES, suggestFromPaste, type CaptureSource, type FieldError, type LawfulBasis } from '../../crm/capture';
import { profileLink } from '../../crm/guard';
import type { FieldApproval } from '../../crm/plan';
import type { CrmView, ReviewAction } from '../../crm/service';
import type { SyncJob } from '../../crm/sync';
import { CONTACT_FIELDS, REVIEW_OUTCOMES, type ContactField, type ReviewOutcome } from '../../crm/types';
import type { SpreadsheetInfo } from '../../integrations/google-sheets/SheetsClient';
import { request } from '../api/client';
import { Badge, Button, Card, Empty, Field, Input, Select, TextArea, Toggle } from '../components/primitives';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const OUTCOME_LABEL: Record<ReviewOutcome, string> = {
  contact_info_found: 'Contact info found',
  no_contact_info: 'No contact info available',
  profile_unavailable: 'Profile unavailable / deleted (confirmed)',
  login_wall: 'Login wall (not verified)',
  rate_limited: 'Rate limited (not verified)',
  permission_error: 'Permission error (not verified)',
  transient_error: 'Temporary error (not verified)',
};

const FIELD_LABEL: Record<ContactField, string> = { name: 'Name', company: 'Company', role: 'Role', location: 'Professional location', email: 'Business email', phone: 'Business phone', website: 'Website' };

/**
 * CRM enrichment (#70). LinkedIn is manual-only: "Open profile" is a plain
 * link you click; you read the page and type what you are authorized to keep.
 * The extension never opens, reads or clicks LinkedIn itself.
 */
export function CrmPage() {
  const [view, setView] = useState<CrmView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [job, setJob] = useState<SyncJob | null>(null);

  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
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
  }, []);

  useEffect(() => {
    void run(async () => {
      const v = await request({ type: 'crmView' });
      setView(v);
      setJob(v.jobs[0] ?? null);
    });
  }, [run]);

  if (!view) return <div className="page">{error ? <p className="result-error small">{error}</p> : <p className="muted">Loading…</p>}</div>;

  const item = view.queue.find((q) => q.id === selected);

  return (
    <div className="page" data-testid="crm-page">
      <Card title="CRM enrichment">
        <p className="muted small">
          LinkedIn is manual-only: open each profile yourself, then record what you saw and type the professional details you are authorized to keep. Nothing is read from LinkedIn and nothing is written to your sheet without your approval.
        </p>
        {error && <p className="result-error small" role="alert">{error}</p>}
        {notice && <p className="muted small" role="status">{notice}</p>}
      </Card>

      <SheetSetup view={view} busy={busy} run={run} onView={setView} />

      <Card
        title={`Review queue (${view.queue.length})`}
        actions={
          <Button size="sm" disabled={busy || !view.config.sheet} onClick={() => void run(async () => {
            const r = await request({ type: 'crmImport' });
            setView(r.view);
            setNotice(`${r.added} new, ${r.kept} kept${r.issues.length ? `, ${r.issues.length} row(s) need attention (${[...new Set(r.issues.map((i) => i.problem.replace(/_/g, ' ')))].join(', ')})` : ''}.`);
          })}>
            Import from sheet
          </Button>
        }
      >
        <div className="row wrap small muted">
          <span>Pending {view.counts.pending}</span>·<span>Reviewed {view.counts.reviewed}</span>·<span>Unavailable {view.counts.unavailable}</span>·<span>Skipped {view.counts.skipped}</span>
        </div>
        {view.queue.length === 0 ? (
          <Empty title="No contacts yet">Choose your CRM sheet, then import.</Empty>
        ) : (
          <ul className="task-list" data-testid="crm-queue">
            {view.queue.map((q) => {
              const link = profileLink(q.profileUrl);
              return (
                <li key={q.id} className="task-row">
                  <button type="button" className="task-row-main" onClick={() => setSelected(q.id)} aria-pressed={selected === q.id}>
                    <span className="truncate">{q.displayName || `Row ${q.rowHint}`}</span>
                    <span className="muted small">{q.statusText}{q.hasCapture ? ' · details captured' : ''}{q.profileUrlProblem ? ` · link: ${q.profileUrlProblem}` : ''}</span>
                  </button>
                  <Badge tone={q.status === 'reviewed' ? 'success' : q.status === 'unavailable' ? 'danger' : q.status === 'skipped' ? 'neutral' : 'warning'}>{q.status}</Badge>
                  {link && (
                    <a className="btn btn-ghost btn-sm" href={link.href} target={link.target} rel={link.rel}>
                      Open profile
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {item && <ReviewPanel key={item.id} item={item} busy={busy} run={run} onView={setView} />}

      <SyncPanel job={job} busy={busy} run={run} onJob={setJob} hasSheet={!!view.config.sheet} />

      <Card title="Your data">
        <p className="muted small">Kept only in this browser. Captures are deleted after {view.config.retention.days} day(s).</p>
        <div className="row wrap">
          <Button size="sm" disabled={busy} onClick={() => void run(async () => {
            const r = await request({ type: 'crmExport' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([r.csv], { type: 'text/csv' }));
            a.download = r.name;
            a.click();
            URL.revokeObjectURL(a.href);
          })}>Export captures (CSV)</Button>
          {item && <Button size="sm" variant="danger" disabled={busy} onClick={() => void run(async () => { setView(await request({ type: 'crmDeleteContact', contactId: item.id })); setSelected(null); })}>Delete this contact's local data</Button>}
          <Button size="sm" variant="danger" disabled={busy} onClick={() => { if (confirm('Delete all local CRM data?')) void run(async () => { setView(await request({ type: 'crmWipe' })); setJob(null); }); }}>Delete all CRM data</Button>
        </div>
      </Card>
    </div>
  );
}

type Run = <T>(fn: () => Promise<T>) => Promise<T | undefined>;

function SheetSetup({ view, busy, run, onView }: { view: CrmView; busy: boolean; run: Run; onView: (v: CrmView) => void }) {
  const [url, setUrl] = useState('');
  const [info, setInfo] = useState<SpreadsheetInfo | null>(null);
  const [sheetId, setSheetId] = useState<number | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [days, setDays] = useState(String(view.config.retention.days));
  const [taxonomy, setTaxonomy] = useState(JSON.stringify(view.config.taxonomy, null, 2));
  const s = view.config.sheet;
  return (
    <Card title="CRM sheet">
      {s && <p className="small">Using <b>{s.spreadsheetTitle ?? 'spreadsheet'}</b> › {s.sheetTitle}</p>}
      <Field label="Spreadsheet link" hint="Your own CRM. Connect Google in the Data tab first.">
        <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/…" />
      </Field>
      <div className="row wrap">
        <Button size="sm" disabled={busy || !url.trim()} onClick={() => void run(async () => {
          const i = await request({ type: 'sheetsOpen', url });
          setInfo(i);
          setSheetId(i.sheets[0]?.sheetId ?? null);
        })}>Open</Button>
        {info && (
          <>
            <Select aria-label="Worksheet" value={sheetId ?? ''} onChange={(e) => setSheetId(Number(e.target.value))}>
              {info.sheets.map((w) => <option key={w.sheetId} value={w.sheetId}>{w.title}</option>)}
            </Select>
            <Button size="sm" variant="primary" disabled={busy || sheetId === null} onClick={() => void run(async () => onView(await request({ type: 'crmConfigure', sheet: { url, sheetId: sheetId! } })))}>Use this worksheet</Button>
          </>
        )}
      </div>
      {(info || s) && (
        <div className="row wrap">
          <Input aria-label="New worksheet name" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder="Or create a new worksheet…" />
          <Button size="sm" disabled={busy || !newTitle.trim()} onClick={() => void run(async () => {
            onView(await request({ type: 'crmCreateWorksheet', title: newTitle, ...(info && url.trim() && { url }) }));
            setNewTitle('');
          })}>Create worksheet</Button>
          <span className="muted small">Adds a worksheet with the mapped header row. An existing name is refused; nothing is overwritten.</span>
        </div>
      )}
      <details>
        <summary className="small">Mapping, ICP segments and retention</summary>
        <p className="muted small">
          Columns: {Object.entries(view.config.schema.columns).map(([k, h]) => `${k} → "${h}"`).join(', ')}
        </p>
        <Field label="Keep captured details (days)">
          <Input type="number" min={1} max={3650} value={days} onChange={(e) => setDays(e.target.value)} />
        </Field>
        <Field label="ICP segments (JSON)" hint="Professional criteria only (role, industry, seniority, company size, geography, investment focus). Sensitive traits are refused.">
          <TextArea rows={6} value={taxonomy} onChange={(e) => setTaxonomy(e.target.value)} />
        </Field>
        <Button size="sm" disabled={busy} onClick={() => void run(async () => onView(await request({ type: 'crmConfigure', retentionDays: Number(days), taxonomy: JSON.parse(taxonomy) })))}>Save settings</Button>
      </details>
    </Card>
  );
}

function ReviewPanel({ item, busy, run, onView }: { item: CrmView['queue'][number]; busy: boolean; run: Run; onView: (v: CrmView) => void }) {
  const [outcome, setOutcome] = useState<ReviewOutcome>('contact_info_found');
  const [fields, setFields] = useState<Partial<Record<ContactField, string>>>({});
  const [paste, setPaste] = useState('');
  const [source, setSource] = useState<CaptureSource>('manual_entry');
  const [basis, setBasis] = useState<LawfulBasis | ''>('');
  const [confirmed, setConfirmed] = useState(false);
  const [errors, setErrors] = useState<FieldError[]>([]);
  const review = (action: ReviewAction) => void run(async () => onView(await request({ type: 'crmReview', contactId: item.id, action })));
  const sugg = paste.trim() ? suggestFromPaste(paste) : null;
  return (
    <Card title={`Review: ${item.displayName || `row ${item.rowHint}`}`}>
      <div data-testid="crm-review">
        <Field label="What did you see when you opened the profile?">
          <Select aria-label="Review outcome" value={outcome} onChange={(e) => setOutcome(e.target.value as ReviewOutcome)}>
            {REVIEW_OUTCOMES.map((o) => <option key={o} value={o}>{OUTCOME_LABEL[o]}</option>)}
          </Select>
        </Field>
        <div className="row wrap">
          <Button size="sm" disabled={busy} onClick={() => review(outcome)}>Record outcome</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => review('skip')}>Skip</Button>
          {item.status !== 'pending' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => review('reopen')}>Reopen</Button>}
        </div>
        <h3 className="small">Professional contact details</h3>
        {CONTACT_FIELDS.map((f) => (
          <Field key={f} label={FIELD_LABEL[f]}>
            <Input value={fields[f] ?? ''} onChange={(e) => setFields({ ...fields, [f]: e.target.value })} />
          </Field>
        ))}
        <Field label="Paste text you copied (optional)" hint="Only suggestions; nothing is saved until you fill a field.">
          <TextArea rows={3} value={paste} onChange={(e) => { setPaste(e.target.value); setSource('manual_paste'); }} />
        </Field>
        {sugg && (
          <div className="row wrap small">
            {sugg.emails.map((v) => <Button key={v} size="sm" variant="ghost" onClick={() => setFields({ ...fields, email: v })}>Use {v}</Button>)}
            {sugg.phones.map((v) => <Button key={v} size="sm" variant="ghost" onClick={() => setFields({ ...fields, phone: v })}>Use {v}</Button>)}
            {sugg.websites.map((v) => <Button key={v} size="sm" variant="ghost" onClick={() => setFields({ ...fields, website: v })}>Use {v}</Button>)}
          </div>
        )}
        <Field label="Source">
          <Select aria-label="Source" value={source} onChange={(e) => setSource(e.target.value as CaptureSource)}>
            {CAPTURE_SOURCES.map((s) => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
          </Select>
        </Field>
        <Field label="Processing basis (your decision)">
          <Select aria-label="Processing basis" value={basis} onChange={(e) => setBasis(e.target.value as LawfulBasis)}>
            <option value="">Choose…</option>
            {LAWFUL_BASES.map((b) => <option key={b} value={b}>{b.replace(/_/g, ' ')}</option>)}
          </Select>
        </Field>
        <Toggle checked={confirmed} onChange={setConfirmed} label="I am authorized to process these professional details" />
        {errors.length > 0 && <ul className="result-error small">{errors.map((e) => <li key={e.field}>{e.field}: {e.message}</li>)}</ul>}
        <div className="row end">
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void run(async () => {
            const r = await request({ type: 'crmCapture', input: { contactId: item.id, fields, source, ...(basis && { lawfulBasis: basis }), ownerConfirmed: confirmed } });
            if (r.ok) {
              setErrors([]);
              onView(r.view);
            } else setErrors(r.errors);
          })}>Save details</Button>
        </div>
      </div>
    </Card>
  );
}

function SyncPanel({ job, busy, run, onJob, hasSheet }: { job: SyncJob | null; busy: boolean; run: Run; onJob: (j: SyncJob) => void; hasSheet: boolean }) {
  const [approved, setApproved] = useState<Record<string, boolean>>({});
  const [overwrite, setOverwrite] = useState<Record<string, boolean>>({});
 const [formatting, setFormatting] = useState(false);
  const [addRow, setAddRow] = useState<Record<string, boolean>>({});
  const k = (contactId: string, key: string) => `${contactId}|${key}`;
  const act = (type: 'crmPause' | 'crmResume' | 'crmReconcile' | 'crmCancel') => void run(async () => onJob(await request({ type, jobId: job!.id })));
  return (
    <Card
      title="Sync to sheet"
      actions={<Button size="sm" disabled={busy || !hasSheet} onClick={() => void run(async () => { setApproved({}); setOverwrite({}); setAddRow({}); onJob(await request({ type: 'crmPreview' })); })}>Preview changes</Button>}
    >
      {!job ? (
        <p className="muted small">Preview shows every proposed change per field. Nothing is written until you approve.</p>
      ) : (
        <div data-testid="crm-sync">
          <p className="small">
            Status: <b data-testid="crm-sync-status">{job.status.replace(/_/g, ' ')}</b>
            {job.blockedReason && <span className="warning-text"> — {job.blockedReason}</span>}
          </p>
          {job.issues.length > 0 && <p className="muted small">{job.issues.length} contact(s) not written: {[...new Set(job.issues.map((i) => i.problem.replace(/_/g, ' ')))].join(', ')}.</p>}
          {job.status === 'awaiting_approval' && (
            <>
              {job.plans.length === 0 && !(job.appends ?? []).length && <p className="muted small">Nothing to change.</p>}
              {job.plans.map((p) => (
                <div key={p.contactId} className="stack small">
                  <div className="small"><b>Row {p.row}</b>{p.formatPreview.length > 0 && <span className="muted"> · formatting: {p.formatPreview.map((f) => `${f.key} ${f.action === 'apply' ? f.color : 'clear'}`).join(', ')}</span>}</div>
                  {p.changes.filter((c) => c.kind !== 'unchanged').map((c) => (
                    <div key={c.key} className="row wrap small">
                      <label>
                        <input type="checkbox" checked={!!approved[k(p.contactId, c.key)]} onChange={(e) => setApproved({ ...approved, [k(p.contactId, c.key)]: e.target.checked })} /> {c.key}: “{c.before || '—'}” → “{c.after}”
                      </label>
                      {c.kind === 'overwrite' && !['reviewStatus', 'lastVerified'].includes(c.key) && (
                        <label className="warning-text">
                          <input type="checkbox" checked={!!overwrite[k(p.contactId, c.key)]} onChange={(e) => setOverwrite({ ...overwrite, [k(p.contactId, c.key)]: e.target.checked })} /> replace existing value
                        </label>
                      )}
                    </div>
                  ))}
                </div>
              ))}
              {(job.appends ?? []).map((p) => (
                <div key={p.contactId} className="stack small" data-testid="crm-new-row">
                  <label className="small">
                    <input type="checkbox" checked={!!addRow[p.contactId]} onChange={(e) => setAddRow({ ...addRow, [p.contactId]: e.target.checked })} /> <b>New row</b> (not in the sheet) — add it
                  </label>
                  {p.changes.map((c) => (
                    <div key={c.key} className="row wrap small">
                      {['crmId', 'profileUrl'].includes(c.key) ? (
                        <span className="muted">{c.key}: “{c.after}” (identifies the row; always written)</span>
                      ) : (
                        <label>
                          <input type="checkbox" disabled={!addRow[p.contactId]} checked={!!approved[k(p.contactId, c.key)]} onChange={(e) => setApproved({ ...approved, [k(p.contactId, c.key)]: e.target.checked })} /> {c.key}: “{c.after}”
                        </label>
                      )}
                    </div>
                  ))}
                </div>
              ))}
              <Toggle checked={formatting} onChange={setFormatting} label="Apply review colours" description="Grey: no contact info confirmed. Red: profile confirmed unavailable. Never for login walls or errors." />
              <div className="row end">
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => act('crmCancel')}>Discard</Button>
                <Button size="sm" variant="primary" disabled={busy} onClick={() => void run(async () => {
                  const append = (job.appends ?? []).filter((p) => addRow[p.contactId]).map((p) => p.contactId);
                  const rows = [...job.plans, ...(job.appends ?? []).filter((p) => addRow[p.contactId])];
                  const approvals: FieldApproval[] = rows.flatMap((p) => p.changes.filter((c) => approved[k(p.contactId, c.key)]).map((c) => ({ contactId: p.contactId, key: c.key, approved: true, ...(overwrite[k(p.contactId, c.key)] && { allowOverwrite: true }) })));
                  onJob(await request({ type: 'crmApprove', jobId: job.id, approvals, formatting, append }));
                })}>Approve & write</Button>
              </div>
            </>
          )}
          {job.results.length > 0 && (
            <p className="small">
              {(['verified', 'conflict', 'not_applied', 'failed', 'uncertain', 'skipped'] as const).map((r) => ({ r, n: job.results.filter((x) => x.result === r).length })).filter((x) => x.n).map((x) => `${x.n} ${x.r.replace(/_/g, ' ')}`).join(' · ')}
            </p>
          )}
          <div className="row wrap">
            {job.status === 'running' && <Button size="sm" onClick={() => act('crmPause')}>Pause</Button>}
            {(job.status === 'paused' || job.status === 'blocked') && <Button size="sm" disabled={busy} onClick={() => act('crmResume')}>Resume</Button>}
            {job.status === 'needs_reconciliation' && <Button size="sm" variant="primary" disabled={busy} onClick={() => act('crmReconcile')}>Check the sheet (reconcile)</Button>}
          </div>
        </div>
      )}
    </Card>
  );
}
