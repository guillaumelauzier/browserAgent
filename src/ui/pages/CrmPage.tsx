import { useCallback, useEffect, useState } from 'react';
import { CAPTURE_SOURCES, LAWFUL_BASES, suggestFromPaste, type CaptureSource, type ContactCapture, type FieldError, type LawfulBasis } from '../../crm/capture';
import { profileLink } from '../../crm/guard';
import { MAX_DESTINATIONS, type DestinationSpec } from '../../crm/distribution';
import { FIT_STATUSES, type FitStatus } from '../../crm/fitRules';
import type { IcpTaxonomy } from '../../crm/icp';
import { describeFit, type ContactFit } from '../../crm/projectIcp';
import type { FieldApproval, FieldChange } from '../../crm/plan';
import type { CrmView, ReviewAction } from '../../crm/service';
import { describeSchemaProblem, resolveSchema, suggestMapping, type CrmSchema } from '../../crm/schema';
import type { SyncJob } from '../../crm/sync';
import { CONTACT_FIELDS, CRM_COLUMN_KEYS, EXTENSION_OWNED_KEYS, REVIEW_OUTCOMES, type ContactField, type CrmColumnKey, type ReviewOutcome } from '../../crm/types';
import type { SpreadsheetInfo } from '../../integrations/google-sheets/SheetsClient';
import { request } from '../api/client';
import { Badge, Button, Card, Empty, Field, Input, Select, TextArea, Toggle } from '../components/primitives';
import { ConnectionsImportCard } from '../components/ConnectionsImportCard';
import { CrmMarketingCard } from '../components/CrmMarketingCard';
import { GoogleStatusNotice } from '../components/google/GoogleStatusNotice';
import { ConfirmedExportButton } from '../components/ExportWarning';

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

const COLUMN_LABEL: Record<CrmColumnKey, string> = {
  crmId: 'CRM ID',
  profileUrl: 'LinkedIn profile',
  ...FIELD_LABEL,
  industry: 'Industry (ICP input)',
  companySize: 'Company size (ICP input)',
  investmentFocus: 'Investment focus (ICP input)',
  companyStage: 'Company stage (ICP input)',
  needs: 'Professional needs (ICP input)',
  languages: 'Working languages (ICP input)',
  decisionContext: 'Decision context (ICP input)',
  objections: 'Objections (ICP input)',
  goals: 'Goals (ICP input)',
  icpTags: 'ICP tags',
  icpRationale: 'ICP rationale',
  source: 'Source',
  lastVerified: 'Last verified',
  reviewStatus: 'Review status',
};

/** How often the panel checks a running sync (it runs in the background so Pause stays reachable). */
const POLL_MS = 500;


/**
 * Account isolation (#5 item 9): when the connected Google account is not
 * the one this CRM is set up for, or a configuration from before account
 * binding was never confirmed, CRM sync is paused until the owner decides.
 * No e-mail address is shown here (Settings shows the connected one).
 */
function AccountHoldNotice({ view, busy, run, onView }: { view: CrmView; busy: boolean; run: <T>(fn: () => Promise<T>) => Promise<T | undefined>; onView: (v: CrmView) => void }) {
  const status = view.account?.status;
  if (status !== 'mismatch' && status !== 'unbound') return null;
  const mismatch = status === 'mismatch';
  const confirmText = mismatch
    ? 'Use the connected Google account for this CRM? Sync jobs prepared with the other account are discarded; your review queue and captures are kept.'
    : 'Use the connected Google account for this CRM configuration?';
  return (
    <div className="result-error small" role="alert" data-testid="crm-account-hold" data-status={status}>
      <p>
        {mismatch
          ? 'CRM sync is paused: the connected Google account is not the one this CRM is set up for. Nothing is read from or written to the sheet until you decide.'
          : 'CRM sync is paused: this CRM configuration was saved before Google accounts were recorded. Confirm that the connected account may use it.'}{' '}
        To keep using the other account, reconnect it (Settings → Google account).
      </p>
      <div className="row end">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => { if (confirm(confirmText)) void run(async () => onView(await request({ type: 'crmBindAccount' }))); }}>
          Use the connected account for the CRM
        </Button>
      </div>
    </div>
  );
}

export function CrmPage() {
  const [view, setView] = useState<CrmView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [job, setJob] = useState<SyncJob | null>(null);
  const [polling, setPolling] = useState(false);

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
      const j = v.jobs[0] ?? null;
      setJob(j);
      // A sync started before the panel was (re)opened keeps running in the background: follow it.
      if (j?.status === 'running') setPolling(true);
    });
  }, [run]);

  // While a sync runs in the background, follow its status so Pause and the results show up.
  const jobId = job?.id;
  useEffect(() => {
    if (!polling || !jobId) return;
    let stopped = false;
    const timer = setInterval(() => {
      request({ type: 'crmJobStatus', jobId })
        .then((r) => {
          if (stopped) return;
          setJob(r.job);
          if (!r.active) {
            setPolling(false);
            if (r.error) setError(r.error);
          }
        })
        .catch((e: unknown) => {
          if (stopped) return;
          setPolling(false);
          setError(errText(e));
        });
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [polling, jobId]);

  const onJob = useCallback((j: SyncJob, started = false) => {
    setJob(j);
    if (started) setPolling(j.status === 'running' || j.status === 'ready');
  }, []);

  // While a sync is being followed, starting another preview or deleting everything is not offered.
  const syncing = polling && job?.status === 'running';

  if (!view) return <div className="page">{error ? <p className="result-error small">{error}</p> : <p className="muted">Loading…</p>}</div>;

  const item = view.queue.find((q) => q.id === selected);

  return (
    <div className="page" data-testid="crm-page">
      <Card title="CRM enrichment">
        <p className="muted small">
          Open profiles manually or authorize one review of selected rows. Review proposed changes before writing to the sheet.
        </p>
        <GoogleStatusNotice />
        <AccountHoldNotice view={view} busy={busy} run={run} onView={setView} />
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

      {item && <ReviewPanel view={view} key={item.id} item={item} capture={view.captures.find((c) => c.contactId === item.id)} busy={busy} run={run} onView={setView} />}

      {!!view.queue.length && <SelectedReview key={view.selectionKey} view={view} busy={busy || syncing} run={run} onJob={onJob} onView={setView} />}
      <ConnectionsImportCard key={`import-${view.selectionKey}`} hasSheet={!!view.config.sheet} syncing={syncing} />
      {view.config.sheet && <CrmProjectDestinations key={view.selectionKey} saved={view.config.destinations} disabled={busy || syncing} run={run} onView={setView} />}
      <SyncPanel key={job?.id} job={job} busy={busy} run={run} onJob={onJob} hasSheet={!!view.config.sheet} syncing={syncing} />

      {view.config.taxonomy.version === 2 && !!view.config.taxonomy.projects?.length && <CrmMarketingCard source={view} />}

      <Card title="Your data">
        <p className="muted small">Kept only in this browser. Captures are deleted after {view.config.retention.days} day(s).</p>
        <div className="row wrap">
          {/* #44 G7: the CSV holds contacts' emails and phones, so the owner confirms the private-data warning first. */}
          <ConfirmedExportButton disabled={busy} onExport={() => void run(async () => {
            const r = await request({ type: 'crmExport' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([r.csv], { type: 'text/csv' }));
            a.download = r.name;
            a.click();
            URL.revokeObjectURL(a.href);
          })}>Export captures (CSV)</ConfirmedExportButton>
          {item && <Button size="sm" variant="danger" disabled={busy} onClick={() => void run(async () => { setView(await request({ type: 'crmDeleteContact', contactId: item.id })); setSelected(null); })}>Delete this contact's local data</Button>}
          <Button size="sm" variant="danger" disabled={busy || syncing} title={syncing ? 'Pause the sync first.' : undefined} onClick={() => { if (confirm('Delete all local CRM data?')) void run(async () => { setView(await request({ type: 'crmWipe' })); setJob(null); }); }}>Delete all CRM data</Button>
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
  const [headerRow, setHeaderRow] = useState(String(view.config.schema.headerRow));
  const [headers, setHeaders] = useState<string[] | null>(null);
  const [columns, setColumns] = useState<CrmSchema['columns']>(view.config.schema.columns);
  const [newTitle, setNewTitle] = useState('');
  const [days, setDays] = useState(String(view.config.retention.days));
  const [taxonomy, setTaxonomy] = useState(JSON.stringify(view.config.taxonomy, null, 2));
  const s = view.config.sheet;
  const row = Number(headerRow);

  // Reads the chosen worksheet's header row (read-only) and proposes a mapping the owner checks.
  const inspect = (id: number, r: number) =>
    run(async () => {
      setHeaders(null);
      const res = await request({ type: 'crmInspectWorksheet', url, sheetId: id, headerRow: r });
      setHeaders(res.headers);
      setColumns(suggestMapping(view.config.schema.columns, res.headers));
    });

  const schema: CrmSchema = { headerRow: row, columns };
  const resolved = headers ? resolveSchema(schema, headers) : null;
  const problems = resolved && !resolved.ok ? resolved.problems.map(describeSchemaProblem) : [];
  const options = [...new Set((headers ?? []).filter(Boolean))];

  return (
    <Card title="CRM sheet">
      {s && <p className="small">Using <b>{s.spreadsheetTitle ?? 'spreadsheet'}</b> › {s.sheetTitle}</p>}
      <Field label="Spreadsheet link" hint="Your own CRM. Connect Google first (Set up Google, or Settings → Google account).">
        <Input
          value={url}
          onChange={(e) => {
            // Another link is another spreadsheet: the worksheet chosen for the previous one no longer applies.
            if (e.target.value !== url) {
              setInfo(null);
              setSheetId(null);
              setHeaders(null);
            }
            setUrl(e.target.value);
          }}
          placeholder="https://docs.google.com/spreadsheets/d/…" />
      </Field>
      <div className="row wrap">
        <Button size="sm" disabled={busy || !url.trim()} onClick={() => void run(async () => {
          const i = await request({ type: 'sheetsOpen', url });
          setInfo(i);
          // The worksheet in the pasted link (#gid=…) is preselected when it exists.
          const id = i.linkedSheetId ?? i.sheets[0]?.sheetId ?? null;
          setSheetId(id);
          if (id !== null) await inspect(id, row);
        })}>Open</Button>
        {info && (
          <>
            <Select aria-label="Worksheet" value={sheetId ?? ''} onChange={(e) => { const id = Number(e.target.value); setSheetId(id); void inspect(id, row); }}>
              {info.sheets.map((w) => <option key={w.sheetId} value={w.sheetId}>{w.title}</option>)}
            </Select>
            <Input
              type="number"
              min={1}
              max={100}
              aria-label="Header row"
              title="Header row"
              style={{ width: '5em' }}
              value={headerRow}
              onChange={(e) => { setHeaderRow(e.target.value); setHeaders(null); }}
            />
            <Button size="sm" variant="ghost" disabled={busy || sheetId === null || !Number.isInteger(row) || row < 1 || row > 100} onClick={() => void inspect(sheetId!, row)}>Read headers</Button>
          </>
        )}
      </div>
      {info && headers && (
        <div className="stack small" data-testid="crm-mapping">
          <p className="muted small">Header row {row}: {headers.length ? headers.filter(Boolean).map((h) => `“${h}”`).join(', ') : 'empty'}. Check which column holds each field; unmapped fields are neither read nor written.</p>
          {CRM_COLUMN_KEYS.map((key) => (
            <div key={key} className="row wrap small">
              <label className="small" style={{ minWidth: '14em' }} htmlFor={`crm-map-${key}`}>{COLUMN_LABEL[key]}</label>
              <Select id={`crm-map-${key}`} aria-label={`Column for ${COLUMN_LABEL[key]}`} value={columns[key] ?? ''} onChange={(e) => { const next = { ...columns }; if (e.target.value) next[key] = e.target.value; else delete next[key]; setColumns(next); }}>
                <option value="">— not mapped —</option>
                {options.map((h) => <option key={h} value={h}>{h}</option>)}
                {columns[key] && !options.includes(columns[key]!) && <option value={columns[key]}>{columns[key]} (not in this sheet)</option>}
              </Select>
            </div>
          ))}
          {problems.length > 0 ? (
            <ul className="result-error small" role="alert" data-testid="crm-mapping-problems">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          ) : (
            <p className="muted small" data-testid="crm-mapping-ok">The mapping matches this worksheet.</p>
          )}
          <div className="row end">
            <Button size="sm" variant="primary" disabled={busy || sheetId === null || problems.length > 0} onClick={() => void run(async () => onView(await request({ type: 'crmConfigure', sheet: { url, sheetId: sheetId! }, schema })))}>Use this worksheet</Button>
          </div>
        </div>
      )}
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
          Header row {view.config.schema.headerRow}. Columns: {Object.entries(view.config.schema.columns).map(([k, h]) => `${k} → "${h}"`).join(', ')}. To change the mapping, open the spreadsheet above and pick the worksheet.
        </p>
        <Field label="Keep captured details (days)">
          <Input type="number" min={1} max={3650} value={days} onChange={(e) => setDays(e.target.value)} />
        </Field>
        <Field label="ICP segments and projects (JSON)" hint="Professional criteria only. Per-project ICPs go in &quot;projects&quot; with &quot;version&quot;: 2. Listed sensitive traits, stand-ins for them and contact details are refused; the list is not complete, so check your wording.">
          <TextArea rows={6} value={taxonomy} onChange={(e) => setTaxonomy(e.target.value)} />
        </Field>
        <Button size="sm" disabled={busy} onClick={() => void run(async () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(taxonomy);
          } catch {
            throw new Error('The ICP segments are not valid JSON.');
          }
          onView(await request({ type: 'crmConfigure', retentionDays: Number(days), taxonomy: parsed as IcpTaxonomy }));
        })}>Save settings</Button>
      </details>
    </Card>
  );
}

/** Fit per ICP segment and project, with the owner's own assessment on top (#339). */
function FitReview({ contactId, view, busy, run }: { contactId: string; view: CrmView; busy: boolean; run: Run }) {
  const [fits, setFits] = useState<ContactFit[]>([]);
  // The view changes with every saved detail or rule, which can change a fit.
  useEffect(() => {
    let live = true;
    void request({ type: 'crmFits', contactId }).then((f) => { if (live) setFits(f); }, () => { if (live) setFits([]); });
    return () => { live = false; };
  }, [contactId, view]);
  if (!fits.length) return null;
  return <FitList fits={fits} busy={busy} onReview={(projectId, status) => void run(async () => setFits(await request({ type: 'crmReviewFit', contactId, projectId, status })))} />;
}

export function FitList({ fits, busy, onReview }: { fits: ContactFit[]; busy: boolean; onReview: (projectId: string, status: FitStatus | null) => void }) {
  return (
    <details data-testid="crm-fits">
      <summary className="small">ICP fit</summary>
      {fits.map((f) => (
        <div key={f.projectId} className="stack small">
          <span>{describeFit(f)}</span>
          <span className="muted">Evidence: {[...new Set(f.reasons.flatMap((r) => r.refs))].join(', ') || 'none'}. Rules {f.ruleVersion}.</span>
          <Select aria-label={`Your assessment for ${f.label}`} value={f.decidedBy === 'owner' ? f.status : ''} disabled={busy} onChange={(e) => onReview(f.projectId, (e.target.value || null) as FitStatus | null)}>
            <option value="">Use the rules ({f.ruleStatus})</option>
            {FIT_STATUSES.map((s) => <option key={s} value={s}>Your assessment: {s}</option>)}
          </Select>
        </div>
      ))}
    </details>
  );
}

function ReviewPanel({ view, item, capture, busy, run, onView }: { view: CrmView; item: CrmView['queue'][number]; capture: ContactCapture | undefined; busy: boolean; run: Run; onView: (v: CrmView) => void }) {
  // No outcome is preselected: the owner picks what they saw.
  const [outcome, setOutcome] = useState<ReviewOutcome | ''>('');
  const [confirming, setConfirming] = useState(false);
  // Details saved earlier are filled in, so saving again keeps them unless the owner changes them.
  const [fields, setFields] = useState<Partial<Record<ContactField, string>>>(() => ({ ...capture?.fields }));
  const [paste, setPaste] = useState('');
  const [source, setSource] = useState<CaptureSource>(capture?.provenance.source ?? 'manual_entry');
  const [basis, setBasis] = useState<LawfulBasis | ''>(capture?.provenance.lawfulBasis ?? '');
  const [confirmed, setConfirmed] = useState(false);
  const [errors, setErrors] = useState<FieldError[]>([]);
  const review = (action: ReviewAction, confirmUnavailable = false) =>
    void run(async () => {
      onView(await request({ type: 'crmReview', contactId: item.id, action, ...(confirmUnavailable && { confirmUnavailable: true }) }));
      setConfirming(false);
      setOutcome('');
    });
  const record = () => {
    if (!outcome) return;
    // Marking a profile unavailable colours the row red: it takes a separate confirmation.
    if (outcome === 'profile_unavailable') setConfirming(true);
    else review(outcome);
  };
  // A suggestion taken from pasted text marks the capture as pasted; typing in the box alone does not.
  const use = (f: ContactField, v: string) => {
    setFields({ ...fields, [f]: v });
    setSource('manual_paste');
  };
  const sugg = paste.trim() ? suggestFromPaste(paste) : null;
  const lastAttempt = item.lastAttemptOutcome && item.lastAttemptOutcome !== item.outcome ? item.lastAttemptOutcome : undefined;
  return (
    <Card title={`Review: ${item.displayName || `row ${item.rowHint}`}`}>
      <div data-testid="crm-review">
        {lastAttempt && (
          <p className="muted small" data-testid="crm-last-attempt">
            Last visit: {OUTCOME_LABEL[lastAttempt]}. The earlier confirmed result ({item.statusText}) is kept.
          </p>
        )}
        <Field label="What did you see when you opened the profile?">
          <Select aria-label="Review outcome" value={outcome} onChange={(e) => { setOutcome(e.target.value as ReviewOutcome | ''); setConfirming(false); }}>
            <option value="">Choose…</option>
            {REVIEW_OUTCOMES.map((o) => <option key={o} value={o}>{OUTCOME_LABEL[o]}</option>)}
          </Select>
        </Field>
        {confirming ? (
          <div className="stack small" role="alertdialog" aria-label="Confirm unavailable profile" data-testid="crm-confirm-unavailable">
            <p className="warning-text small">
              Only confirm if you saw that the profile is deleted or no longer exists. A login wall, rate limit, permission error or temporary error is not “unavailable”. After an approved sync with review colours, the profile and status cells turn red.
            </p>
            <div className="row wrap">
              <Button size="sm" variant="danger" disabled={busy} onClick={() => review('profile_unavailable', true)}>Confirm: profile unavailable</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
            </div>
          </div>
        ) : (
          <div className="row wrap">
            <Button size="sm" disabled={busy || !outcome} onClick={record}>Record outcome</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => review('skip')}>Skip</Button>
            {item.status !== 'pending' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => review('reopen')}>Reopen</Button>}
          </div>
        )}
        <FitReview contactId={item.id} view={view} busy={busy} run={run} />
        <h3 className="small">Professional contact details</h3>
        {capture && <p className="muted small" data-testid="crm-capture-prefilled">Details saved on {capture.provenance.capturedOn} are filled in. Saving replaces them with what is shown here: a box you empty is removed from the saved details.</p>}
        {!!capture?.history?.length && <details className="small">
          <summary>Capture history</summary>
          <ul>{capture.history.map(({ provenance, capturedAt, updated, removed }, i) => <li key={`${capturedAt}:${i}`}>
            <time dateTime={new Date(capturedAt).toISOString()}>{new Date(capturedAt).toLocaleString()}</time>
            { ` · ${provenance.source.replaceAll('_', ' ')} · ${provenance.lawfulBasis.replaceAll('_', ' ')}` }
            {!!updated?.length && ` · Saved ${updated.map((field) => FIELD_LABEL[field]).join(', ')}`}
            {!!removed?.length && ` · Removed ${removed.map((field) => FIELD_LABEL[field]).join(', ')}`}
          </li>)}</ul>
        </details>}
        {CONTACT_FIELDS.map((f) => (
          <Field key={f} label={FIELD_LABEL[f]}>
            <Input value={fields[f] ?? ''} onChange={(e) => setFields({ ...fields, [f]: e.target.value })} />
          </Field>
        ))}
        <Field label="Paste text you copied (optional)" hint="Only suggestions; nothing is saved until you fill a field.">
          <TextArea rows={3} value={paste} onChange={(e) => setPaste(e.target.value)} />
        </Field>
        {sugg && (
          <div className="row wrap small">
            {sugg.emails.map((v) => <Button key={v} size="sm" variant="ghost" onClick={() => use('email', v)}>Use {v}</Button>)}
            {sugg.phones.map((v) => <Button key={v} size="sm" variant="ghost" onClick={() => use('phone', v)}>Use {v}</Button>)}
            {sugg.websites.map((v) => <Button key={v} size="sm" variant="ghost" onClick={() => use('website', v)}>Use {v}</Button>)}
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
            const r = await request({ type: 'crmCapture', input: { contactId: item.id, fields: captureFields(fields, capture), source, ...(basis && { lawfulBasis: basis }), ownerConfirmed: confirmed } });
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

/**
 * What "Save details" sends: the boxes as shown, plus `null` for each saved
 * field whose box is now empty, so the saved value is removed (an empty
 * string alone keeps it).
 */
export function captureFields(fields: Partial<Record<ContactField, string>>, saved: ContactCapture | undefined): Record<string, string | null> {
  const out: Record<string, string | null> = { ...fields };
  for (const f of Object.keys(saved?.fields ?? {}) as ContactField[]) if (!(fields[f] ?? '').trim()) out[f] = null;
  return out;
}

/**
 * A change needs "replace existing value" when it replaces a value the owner
 * typed (the status and date columns are the extension's own). A formula is
 * never replaced at all (#76): it is shown as kept, with nothing to tick.
 */
export function needsOverwriteApproval(c: Pick<FieldChange, 'key' | 'kind' | 'formula'>): boolean {
  return c.formula !== true && c.kind === 'overwrite' && !EXTENSION_OWNED_KEYS.includes(c.key);
}

/** "Tab, Other tab = Segment": a tab name alone uses the segment of the same name. */
export function readDestinations(text: string): DestinationSpec[] {
  return text.split(',').map((s) => s.trim()).filter(Boolean).map((part) => {
    const at = part.lastIndexOf(' = ');
    return at < 0 ? { title: part } : { title: part.slice(0, at).trim(), segment: part.slice(at + 3).trim() };
  });
}
export const writeDestinations = (list: readonly DestinationSpec[] | undefined): string =>
  (list ?? []).map((d) => (d.segment ? `${d.title} = ${d.segment}` : d.title)).join(', ');

function CrmProjectDestinations({ saved, disabled, run, onView }: {
  saved?: readonly DestinationSpec[];
  disabled: boolean;
  run: Run;
  onView: (view: CrmView) => void;
}) {
  const configured = writeDestinations(saved);
  const [draft, setDraft] = useState<string>();
  const destinations = readDestinations(draft ?? configured);
  return <Card title="Project destinations">
    <Field label="Assessment worksheets">
      <Input value={draft ?? configured} disabled={disabled} onChange={(e) => setDraft(e.target.value)}
        placeholder="Tab, Other tab = Segment" />
    </Field>
    <p className="muted small">Preview changes uses these worksheets for reviewed contacts. Enter up to {MAX_DESTINATIONS} comma-separated tab names from this workbook.</p>
    <Button size="sm" disabled={disabled || writeDestinations(destinations) === configured} onClick={() => void run(async () => {
      onView(await request({ type: 'crmConfigure', destinations }));
      setDraft(undefined);
    })}>Save project destinations</Button>
  </Card>;
}

function SelectedReview({ view, busy, run, onJob, onView }: { view: CrmView; busy: boolean; run: Run; onJob: (j: SyncJob) => void; onView: (v: CrmView) => void }) {
  const [range, setRange] = useState('');
  const [basis, setBasis] = useState<LawfulBasis | ''>('');
  const saved = writeDestinations(view.config.destinations);
  const [typed, setDestinations] = useState<string>();
  const destinationText = typed ?? saved;
  const destinations = readDestinations(destinationText);
  const [confirmation, confirmSelection] = useState('');
  const [result, setResult] = useState<import('../../shared/types/messages').UiResponseMap['crmSelectedPreview']>();
  const rows = view.queue.flatMap(q => q.profileUrl ? [{ id: q.id, row: q.rowHint, url: q.profileUrl }] : []);
  const chosen = new Set<number>();
  const valid = range.split(',').every(part => {
    if (!/^\d+(?:-\d+)?$/.test(part.trim())) return false;
    const [a = 0, b = a] = part.trim().split('-').map(Number);
    if (!Number.isSafeInteger(b) || a <= 0 || b < a || b - a >= 25) return false;
    for (let i = a; i <= b; i++) chosen.add(i);
    return chosen.size <= 25;
  });
  const selected = rows.filter(r => chosen.has(r.row));
  const signature = JSON.stringify([selected, basis, destinations, view.config.sheet, view.config.taxonomy]);
  const confirmed = confirmation === signature;
  return <Card title="Selected LinkedIn rows">
    <p className="small">Import the queue first. Review up to 25 rows. Each opens in a background tab. Matching uses visible professional sections and your saved ICP rules. No messages or invitations are sent.</p>
    {!view.config.taxonomy.segments.length && !view.config.taxonomy.projects?.length && <p className="muted small">No project rules yet. Add one ICP segment per project in settings to include fit assessments.</p>}
    <Field label="Worksheet rows"><Input placeholder="2-8, 12" value={range} disabled={busy} onChange={e => { setRange(e.target.value); confirmSelection(''); setResult(undefined); }} /></Field>
    {range && (!valid || selected.length !== chosen.size) && <p className="warning-text">Choose up to 25 imported rows with valid profile URLs.</p>}
    {valid && <details><summary>{selected.length} selected profiles</summary>{selected.map(r => <div className="small" key={r.id}>{r.row} · {r.url}</div>)}</details>}
    <Field label="Processing basis for this review">
      <Select value={basis} disabled={busy} onChange={e => { setBasis(e.target.value as LawfulBasis); confirmSelection(''); }}>
        <option value="">Choose…</option>
        {LAWFUL_BASES.map(b => <option key={b} value={b}>{b.replace(/_/g, ' ')}</option>)}
      </Select>
    </Field>
    <Field label="Project worksheets (optional)">
      <Input value={destinationText} placeholder="Tab, Other tab = Segment" disabled={busy} onChange={e => { setDestinations(e.target.value); confirmSelection(''); setResult(undefined); }} />
    </Field>
    <p className="muted small">Enter up to {MAX_DESTINATIONS} assessment tabs, comma separated. Strong candidates receive email and phone after approval. Blank or absent assessments use the ICP segment with the tab's name, or the one you give as “Tab = Segment”. A contact may qualify for several.</p>
    {writeDestinations(destinations) !== saved && <Button size="sm" disabled={busy} onClick={() => void run(async () => { onView(await request({ type: 'crmConfigure', destinations })); setDestinations(undefined); })}>Remember these worksheets</Button>}
    <Toggle checked={confirmed} onChange={v => confirmSelection(v ? signature : '')} label="I authorize reading Contact info and professional sections for these rows once" />
    <Button size="sm" disabled={busy || !valid || !confirmed || !basis || !selected.length || selected.length !== chosen.size}
      onClick={() => void run(async () => {
        if (!basis || !view.selectionKey) return;
        confirmSelection('');
        setResult(undefined);
        const site = { origins: [import.meta.env.MODE === 'e2e' ? 'http://127.0.0.1/*' : 'https://www.linkedin.com/*'] };
        if (!await chrome.permissions.contains(site) && !await chrome.permissions.request(site)) throw new Error('Site access was declined.');
        const preview = await request({ type: 'crmSelectedPreview', selection: { sheetKey: view.selectionKey, rows: selected, confirmed: true, basis, ...(destinations.length && { destinations }) } });
        setResult(preview);
        onJob(preview.job);
      })}>Read and preview</Button>
    {result && <details open><summary>{result.reports.length} reviewed in {(result.elapsedMs / 1000).toFixed(1)} s</summary>
      {result.reports.map(r => <p className="small" key={r.row}>Row {r.row} · {r.profile === 'possibly_missing' ? 'Profile possibly missing. Nothing is planned for this row. Check it and record “profile unavailable” in the queue to confirm.'
        : r.profile === 'unavailable' ? 'Profile unavailable, confirmed by you' : r.missing.length ? 'Missing ' + r.missing.join(', ') : 'Both fields present'}{r.reused && ' · read earlier'}{r.projects.map(p => <span key={p}><br />{p}</span>)}</p>)}
    </details>}
  </Card>;
}

export function SyncPanel({ job, busy, run, onJob, hasSheet, syncing = false }: { job: SyncJob | null; busy: boolean; run: Run; onJob: (j: SyncJob, started?: boolean) => void; hasSheet: boolean; syncing?: boolean }) {
  const [approved, setApproved] = useState<Record<string, boolean>>({});
  const [overwrite, setOverwrite] = useState<Record<string, boolean>>({});
  const [formatting, setFormatting] = useState(() => !!job?.distribution || !!job?.plans.some(p => p.selected));
  const [addRow, setAddRow] = useState<Record<string, boolean>>({});
  const k = (contactId: string, key: string) => `${contactId}|${key}`;
  // Resume starts the sync in the background like Approve; Pause is sent while it runs.
  const act = (type: 'crmPause' | 'crmResume' | 'crmReconcile' | 'crmCancel') => void run(async () => onJob(await request({ type, jobId: job!.id }), type === 'crmResume'));
  return (
    <Card
      title="Sync to sheet"
      actions={<Button size="sm" disabled={busy || !hasSheet || syncing} title={syncing ? 'A sync is running: pause it first.' : undefined} onClick={() => void run(async () => { setApproved({}); setOverwrite({}); setAddRow({}); onJob(await request({ type: 'crmPreview' })); })}>Preview changes</Button>}
    >
      {!job ? (
        <p className="muted small">Preview shows every proposed change per field. Nothing is written until you approve.</p>
      ) : (
        <div data-testid="crm-sync">
          <p className="small">
            Status: <b data-testid="crm-sync-status">{job.status.replace(/_/g, ' ')}</b>
            {job.blockedReason && <span className="warning-text"> — {job.blockedReason}</span>}
          </p>
          {job.distribution && <div className="small">
            <b data-testid="crm-distribution-state">Project distribution · {job.distribution.state}</b>
            <p>Review the proposed rows, values and formatting before approving.</p>
            {job.distribution.projects.map(p => <details key={p.sheetId} open>
              <summary>{p.title} · worksheet ID {p.sheetId} · {p.routes.length} matches{p.withheld?.length ? ` · ${p.withheld.length} not written` : ''}</summary>
              {!!p.routes.length && p.headersToAdd?.map((header) => <p key={header.key}>Add “{header.value}” to row 1, column {header.column}.</p>)}
              {p.routes.map(r => <p key={r.source}>Source {r.source} → {r.append ? 'new ' : ''}row {r.row} · {r.email || 'Email blank in proposal'} · {r.phone || 'Phone blank in proposal'}
                {r.append && <span className="muted"><br />{r.url} · Strong candidate</span>}
                {r.evidence && <span className="muted"><br />{r.evidence} · fills {r.fills?.join(', ') || 'nothing'} · grey {r.greys?.join(', ') || 'nothing'}</span>}</p>)}
              {p.withheld?.map(w => <p key={`${w.kind}-${w.source}`} className={w.kind === 'conflict' ? 'warning-text' : 'muted'}>Source {w.source} not written. {w.detail}</p>)}
            </details>)}
            {!!job.distribution.unassigned?.length && <p>Unassigned (no worksheet): source {job.distribution.unassigned.map(u => u.source).join(', ')}</p>}
            {job.distribution.report && <ul data-testid="crm-distribution-report">
              {job.distribution.report.map(r => <li key={r.sheetId}>{r.title}: {r.verified} of {r.expected} confirmed{r.notApplied > 0 && `, ${r.notApplied} not written`}{r.different > 0 && `, ${r.different} with other values`}</li>)}
            </ul>}
          </div>}
          {job.issues.length > 0 && <p className="muted small">{job.issues.length} contact(s) not written: {[...new Set(job.issues.map((i) => i.problem.replace(/_/g, ' ')))].join(', ')}.</p>}
          {job.status === 'awaiting_approval' && (
            <>
              {!job.distribution && job.plans.length === 0 && !(job.appends ?? []).length && <p className="muted small">Nothing to change.</p>}
              {job.plans.map((p) => (
                <div key={p.contactId} className="stack small">
                  <div className="small"><b>Row {p.row}</b>{p.formatPreview.length > 0 && <span className="muted"> · formatting: {p.formatPreview.map((f) => `${f.key} ${f.action === 'apply' ? f.color : 'clear'}`).join(', ')}</span>}</div>
                  {p.changes.filter((c) => c.kind !== 'unchanged').map((c) => (
                    <div key={c.key} className="row wrap small">
                      {c.formula ? (
                        <span className="warning-text" data-testid="crm-formula-cell" title="This cell holds a formula. The CRM never overwrites formulas; change the cell yourself if it should hold a value.">
                          {c.key}: formula kept (conflict) — proposed “{c.after}” is not written
                        </span>
                      ) : (
                        <label>
                          <input type="checkbox" checked={!!approved[k(p.contactId, c.key)]} onChange={(e) => setApproved({ ...approved, [k(p.contactId, c.key)]: e.target.checked })} /> {c.key}: “{c.before || '—'}” → “{c.after}”
                        </label>
                      )}
                      {needsOverwriteApproval(c) && (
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
              {job.plans.some(p => p.selected) && <Button size="sm" disabled={busy} onClick={() => {
                setApproved(Object.fromEntries(job.plans.flatMap(p => p.changes.filter(c => c.kind === 'fill' && !c.formula).map(c => [k(p.contactId, c.key), true]))));
              }}>Select all empty field fills</Button>}
              <Toggle checked={formatting} onChange={setFormatting} label="Apply review colours" description="Grey for confirmed missing fields. Red for manually confirmed unavailable profiles." />
              <div className="row end">
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => act('crmCancel')}>Discard</Button>
                <Button size="sm" variant="primary" disabled={busy} onClick={() => void run(async () => {
                  const append = (job.appends ?? []).filter((p) => addRow[p.contactId]).map((p) => p.contactId);
                  const rows = [...job.plans, ...(job.appends ?? []).filter((p) => addRow[p.contactId])];
                  const approvals: FieldApproval[] = rows.flatMap((p) => p.changes.filter((c) => !c.formula && approved[k(p.contactId, c.key)]).map((c) => ({ contactId: p.contactId, key: c.key, approved: true, ...(overwrite[k(p.contactId, c.key)] && { allowOverwrite: true }) })));
                  onJob(await request({ type: 'crmApprove', jobId: job.id, approvals, formatting, append }), true);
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
            {job.status === 'running' && <Button size="sm" disabled={!!job.pauseRequested} onClick={() => act('crmPause')}>{job.pauseRequested ? 'Pausing after this batch…' : 'Pause'}</Button>}
            {(job.status === 'paused' || job.status === 'blocked') && (
              <>
                <Button size="sm" disabled={busy} onClick={() => act('crmResume')}>Resume</Button>
                {/* Rows already written and verified stay as they are; the rest of this sync is dropped (preview again later). */}
                <Button size="sm" variant="ghost" disabled={busy} title="Stop this sync for good. Rows already written stay; nothing else is written." onClick={() => act('crmCancel')}>Discard</Button>
              </>
            )}
            {job.status === 'needs_reconciliation' && <Button size="sm" variant="primary" disabled={busy} onClick={() => act('crmReconcile')}>Check the sheet (reconcile)</Button>}
          </div>
        </div>
      )}
    </Card>
  );
}
