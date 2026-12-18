import type { TimelineEntry } from '../../shared/types/messages';
import { useBackground } from '../hooks/useBackground';
import { Badge, Button, Card, Empty } from '../components/primitives';
import { formatTime, resultTone, riskTone, verificationLabel } from '../components/format';

function phaseBadge(e: TimelineEntry) {
  switch (e.phase) {
    case 'started':
      return <Badge tone="accent">Running</Badge>;
    case 'awaiting_approval':
      return <Badge tone="warning">Awaiting approval</Badge>;
    case 'blocked':
      return <Badge tone="danger">{e.result?.error?.code === 'APPROVAL_REJECTED' ? 'Rejected' : 'Blocked'}</Badge>;
    case 'failed':
      return <Badge tone="danger">{e.result?.error?.code ?? 'Failed'}</Badge>;
    case 'completed':
      return <Badge tone={e.result ? resultTone(e.result) : 'success'}>{e.result ? verificationLabel(e.result.verification.status) : 'Done'}</Badge>;
  }
}

/** Live list of action executions; one row per execution showing its latest phase. */
export function TimelinePage() {
  const { timeline, clearTimeline } = useBackground();
  const latest = new Map<string, TimelineEntry>();
  for (const e of timeline) latest.set(e.executionId, e);
  const rows = [...latest.values()].reverse();
  return (
    <div className="page">
      <Card title="Timeline" actions={rows.length > 0 && <Button size="sm" variant="ghost" onClick={clearTimeline}>Clear</Button>}>
        {rows.length === 0 && <Empty title="Nothing yet">Actions appear here as they run.</Empty>}
        <ol className="timeline" data-testid="timeline">
          {rows.map((e) => (
            <li key={e.executionId} className={`tl-item tl-${e.phase}`}>
              <div className="tl-dot" />
              <div className="tl-body">
                <div className="tl-head">
                  <span className="tl-summary">{e.summary}</span>
                  {phaseBadge(e)}
                </div>
                <div className="tl-meta">
                  <span>{formatTime(e.timestamp)}</span>
                  <span>{e.initiator}</span>
                  {e.risk && e.risk !== 'low' && <Badge tone={riskTone(e.risk)}>{e.risk}</Badge>}
                  {e.result && <span>{e.result.durationMs} ms</span>}
                </div>
                {e.result?.error && <div className="tl-error">{e.result.error.message}</div>}
                {e.result?.success && e.result.verification.evidence.length > 0 && <div className="tl-evidence">{e.result.verification.evidence.join(' · ')}</div>}
              </div>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}
