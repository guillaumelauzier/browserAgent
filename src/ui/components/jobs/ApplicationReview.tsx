import { useState } from 'react';
import type { ApplicationRecord, OwnerDecision, PayloadReview } from '../../../jobsearch/application/submission';
import { Badge, Button, Card, Field, Input, Select, Toggle } from '../primitives';

/**
 * The exact application the owner approves (#364). The approval belongs to one
 * payload: when the page or an answer changes, the tick is gone.
 */
export function ApplicationReview({ review, busy, similar = [], earlierSteps, onApprove }: {
  review: PayloadReview;
  busy: boolean;
  /** Earlier applications that may be for the same job. */
  similar?: readonly ApplicationRecord[];
  /** Ask the owner about steps the last page does not show. */
  earlierSteps?: boolean;
  onApprove: (fingerprint: string, notDuplicates: string[]) => void;
}) {
  const [ticked, setTicked] = useState('');
  const [other, setOther] = useState('');
  const [steps, setSteps] = useState('');
  const { payload: p, fingerprint, problems } = review;
  const approved = ticked === fingerprint;
  const distinct = !similar.length || other === fingerprint;
  const checked = !earlierSteps || steps === fingerprint;
  return (
    <Card title="Review before sending">
      <div data-testid="application-review" className="stack small">
        <p><b>{p.title}</b> at <b>{p.employer}</b>{p.requisitionId && ` · requisition ${p.requisitionId}`}{p.deadline && ` · closes ${p.deadline}`}</p>
        <p>Goes to <b>{p.destination}</b> {p.applicantEmail && ` as ${p.applicantEmail}`}</p>
        <table>
          <tbody>
            {p.answers.map((a, i) => <tr key={i}><th scope="row">{a.section && <span className="muted">{a.section} · </span>}{a.label}</th><td>{a.value || <span className="muted">empty</span>}</td></tr>)}
          </tbody>
        </table>
        <p>{p.documents.length ? p.documents.map((d) => `${d.field}: ${d.name}, version ${d.version}`).join(' · ') : 'No documents attached.'}</p>
        {p.documents.length > 0 && <p className="muted">Check the attached documents and their approved versions.</p>}
        {p.declarations.map((d, i) => <p key={i}>{d.checked ? '☑' : '☐'} {d.label}</p>)}
        {problems.length > 0 && <ul className="warning-text" role="alert">{problems.map((x) => <li key={x}>{x}</li>)}</ul>}
        {similar.length > 0 && <Toggle checked={distinct} onChange={(v) => setOther(v ? fingerprint : '')} label={`You already applied to ${p.employer} for “${p.title}”. This is another job`} />}
        {earlierSteps && (
          <>
            <p className="warning-text">Only the page that is open now is listed. Answers and files from earlier steps of the form are not shown here.</p>
            <Toggle checked={checked} onChange={(v) => setSteps(v ? fingerprint : '')} label="I checked every earlier step in the form myself, or there was none" />
          </>
        )}
        <Toggle checked={approved} onChange={(v) => setTicked(v ? fingerprint : '')} label={`Send exactly this application to ${p.employer}, once`} />
        <Button variant="primary" disabled={busy || !approved || !distinct || !checked || problems.length > 0} onClick={() => { setTicked(''); setSteps(''); onApprove(fingerprint, similar.map((s) => s.id)); }}>Submit application</Button>
      </div>
    </Card>
  );
}

const TONE: Partial<Record<ApplicationRecord['status'], 'success' | 'warning'>> = { confirmed: 'success', uncertain: 'warning', submitting: 'warning' };

const DECISIONS: Record<OwnerDecision, string> = { submitted: 'I sent it myself', confirmed: 'It arrived', not_sent: 'It did not arrive', rejected: 'They declined', withdrawn: 'I withdrew it' };
const decisionsFor = (s: ApplicationRecord['status']): OwnerDecision[] =>
  s === 'uncertain' ? ['confirmed', 'not_sent', 'rejected', 'withdrawn'] : s === 'submitted' ? ['confirmed', 'rejected', 'withdrawn'] : s === 'confirmed' ? ['rejected', 'withdrawn'] : [];

/** What the owner knows about an application, with how they know it. */
function Decide({ record, busy, onDecide }: { record: ApplicationRecord; busy: boolean; onDecide: (id: string, decision: OwnerDecision, evidence: string) => void }) {
  const [decision, setDecision] = useState<OwnerDecision | ''>('');
  const [evidence, setEvidence] = useState('');
  return (
    <details>
      <summary>Record what you know</summary>
      <div className="stack">
        <Select aria-label="What happened" value={decision} onChange={(e) => setDecision(e.target.value as OwnerDecision)}>
          <option value="">What happened?</option>
          {decisionsFor(record.status).map((d) => <option key={d} value={d}>{DECISIONS[d]}</option>)}
        </Select>
        <Input aria-label="How you know" placeholder="How you know, for example an e-mail" value={evidence} onChange={(e) => setEvidence(e.target.value)} />
        {decision === 'not_sent' && <p className="warning-text">Record this only if you are sure. The application can then be sent again after a new review.</p>}
        <Button size="sm" disabled={busy || !decision || !evidence.trim()} onClick={() => onDecide(record.id, decision as OwnerDecision, evidence)}>Save</Button>
      </div>
    </details>
  );
}

/** Applications with their status, dates and evidence. */
export function ApplicationTracker({ records, busy, onCheck, onDecide, onRemove }: {
  records: readonly ApplicationRecord[];
  busy: boolean;
  onCheck: (id: string) => void;
  onDecide?: (id: string, decision: OwnerDecision, evidence: string) => void;
  onRemove?: (r: ApplicationRecord) => void;
}) {
  const [filter, setFilter] = useState('all');
  if (!records.length) return <p className="muted small">No applications yet.</p>;
  const pending = records.filter((r) => r.status === 'submitted' || r.status === 'uncertain');
  const shown = (filter === 'all' ? records : filter === 'pending' ? pending : records.filter((r) => r.status === filter))
    .slice().sort((a, b) => (b.history.at(-1)?.at ?? 0) - (a.history.at(-1)?.at ?? 0));
  return (
    <>
    <Field label="Application status">
      <Select value={filter} onChange={(e) => setFilter(e.target.value)}>
        <option value="all">All applications ({records.length})</option>
        <option value="pending">Awaiting receipt ({pending.length})</option>
        <option value="draft">Drafts</option>
        <option value="awaiting_approval">Awaiting approval</option>
        <option value="confirmed">Confirmed</option>
        <option value="rejected">Rejected</option>
        <option value="withdrawn">Withdrawn</option>
      </Select>
    </Field>
    {!shown.length && <p className="muted small">No applications with this status.</p>}
    <ul data-testid="application-tracker" className="stack small">
      {shown.map((r) => {
        const last = r.history[r.history.length - 1];
        return (
          <li key={r.id}>
            <b>{r.title}</b> · {r.employer} <Badge tone={TONE[r.status]}>{r.status.replace(/_/g, ' ')}</Badge>
            {last && <div className="muted">{new Date(last.at).toISOString().slice(0, 10)} · {last.evidence}{r.reference && ` · reference ${r.reference}`}</div>}
            {(r.status === 'uncertain' || r.status === 'submitted') && <Button size="sm" disabled={busy} onClick={() => onCheck(r.id)}>Check the open page</Button>}
            {onDecide && decisionsFor(r.status).length > 0 && <Decide key={r.status} record={r} busy={busy} onDecide={onDecide} />}
            {onRemove && r.status !== 'submitting' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onRemove(r)}>Remove</Button>}
          </li>
        );
      })}
    </ul>
    </>
  );
}
