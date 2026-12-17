import { useState } from 'react';
import type { ResearchAssignment, ResearchRun } from '../../../research/types';
import { request } from '../../api/client';
import { Button, TextArea } from '../primitives';
import { errText } from './labels';

/** The coordinator's proposed requests for a round: send, skip or reword each, then approve. */
export function ApprovalPanel({ projectId, run, assignments, names, onError }: { projectId: string; run: ResearchRun; assignments: ResearchAssignment[]; names: Record<string, string>; onError: (m: string) => void }) {
  const [skip, setSkip] = useState<Set<string>>(new Set());
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const sending = assignments.filter((a) => !skip.has(a.id)).length;

  const approve = async () => {
    setBusy(true);
    try {
      const changed = Object.fromEntries(Object.entries(edits).filter(([id, text]) => !skip.has(id) && text !== assignments.find((a) => a.id === id)?.prompt));
      await request({ type: 'researchRunApprove', projectId, runId: run.id, skip: [...skip], edits: changed });
    } catch (e) {
      onError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pending" data-testid="round-approval">
      <div className="pending-title">The coordinator proposes {assignments.length} request(s). Review them before anything is sent.</div>
      {run.delegation?.warnings.length ? (
        <ul className="small warning-text">
          {run.delegation.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      ) : null}
      {assignments.map((a) => (
        <div key={a.id} className="approval-item">
          <label className="check-inline">
            <input
              type="checkbox"
              checked={!skip.has(a.id)}
              onChange={(e) =>
                setSkip((s) => {
                  const n = new Set(s);
                  if (e.target.checked) n.delete(a.id);
                  else n.add(a.id);
                  return n;
                })
              }
              aria-label={`Send request to ${names[a.sessionId] ?? 'researcher'}`}
            />
            <strong>{names[a.sessionId] ?? a.sessionId}</strong>
          </label>
          <TextArea rows={3} disabled={skip.has(a.id)} value={edits[a.id] ?? a.prompt} onChange={(e) => setEdits((x) => ({ ...x, [a.id]: e.target.value }))} aria-label={`Prompt for ${names[a.sessionId] ?? 'researcher'}`} />
        </div>
      ))}
      <div className="row end">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void approve()}>
          {sending ? `Approve & send ${sending}` : 'Skip all and continue'}
        </Button>
      </div>
    </div>
  );
}
