import { useEffect, useState } from 'react';
import { useBackground } from '../hooks/useBackground';
import { Badge, Button } from './primitives';

function useCountdown(expiresAt: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [expiresAt]);
  return Math.max(0, Math.floor((expiresAt - now) / 1000));
}

/** Sticky prompt for pending approvals. Oldest request first. */
export function ApprovalBar() {
  const { approvals, resolveApproval } = useBackground();
  const current = approvals[0];
  const seconds = useCountdown(current?.expiresAt ?? 0);
  if (!current) return null;
  return (
    <div className="approval" role="alertdialog" aria-label="Approval required" data-testid="approval-bar">
      <div className="approval-head">
        <Badge tone="warning">Approval required</Badge>
        {approvals.length > 1 && <span className="muted">+{approvals.length - 1} more</span>}
        <span className="muted approval-timer">{seconds}s</span>
      </div>
      <div className="approval-summary">{current.summary}</div>
      <ul className="approval-reasons">
        {current.reasons.map((r, i) => (
          <li key={i}>{r}</li>
        ))}
      </ul>
      {current.action.type === 'type' && (
        <div className="approval-detail">
          Text: <code>{current.action.text}</code>
        </div>
      )}
      {current.action.type === 'clickAt' && (
        <div className="approval-point" data-testid="approval-point">
          {current.preview?.startsWith('data:image/') ? (
            <img className="approval-preview" src={current.preview} alt="Where the click will land (red crosshair)" data-testid="approval-preview" />
          ) : (
            <div className="approval-detail">No preview: look at the page before approving.</div>
          )}
          <div className="approval-detail">
            The agent chose this point from a screenshot and describes it as: <q>{current.action.description}</q>
            {current.target && (
              <>
                {' '}The page says the point is on {current.target.role} <q>{current.target.name || current.target.text || current.target.tag}</q>.
              </>
            )}
          </div>
        </div>
      )}
      <div className="approval-actions">
        <Button variant="danger" onClick={() => void resolveApproval(current.id, false)}>
          Reject
        </Button>
        <Button variant="primary" onClick={() => void resolveApproval(current.id, true)}>
          Approve
        </Button>
      </div>
    </div>
  );
}
