import { useState } from 'react';
import { RETEST_STATUSES, type RetestStatus } from '../../../qa/report/annotations';
import { RETEST_LABELS, STATE_LABELS, plural, timeText, type FindingView } from '../../../qa/report/view';
import { request } from '../../api/client';
import { Badge, Button, Field, Input, Select, TextArea, type Tone } from '../primitives';
import { errText } from '../research/labels';
import { IssuePanel } from './IssuePanel';

const RETEST_TONE: Record<RetestStatus, Tone> = { 'not-retested': 'neutral', passed: 'success', failed: 'danger', blocked: 'warning' };

/** The owner's notes on one finding. Saved together; the background removes private data from them. */
function NotesForm({ f, onSaved }: { f: FindingView; onSaved: () => void }) {
  const [owner, setOwner] = useState(f.owner ?? '');
  const [criteria, setCriteria] = useState(f.criteria.join('\n'));
  const [before, setBefore] = useState(f.suggestion?.before ?? '');
  const [after, setAfter] = useState(f.suggestion?.after ?? '');
  const [status, setStatus] = useState(f.retest.status);
  const [note, setNote] = useState(f.retest.note ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const lines = criteria.split('\n').map((l) => l.trim()).filter(Boolean);
      await request({
        type: 'qaFindingAnnotate',
        fingerprint: f.fingerprint,
        patch: {
          owner,
          ...(lines.join('\n') !== f.criteria.join('\n') && { criteria: lines }),
          suggestion: before.trim() || after.trim() ? { before, after } : null,
          // Sent only when it changed: saving a status also sets the time of the retest.
          ...((status !== f.retest.status || note !== (f.retest.note ?? '')) && { retest: { status, note } }),
        },
      });
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="stack"
      aria-label={`Notes on ${f.title}`}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <Field label="Owner" hint="A name or a role. Email addresses are removed.">
        <Input value={owner} maxLength={120} onChange={(e) => setOwner(e.target.value)} />
      </Field>
      <Field label="Fixed when" hint="One condition per line. Empty: the check's own condition.">
        <TextArea rows={3} value={criteria} onChange={(e) => setCriteria(e.target.value)} />
      </Field>
      <Field label="Suggested change: before">
        <TextArea rows={2} value={before} onChange={(e) => setBefore(e.target.value)} />
      </Field>
      <Field label="Suggested change: after">
        <TextArea rows={2} value={after} onChange={(e) => setAfter(e.target.value)} />
      </Field>
      <Field label="Retest result">
        <Select value={status} onChange={(e) => setStatus(e.target.value as RetestStatus)}>
          {RETEST_STATUSES.map((s) => (
            <option key={s} value={s}>
              {RETEST_LABELS[s]}
            </option>
          ))}
        </Select>
      </Field>
      {status !== 'not-retested' && (
        <Field label="Retest note">
          <Input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
        </Field>
      )}
      {error && (
        <div className="error-text" role="alert">
          {error}
        </div>
      )}
      <div className="row">
        <Button type="submit" size="sm" variant="primary" disabled={busy}>
          Save notes
        </Button>
      </div>
    </form>
  );
}

export function FindingItem({ runId, f, onSaved }: { runId: string; f: FindingView; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [issue, setIssue] = useState(false);
  return (
    <li data-testid="qa-finding">
      <details className="target-box">
        <summary>
          {f.title} <Badge>{f.priority}</Badge> <Badge>{STATE_LABELS[f.state]}</Badge> <Badge tone={RETEST_TONE[f.retest.status]}>{RETEST_LABELS[f.retest.status]}</Badge>
        </summary>
        <div className="stack small">
          <div>{f.priorityReason}</div>
          <strong>{f.state === 'untested' ? 'Planned check (did not run)' : 'Observed'}</strong>
          <div>Expected: {f.expected}</div>
          <div>Actual: {f.actual}</div>
          <div className="muted">
            {f.state !== 'untested' && `${f.frequency.failures} of ${plural(f.frequency.attempts, 'attempt')} failed. `}
            {f.stateReason} Routes: {f.routes.join(', ')}. Devices: {f.devices.join(', ')}.
          </div>
          {f.steps.length > 0 && (
            <ol>
              {f.steps.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ol>
          )}
          <strong>Suggested (not applied, not tested)</strong>
          {f.suggestion && (
            <>
              <div>Before: {f.suggestion.before}</div>
              <div>After: {f.suggestion.after}</div>
            </>
          )}
          <div>Fixed when: {f.criteria.join(' ')}</div>
          <div>Owner: {f.owner ?? 'Not assigned'}</div>
          <div>
            Retest: {RETEST_LABELS[f.retest.status]}
            {f.retest.at !== undefined && `, ${timeText(f.retest.at)}`}
            {f.retest.note && `. ${f.retest.note}`}
          </div>
          {editing ? (
            <NotesForm
              f={f}
              onSaved={() => {
                setEditing(false);
                onSaved();
              }}
            />
          ) : (
            <div className="row">
              <Button size="sm" onClick={() => setEditing(true)} aria-label={`Edit notes on ${f.title}`}>
                Edit notes
              </Button>
              <Button size="sm" aria-expanded={issue} onClick={() => setIssue(!issue)} aria-label={`GitHub issue for ${f.title}`}>
                GitHub issue
              </Button>
            </div>
          )}
          {issue && !editing && <IssuePanel runId={runId} f={f} />}
        </div>
      </details>
    </li>
  );
}
