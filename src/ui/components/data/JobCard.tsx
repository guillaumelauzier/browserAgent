import { useState } from 'react';
import { outlinePlan } from '../../../agent/planner/TaskPlanner';
import type { JobRecord, JobStatus } from '../../../jobs/types';
import { request } from '../../api/client';
import { useBackground } from '../../hooks/useBackground';
import { formatTime } from '../format';
import { Badge, Button, Card, Field, Input, Select, type Tone } from '../primitives';

const LABEL: Record<JobStatus, string> = {
  preparing: 'Planning',
  awaiting_plan_approval: 'Review plan',
  running: 'Running',
  awaiting_user: 'Needs you',
  paused: 'Paused',
  completed: 'Completed',
  failed: 'Failed',
  stopped: 'Stopped',
};
const TONE: Record<JobStatus, Tone> = {
  preparing: 'accent',
  awaiting_plan_approval: 'warning',
  running: 'accent',
  awaiting_user: 'warning',
  paused: 'neutral',
  completed: 'success',
  failed: 'danger',
  stopped: 'neutral',
};
const OUTCOME_TONE = { pending: 'neutral', running: 'accent', done: 'success', manual: 'success', review: 'warning', error: 'danger', skipped: 'neutral' } as const;

export const jobStatusLabel = (s: JobStatus) => LABEL[s];
export const jobStatusTone = (s: JobStatus) => TONE[s];

function ManualForm({ job, onError }: { job: JobRecord; onError: (m: string) => void }) {
  const m = job.current!.manual!;
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const send = async (skip: boolean) => {
    setBusy(true);
    try {
      await request({ type: 'jobManual', id: job.id, ...(skip ? { skip: true } : { values }) });
      setValues({});
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="pending"
      data-testid="manual-entry"
      onSubmit={(e) => {
        e.preventDefault();
        void send(false);
      }}
    >
      <div className="pending-title">Row {m.row}: enter the values</div>
      <div className="small">
        {m.reason === 'linkedin'
          ? 'LinkedIn is manual-only: the extension does not open, read or script LinkedIn pages. Open the profile yourself with the link below, look at it and type what you need.'
          : 'The page is open in the tab. Look at it and type the values.'}
      </div>
      {m.reason === 'linkedin' && m.url && (
        // A plain link the user clicks: the extension never opens, focuses or scripts this tab.
        <div className="small">
          <a href={m.url} target="_blank" rel="noopener noreferrer" data-testid="manual-profile-link">
            Open the LinkedIn page yourself
          </a>
        </div>
      )}
      {m.openError && <div className="result-error small">Could not open the page: {m.openError}</div>}
      <div className="small muted">
        {m.inputs.map((i) => (
          <div key={i.header} className="truncate">
            {i.header}: {i.value || '—'}
          </div>
        ))}
      </div>
      {m.fields.map((f) => (
        <Field key={f.variable} label={f.header} {...(f.current && { hint: `Current value: ${f.current}` })}>
          <Input value={values[f.variable] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [f.variable]: e.target.value }))} aria-label={f.header} />
        </Field>
      ))}
      <div className="row end">
        <Button variant="ghost" disabled={busy} onClick={() => void send(true)}>
          Skip row
        </Button>
        <Button variant="primary" type="submit" disabled={busy}>
          Save & next
        </Button>
      </div>
    </form>
  );
}

const colLetter = (n: number): string => (n > 26 ? colLetter(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));

/** Shown when the table's columns changed: the user confirms where each changed binding is now. */
function RemapForm({ job, onError }: { job: JobRecord; onError: (m: string) => void }) {
  const drift = job.columnDrift!;
  const [choice, setChoice] = useState<Record<string, number>>(() => Object.fromEntries(drift.entries.map((e) => [e.key, e.suggested ?? e.expected])));
  const [busy, setBusy] = useState(false);
  // Every column up to one past the last non-empty header (so a status column can be placed after the data).
  const width = Math.max(1 + drift.headers.reduce((n, h, i) => (h ? i + 1 : n), 0), ...drift.entries.map((e) => e.expected));
  const options = Array.from({ length: width }, (_, i) => ({ col: i + 1, label: `${colLetter(i + 1)}: ${drift.headers[i] || '(empty)'}` }));
  const save = async () => {
    setBusy(true);
    try {
      await request({ type: 'jobRemap', id: job.id, remap: choice });
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="pending"
      data-testid="column-remap"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="pending-title">The table's columns changed</div>
      <div className="small muted">Nothing was written. Choose where each column is now, then Resume. Existing values are kept.</div>
      {drift.entries.map((e) => (
        <Field key={e.key} label={`${e.header || `Column ${colLetter(e.expected)}`} (${e.variable ?? e.role})`} hint={`Was column ${colLetter(e.expected)}; ${e.kind}${e.found ? `, now "${e.found}" there` : ''}.`}>
          <Select value={choice[e.key]} onChange={(ev) => setChoice((c) => ({ ...c, [e.key]: Number(ev.target.value) }))} aria-label={`Column for ${e.header || e.key}`}>
            {options.map((o) => (
              <option key={o.col} value={o.col}>
                {o.label}
              </option>
            ))}
          </Select>
        </Field>
      ))}
      <div className="row end">
        <Button variant="primary" type="submit" disabled={busy}>
          Confirm columns
        </Button>
      </div>
    </form>
  );
}

/** Live view and controls of one table job. */
export function JobCard({ job }: { job: JobRecord }) {
  const { tasks, selectTask, setPage } = useBackground();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const s = job.stats;
  const handled = s.done + s.review + s.errors + s.skipped;
  const active = ['preparing', 'awaiting_plan_approval', 'running', 'awaiting_user'].includes(job.status);
  const task = job.current?.taskId ? tasks.find((t) => t.id === job.current!.taskId) : undefined;
  const rows = Object.entries(job.rows)
    .map(([r, st]) => ({ row: Number(r), ...st }))
    .filter((r) => r.outcome !== 'pending')
    .sort((a, b) => a.row - b.row);

  return (
    <>
      <Card
        title={
          <span className="row">
            <Badge tone={TONE[job.status]}>
              <span data-testid="job-status">{LABEL[job.status]}</span>
            </Badge>
            <span className="muted small truncate">{job.name}</span>
          </span>
        }
        actions={
          <>
            {(job.status === 'running' || job.status === 'awaiting_user') && (
              <Button size="sm" disabled={busy} onClick={() => void act(() => request({ type: 'jobPause', id: job.id }))}>
                Pause
              </Button>
            )}
            {job.status === 'paused' && (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void act(() => request({ type: 'jobResume', id: job.id }))}>
                Resume
              </Button>
            )}
            {(active || job.status === 'paused') && (
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void act(() => request({ type: 'jobStop', id: job.id }))}>
                Stop
              </Button>
            )}
          </>
        }
      >
        <div className="progress" aria-label={`${handled} of ${s.total} rows`}>
          <div className="progress-bar" style={{ width: `${s.total ? (100 * handled) / s.total : 100}%` }} />
        </div>
        <div className="task-stats muted small" data-testid="job-stats">
          <span>{handled}/{s.total} rows</span>
          <span>{s.done} done</span>
          {s.review > 0 && <span>{s.review} need review</span>}
          {s.errors > 0 && <span>{s.errors} failed</span>}
          {s.skipped > 0 && <span>{s.skipped} skipped</span>}
          {s.duplicates > 0 && <span>{s.duplicates} duplicates</span>}
          {s.processedBefore > 0 && <span>{s.processedBefore} handled earlier</span>}
        </div>
        {job.current && (
          <div className="small row">
            <span>Row {job.current.row}</span>
            {task && (
              <>
                <span className="muted">· agent: {task.status.replace(/_/g, ' ')}</span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    selectTask(task.id);
                    setPage('agent');
                  }}
                >
                  Open task
                </button>
              </>
            )}
          </div>
        )}
        {job.error && <div className="result-error small">{job.error}</div>}
        {job.status === 'awaiting_plan_approval' && job.plan && (
          <div className="pending" data-testid="job-plan-approval">
            <div className="pending-title">Review the plan used for every row</div>
            <pre className="text-out small">{outlinePlan(job.plan.steps)}</pre>
            <div className="small muted">Nothing is written to the table until you approve. Sensitive actions still ask for approval.</div>
            <div className="row end">
              <Button variant="ghost" disabled={busy} onClick={() => void act(() => request({ type: 'jobApprovePlan', id: job.id, approved: false }))}>
                Reject
              </Button>
              <Button variant="primary" disabled={busy} onClick={() => void act(() => request({ type: 'jobApprovePlan', id: job.id, approved: true }))}>
                Approve & run rows
              </Button>
            </div>
          </div>
        )}
        {job.status === 'paused' && job.columnDrift && <RemapForm key={job.columnDrift.detectedAt} job={job} onError={setError} />}
        {job.status === 'awaiting_user' && job.current?.manual && <ManualForm job={job} onError={setError} />}
        {job.current?.runId && job.status !== 'running' && (
          <div className="small">
            Row {job.current.row} is repeating the saved steps.{' '}
            <button type="button" className="link-btn" onClick={() => setPage('workflows')}>
              Open the Workflows tab
            </button>
          </div>
        )}
        {job.status === 'awaiting_user' && task && (
          <div className="small">
            The agent needs you on row {job.current!.row}.{' '}
            <button type="button" className="link-btn" onClick={() => { selectTask(task.id); setPage('agent'); }}>
              Answer in the Agent tab
            </button>
          </div>
        )}
        {error && <div className="result-error small" role="alert">{error}</div>}
      </Card>

      {rows.length > 0 && (
        <Card title="Rows">
          <table className="audit" data-testid="job-rows">
            <thead>
              <tr>
                <th style={{ width: 48 }}>Row</th>
                <th style={{ width: 90 }}>Result</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.row}>
                  <td>{r.row}</td>
                  <td>
                    <Badge tone={OUTCOME_TONE[r.outcome]}>{r.outcome}</Badge>
                  </td>
                  <td className="small">{r.note ?? ''}{r.repeated && ' · without AI'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <Card title="Job log">
        <div className="task-log">
          {job.log.slice(-60).map((e, i) => (
            <div key={i} className="log-entry">
              <div className="log-meta">
                <span>{formatTime(e.at)}</span>
                {e.row !== undefined && <span className="log-step">row {e.row}</span>}
              </div>
              <div className="log-text">{e.text}</div>
            </div>
          ))}
        </div>
      </Card>
    </>
  );
}
