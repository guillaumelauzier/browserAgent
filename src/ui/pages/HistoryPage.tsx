import { useCallback, useEffect, useState } from 'react';
import { useBackground } from '../hooks/useBackground';
import { TaskRow } from './AgentPage';
import { isTerminal } from '../components/agent/status';
import type { AuditEntry } from '../../shared/types/messages';
import { request } from '../api/client';
import { Badge, Button, Card, Empty } from '../components/primitives';
import { formatTime, riskTone } from '../components/format';

const OUTCOME_TONE = { success: 'success', failure: 'danger', blocked: 'danger', rejected: 'warning' } as const;

function TaskHistory() {
  const { tasks, refreshTasks } = useBackground();
  return (
    <Card title="Tasks" actions={<Button size="sm" variant="ghost" onClick={refreshTasks}>Refresh</Button>}>
      {tasks.length === 0 && <Empty title="No tasks">Agent tasks are kept on this device so you can review or resume them.</Empty>}
      {tasks.length > 0 && (
        <ul className="task-list">
          {tasks.map((t) => (
            <TaskRow
              key={t.id}
              task={t}
              onDelete={isTerminal(t) || t.status === 'paused' ? () => void request({ type: 'deleteTask', id: t.id }).then(refreshTasks) : undefined}
            />
          ))}
        </ul>
      )}
    </Card>
  );
}

/** Task history and the persistent audit trail (IndexedDB). Typed text is stored only as a length. */
export function HistoryPage() {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const load = useCallback(() => {
    request({ type: 'getAuditLog', limit: 200 }).then(setEntries).catch(() => setEntries([]));
  }, []);
  useEffect(load, [load]);

  return (
    <div className="page">
      <TaskHistory />
      <Card
        title="Audit log"
        actions={
          <>
            <Button size="sm" variant="ghost" onClick={load}>Refresh</Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                if (confirm('Clear the audit log? This cannot be undone.')) void request({ type: 'clearAuditLog' }).then(load);
              }}
            >
              Clear
            </Button>
          </>
        }
      >
        {entries && entries.length === 0 && <Empty title="No entries">Every action attempt, including blocked and rejected ones, is recorded here.</Empty>}
        {entries && entries.length > 0 && (
          <table className="audit">
            <thead>
              <tr>
                <th>Time</th>
                <th>Action</th>
                <th>Site</th>
                <th>Outcome</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id}>
                  <td className="nowrap">{formatTime(e.timestamp)}</td>
                  <td>
                    {e.actionType}
                    {e.targetSummary && <div className="muted small truncate">{e.targetSummary}</div>}
                  </td>
                  <td className="truncate">{e.origin ? new URL(e.origin).host : '—'}</td>
                  <td>
                    <Badge tone={OUTCOME_TONE[e.outcome]}>{e.errorCode ?? e.outcome}</Badge>
                    {e.risk !== 'low' && <Badge tone={riskTone(e.risk)}>{e.risk}</Badge>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
