import { useState } from 'react';
import type { ApplicationRecord, PayloadReview } from '../../../jobsearch/application/submission';
import { Badge, Button, Card, Toggle } from '../primitives';

/**
 * The exact application the owner approves (#364). The approval belongs to one
 * payload: when the page or an answer changes, the tick is gone.
 */
export function ApplicationReview({ review, busy, similar = [], onApprove }: {
  review: PayloadReview;
  busy: boolean;
  /** Earlier applications that may be for the same job. */
  similar?: readonly ApplicationRecord[];
  onApprove: (fingerprint: string, notDuplicates: string[]) => void;
}) {
  const [ticked, setTicked] = useState('');
  const [other, setOther] = useState('');
  const { payload: p, fingerprint, problems } = review;
  const approved = ticked === fingerprint;
  const distinct = !similar.length || other === fingerprint;
  return (
    <Card title="Review before sending">
      <div data-testid="application-review" className="stack small">
        <p><b>{p.title}</b> at <b>{p.employer}</b>{p.requisitionId && ` · requisition ${p.requisitionId}`}{p.deadline && ` · closes ${p.deadline}`}</p>
        <p>Goes to <b>{p.destination}</b> as {p.applicantEmail}</p>
        <table>
          <tbody>
            {p.answers.map((a, i) => <tr key={i}><th scope="row">{a.section && <span className="muted">{a.section} · </span>}{a.label}</th><td>{a.value || <span className="muted">empty</span>}</td></tr>)}
          </tbody>
        </table>
        <p>{p.documents.length ? p.documents.map((d) => `${d.field}: ${d.name}, version ${d.version}`).join(' · ') : 'No documents attached.'}</p>
        {p.documents.length > 0 && <p className="muted">Files are recognized by name. Check that you attached the right version.</p>}
        {p.declarations.map((d, i) => <p key={i}>{d.checked ? '☑' : '☐'} {d.label}</p>)}
        {problems.length > 0 && <ul className="warning-text" role="alert">{problems.map((x) => <li key={x}>{x}</li>)}</ul>}
        {similar.length > 0 && <Toggle checked={distinct} onChange={(v) => setOther(v ? fingerprint : '')} label={`You already applied to ${p.employer} for “${p.title}”. This is another job`} />}
        <Toggle checked={approved} onChange={(v) => setTicked(v ? fingerprint : '')} label={`Send exactly this application to ${p.employer}, once`} />
        <Button variant="primary" disabled={busy || !approved || !distinct || problems.length > 0} onClick={() => { setTicked(''); onApprove(fingerprint, similar.map((s) => s.id)); }}>Submit application</Button>
      </div>
    </Card>
  );
}

const TONE: Partial<Record<ApplicationRecord['status'], 'success' | 'warning'>> = { confirmed: 'success', uncertain: 'warning', submitting: 'warning' };

/** Applications with their status, dates and evidence. */
export function ApplicationTracker({ records, busy, onCheck }: { records: readonly ApplicationRecord[]; busy: boolean; onCheck: (id: string) => void }) {
  if (!records.length) return <p className="muted small">No applications yet.</p>;
  return (
    <ul data-testid="application-tracker" className="stack small">
      {records.map((r) => {
        const last = r.history[r.history.length - 1];
        return (
          <li key={r.id}>
            <b>{r.title}</b> · {r.employer} <Badge tone={TONE[r.status]}>{r.status.replace(/_/g, ' ')}</Badge>
            {last && <div className="muted">{new Date(last.at).toISOString().slice(0, 10)} · {last.evidence}{r.reference && ` · reference ${r.reference}`}</div>}
            {(r.status === 'uncertain' || r.status === 'submitted') && <Button size="sm" disabled={busy} onClick={() => onCheck(r.id)}>Check the open page</Button>}
          </li>
        );
      })}
    </ul>
  );
}
