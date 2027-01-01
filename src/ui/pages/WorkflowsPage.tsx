import { useCallback, useEffect, useState } from 'react';
import type { WorkflowSummary } from '../../workflows/WorkflowDefinitionRepository';
import type { WorkflowRun } from '../../workflows/types';
import { request, subscribe } from '../api/client';
import { Badge, Button, Card, Empty } from '../components/primitives';
import { RunPanel } from '../components/run/RunPanel';
import { WorkflowDetail } from '../components/workflows/WorkflowDetail';
import { WorkflowImport } from '../components/workflows/WorkflowImport';
import { WorkflowRunView } from '../components/workflows/WorkflowRunView';
import { RUN_LABEL, RUN_TONE } from '../components/workflows/labels';

/** Reusable workflows (Milestone 5, phase 5.2): library, publishing, run form, runs and the decisions they need. */
export function WorkflowsPage() {
  const [library, setLibrary] = useState<WorkflowSummary[]>([]);
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [selectedWorkflow, setSelectedWorkflow] = useState<string | null>(null);
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const [rev, setRev] = useState(0);
  const [runError, setRunError] = useState(false);

  const refresh = useCallback(() => {
    request({ type: 'wfList' }).then(setLibrary).catch(() => undefined);
    request({ type: 'wfRuns' })
      .then((list) => {
        setRunError(false);
        setRuns((current) => {
          const known = new Map(current.map((run) => [run.id, run]));
          return list.map((run) => {
            const previous = known.get(run.id);
            return previous && previous.updatedAt > run.updatedAt ? previous : run;
          });
        });
        setRev((n) => n + 1);
        // On open, show a run that needs the person, or one in progress.
        const live = list.find((r) => r.pending) ?? list.find((r) => r.status === 'running' || r.status === 'paused');
        if (live) setSelectedRun((cur) => cur ?? live.id);
      })
      .catch(() => setRunError(true));
  }, []);

  useEffect(() => {
    refresh();
    // Live run updates; the hub serves any number of panel connections.
    return subscribe((e) => {
      if (e.type !== 'workflowRun') return;
      setRuns((list) => [e.run, ...list.filter((r) => r.id !== e.run.id)].sort((a, b) => b.startedAt - a.startedAt));
      setRev((n) => n + 1);
    }, refresh);
  }, [refresh]);

  return (
    <div className="page">
      <RunPanel />
      {selectedRun && <WorkflowRunView key={selectedRun} runId={selectedRun} rev={rev} onDeleted={() => (setSelectedRun(null), refresh())} />}
      <Card title="Runs" actions={<Button size="sm" onClick={refresh}>Refresh runs</Button>}>
        {runError && <p className="small" role="alert">Saved runs could not be loaded. Refresh to try again.</p>}
        {runs.length === 0 ? (
          <div className="muted small">No runs yet.</div>
        ) : (
          <ul className="task-list" data-testid="wf-runs">
            {runs.map((r) => (
              <li key={r.id} className={`task-row ${r.id === selectedRun ? 'selected' : ''}`}>
                <button type="button" className="task-row-main" onClick={() => setSelectedRun(r.id)}>
                  <span className="truncate">
                    {r.definition?.name ?? library.find((w) => w.workflowId === r.workflowId)?.name ?? r.workflowId} · v{r.workflowVersion ?? '?'}
                  </span>
                  <span className="muted small">{new Date(r.startedAt).toLocaleString()}</span>
                </button>
                <Badge tone={r.pending ? 'warning' : RUN_TONE[r.status]}>{r.pending ? 'Needs you' : RUN_LABEL[r.status]}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {selectedWorkflow && <WorkflowDetail workflowId={selectedWorkflow} onStarted={(run) => (setSelectedRun(run.id), refresh())} />}
      <Card title="Workflows">
        {library.length === 0 ? (
          <Empty title="No workflows yet">Publish one below. Each published version is fixed; runs always use the version they started with.</Empty>
        ) : (
          <ul className="task-list" data-testid="wf-library">
            {library.map((w) => (
              <li key={w.workflowId} className={`task-row ${w.workflowId === selectedWorkflow ? 'selected' : ''}`}>
                <button type="button" className="task-row-main" onClick={() => setSelectedWorkflow(w.workflowId)}>
                  <span className="truncate">{w.name}</span>
                  <span className="muted small">{w.description}</span>
                </button>
                <Badge>v{w.latest}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <WorkflowImport
        onPublished={(id) => {
          refresh();
          setSelectedWorkflow(id);
        }}
      />
    </div>
  );
}
