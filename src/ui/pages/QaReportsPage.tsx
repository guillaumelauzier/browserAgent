import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Severity } from '../../qa/findings/contract';
import type { FindingState } from '../../qa/findings/group';
import { MAX_REPORT_CHARS } from '../../qa/report/json';
import { AREA_LABELS, COUNT_LABELS, OUTCOME_LABELS, STATE_LABELS, durationText, isFiltered, plural, timeText, type CountKey, type ReportFilter, type ReportView } from '../../qa/report/view';
import { MAX_RUNS, type RunSummary } from '../../qa/store/QaReportStore';
import { request } from '../api/client';
import { LOCAL_STORAGE_NOTE } from '../components/ExportWarning';
import { Badge, Button, Card, Empty, Field, Select } from '../components/primitives';
import { ExportPanel } from '../components/qa/ExportPanel';
import { PicturesPanel } from '../components/qa/PicturesPanel';
import { FindingItem } from '../components/qa/FindingItem';
import { JourneyPanel } from '../components/qa/JourneyPanel';
import { RetestOverview, useRetestState } from '../components/qa/RetestOverview';
import { RetestPanel } from '../components/qa/RetestPanel';
import { errText } from '../components/research/labels';

const MAIN_COUNTS: CountKey[] = ['findings', 'confirmed', 'intermittent', 'hypothesis', 'untested', 'blockers', 'barriers', 'widespread', 'not-retested', 'passed', 'failed', 'blocked'];

const StateBadge = ({ complete }: { complete: boolean }) => <Badge tone={complete ? 'success' : 'warning'}>{complete ? 'Complete' : 'Incomplete'}</Badge>;

function Filters({ v, filter, onChange }: { v: ReportView; filter: ReportFilter; onChange: (f: ReportFilter) => void }) {
  const select = (key: keyof ReportFilter, label: string, options: { value: string; label: string }[]) => (
    <Field label={label}>
      <Select
        value={filter[key] ?? ''}
        onChange={(e) => {
          const { [key]: _, ...rest } = filter;
          onChange(e.target.value ? { ...rest, [key]: e.target.value as Severity & FindingState } : rest);
        }}
      >
        <option value="">All</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </Select>
    </Field>
  );
  const same = (xs: readonly string[]) => xs.map((x) => ({ value: x, label: x }));
  return (
    <div className="grid-2" role="group" aria-label="Filters">
      {select('severity', 'Severity', same(v.options.severity))}
      {select('state', 'Finding class', v.options.state.map((s) => ({ value: s, label: STATE_LABELS[s] })))}
      {select('audience', 'Audience', same(v.options.audience))}
      {select('route', 'Route', same(v.options.route))}
      {select('device', 'Device', v.options.device)}
    </div>
  );
}

function Report({ runId, version: changes, children }: { runId: string; /** Goes up when a retest may have changed the notes. */ version: number; children?: ReactNode }) {
  const [filter, setFilter] = useState<ReportFilter>({});
  const [view, setView] = useState<ReportView | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Changes with every loaded report, so an open preview never outlives the report it shows. */
  const [version, setVersion] = useState(0);
  const latest = useRef(0);

  const load = useCallback(() => {
    const n = ++latest.current;
    request({ type: 'qaReportView', runId, filter })
      .then((v) => {
        if (n !== latest.current) return;
        setView(v);
        setVersion(n);
        setError(null);
      })
      .catch((e: unknown) => n === latest.current && setError(errText(e)));
  }, [runId, filter]);
  useEffect(load, [load, changes]);

  if (error)
    return (
      <div className="error-text" role="alert">
        {error}
      </div>
    );
  if (!view) return <div role="status">Loading the report…</div>;
  return (
    <>
      <Card title="Overview" actions={<StateBadge complete={view.complete} />}>
        <div className="stack">
          {!view.complete && (
            <div className="banner banner-warning" data-testid="qa-incomplete">
              Incomplete. {view.incompleteBecause.join(' ')}
            </div>
          )}
          <div className="small">
            Started {timeText(view.startedAt)}. Duration: {durationText(view)}.
          </div>
          <table className="audit" aria-label="Tested and planned">
            <thead>
              <tr>
                <th scope="col">Area</th>
                <th scope="col">Tested</th>
                <th scope="col">Blocked</th>
                <th scope="col">Not run</th>
                <th scope="col">Not supported</th>
              </tr>
            </thead>
            <tbody>
              {view.coverage.map((c) => (
                <tr key={c.area}>
                  <td>{AREA_LABELS[c.area]}</td>
                  <td>
                    {c.counts.tested} of {c.planned}
                  </td>
                  <td>{c.counts.blocked}</td>
                  <td>{c.counts['not-run']}</td>
                  <td>{c.counts.unsupported}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {view.gaps.length > 0 && (
            <details className="target-box">
              <summary>Planned but not tested ({view.gaps.length})</summary>
              <ul className="small">
                {view.gaps.map((g, i) => (
                  <li key={i}>
                    {AREA_LABELS[g.area]}: {g.name}. {OUTCOME_LABELS[g.outcome]}
                    {g.reason && `: ${g.reason}`}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {view.notSupported.length > 0 && (
            <details className="target-box" data-testid="qa-not-supported">
              <summary>Not supported ({view.notSupported.length})</summary>
              <ul className="small">
                {view.notSupported.map((g, i) => (
                  <li key={i}>
                    {AREA_LABELS[g.area]}: {g.name}
                    {g.reason && `. ${g.reason}`}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <table className="audit" aria-label="Counts" data-testid="qa-counts">
            <thead>
              <tr>
                <th scope="col">Count</th>
                <th scope="col">Shown</th>
                <th scope="col">Whole run</th>
              </tr>
            </thead>
            <tbody>
              {MAIN_COUNTS.map((k) => (
                <tr key={k}>
                  <td>{COUNT_LABELS[k]}</td>
                  <td>{view.shown[k]}</td>
                  <td>{view.totals[k]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <Card title="Findings">
        <div className="stack">
          <Filters v={view} filter={filter} onChange={setFilter} />
          <div className="small" role="status">
            {view.shown.findings} of {plural(view.totals.findings, 'finding')} shown.
          </div>
          <ul className="task-list" aria-label="Findings">
            {view.findings.map((f) => (
              <FindingItem key={f.fingerprint} runId={runId} f={f} onSaved={load} />
            ))}
          </ul>
        </div>
      </Card>
      {children}
      <Card title="Export">
        <ExportPanel key={version} runId={runId} filter={view.filter} filtered={isFiltered(view)} />
      </Card>
    </>
  );
}

/** Reports of QA runs (#355): bring one in, read it, note owners and retests, export it. Local, except for posting an issue (#356). */
export function QaReportsPage() {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const retests = useRetestState();
  const picker = useRef<HTMLInputElement>(null);

  const load = useCallback(() => {
    request({ type: 'qaRunsList' })
      .then(setRuns)
      .catch((e: unknown) => setError(errText(e)));
  }, []);
  useEffect(load, [load]);

  const importFile = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setMessage(null);
    // Checked before reading: a large file is never loaded into the panel.
    if (file.size > MAX_REPORT_CHARS) return setError('The file is too large to be a report.');
    setBusy(true);
    try {
      const r = await request({ type: 'qaReportImport', json: await file.text() });
      setMessage(
        [
          r.added ? 'Report imported.' : 'This run was already here.',
          r.leftOut > 0 && `${plural(r.leftOut, 'record')} left out because of the privacy check.`,
          r.removed.length > 0 && `${plural(r.removed.length, 'older run')} removed to stay within ${MAX_RUNS}.`,
        ]
          .filter(Boolean)
          .join(' '),
      );
      setOpen(r.runId);
      load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      if (picker.current) picker.current.value = '';
    }
  };

  const remove = async (id: string) => {
    if (!confirm('Delete this run? Notes on findings that no other run has are deleted too. This cannot be undone.')) return;
    setMessage(null);
    try {
      await request({ type: 'qaRunDelete', runId: id });
      if (open === id) setOpen(null);
      setMessage('Run deleted.');
      load();
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <div className="page">
      <Card title="QA reports">
        <div className="stack">
          {runs?.length === 0 && (
            <Empty title="No runs yet">Reports of the quick smoke check, the full UX audit and your journeys appear here. You can also import a report that was exported as JSON.</Empty>
          )}
          {runs && runs.length > 0 && (
            <ul className="task-list" aria-label="Runs">
              {runs.map((r) => (
                <li key={r.id} className="task-row" data-testid="qa-run">
                  <button type="button" className="task-row-main" aria-pressed={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>
                    <span>
                      {timeText(r.startedAt)} <StateBadge complete={r.complete} />
                    </span>
                    <span className="muted small">
                      {plural(r.findings, 'finding')}. Run {r.id}
                    </span>
                  </button>
                  <Button size="sm" variant="ghost" aria-label={`Delete run ${r.id}`} onClick={() => void remove(r.id)}>
                    Delete
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <Field label="Import a report (JSON)">
            <input ref={picker} type="file" accept="application/json,.json" disabled={busy} onChange={(e) => void importFile(e.target.files?.[0])} />
          </Field>
          <div role="status" className="small">
            {busy ? 'Checking the file…' : message}
          </div>
          {error && (
            <div className="error-text" role="alert">
              {error}
            </div>
          )}
          <div className="muted small">
            The last {MAX_RUNS} runs are kept. {LOCAL_STORAGE_NOTE}
          </div>
        </div>
      </Card>
      <JourneyPanel
        onReport={(runId) => {
          load();
          if (runId) setOpen(runId);
        }}
      />
      {open && (
        <Report key={open} runId={open} version={retests.version}>
          <RetestPanel runId={open} state={retests.state} onChanged={() => void retests.load()} />
        </Report>
      )}
      <PicturesPanel />
      {runs && <RetestOverview runs={runs} state={retests.state} version={retests.version} onChanged={retests.load} onOpen={setOpen} />}
    </div>
  );
}
