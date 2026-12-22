import { useCallback, useEffect, useState } from 'react';
import type { UiRequest } from '../../../shared/types/messages';
import type { WorkflowDefinition } from '../../../workflows/types';
import type { RunView } from '../../../workflows/WorkflowRunner';
import { stepAtPath } from '../../../workflows/steps';
import { request } from '../../api/client';
import { Badge, Button, Card } from '../primitives';
import { ExportWarning } from '../ExportWarning';
import { download, errText } from '../research/labels';
import { CHECKPOINT_TONE, minutes, RUN_LABEL, RUN_TONE } from './labels';

const time = (t: number) => new Date(t).toLocaleTimeString();

/** A run: status, budget use, the decision a paused run needs, its steps and log (M5 phase 5.2). */
export function WorkflowRunView({ runId, rev, onDeleted }: { runId: string; rev: number; onDeleted: () => void }) {
  const [view, setView] = useState<RunView | null>(null);
  const [def, setDef] = useState<WorkflowDefinition | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The run export waits for the private-data confirmation (#44). */
  const [confirmingExport, setConfirmingExport] = useState(false);

  const load = useCallback(() => {
    request({ type: 'wfRunGet', runId }).then(setView).catch((e: unknown) => setError(errText(e)));
  }, [runId]);
  useEffect(load, [load, rev]);
  const workflowId = view?.run.workflowId;
  const version = view?.run.workflowVersion;
  // A table job's row carries its own steps (PERF-12): they are not in the library.
  const own = view?.run.definition;
  useEffect(() => {
    if (!workflowId) return;
    if (own) return setDef(own);
    request({ type: 'wfGet', workflowId, ...(version !== undefined && { version }) }).then(setDef).catch(() => setDef(null));
  }, [workflowId, version, runId, !own]);

  const act = async (req: UiRequest, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setError(null);
    try {
      await request(req);
      if (req.type === 'wfRunDelete') onDeleted();
      else load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const exportRun = async () => {
    try {
      const doc = await request({ type: 'wfRunExport', runId });
      download(`workflow-run-${runId}.json`, JSON.stringify(doc, null, 2), 'application/json');
    } catch (e) {
      setError(errText(e));
    }
  };

  if (!view) return <Card title="Run">{error ? <div className="small result-error">{error}</div> : <div className="muted small">Loading…</div>}</Card>;
  const { run, checkpoints } = view;
  const live = run.status === 'running' || run.status === 'queued';
  const finished = run.status === 'completed' || run.status === 'failed' || run.status === 'stopped';
  const stats = run.stats ?? { steps: 0, actions: 0, agentTasks: 0 };
  const usage = run.usage;
  const budget = def?.budget;
  // PERF-12: an uncertain step with postconditions can be settled by reading the page instead of repeating it.
  const pendingStep = run.pending?.kind === 'uncertain_step' && def ? stepAtPath(def.steps, run.pending.stepPath) : undefined;
  const canVerify = pendingStep?.type === 'action' && !!pendingStep.expect?.length;
  return (
    <Card title={`${def?.name ?? run.workflowId} · v${run.workflowVersion ?? '?'}`} actions={<Badge tone={RUN_TONE[run.status]}>{RUN_LABEL[run.status]}</Badge>}>
      <div className="stack" data-testid="wf-run">
        <div className="task-stats small muted">
          <span>Started {time(run.startedAt)}</span>
          <span>{stats.steps} step(s)</span>
          <span data-testid="wf-usage-actions">
            {stats.actions + (usage?.agentActions ?? 0)}
            {budget?.maxActions !== undefined && ` / ${budget.maxActions}`} action(s)
          </span>
          {usage && (
            <span>
              {usage.pages}
              {budget?.maxPages !== undefined && ` / ${budget.maxPages}`} page load(s)
            </span>
          )}
          {usage && (
            <span>
              {minutes(usage.activeMs)}
              {budget?.maxMinutes !== undefined && ` / ${budget.maxMinutes} min`} running
            </span>
          )}
          <span>{stats.agentTasks} agent task(s)</span>
        </div>

        {run.pending ? (
          <div className="banner banner-warning" data-testid="wf-pending">
            <div>{run.pending.message}</div>
            <div className="banner-actions">
              {run.pending.kind === 'uncertain_step' ? (
                <>
                  {canVerify && (
                    <Button size="sm" variant="primary" disabled={busy} onClick={() => void act({ type: 'wfRunResolve', runId, decision: 'verify' })} title="Read the page for this step's expected result. Nothing is clicked or typed; if the result is there, the step counts as done.">
                      Check the page
                    </Button>
                  )}
                  <Button size="sm" variant={canVerify ? undefined : 'primary'} disabled={busy} onClick={() => void act({ type: 'wfRunResolve', runId, decision: 'mark_done' })} title="It happened: never repeat it, and continue.">
                    Mark done
                  </Button>
                  <Button size="sm" disabled={busy} onClick={() => void act({ type: 'wfRunResolve', runId, decision: 'repeat' }, 'Run this step once more? Only do this if you checked it did not happen.')}>
                    Repeat it
                  </Button>
                  <Button size="sm" variant="danger" disabled={busy} onClick={() => void act({ type: 'wfRunResolve', runId, decision: 'stop' })}>
                    Stop run
                  </Button>
                </>
              ) : (
                <Button size="sm" variant="primary" disabled={busy} onClick={() => void act({ type: 'wfRunContinue', runId })}>
                  Continue
                </Button>
              )}
            </div>
          </div>
        ) : (
          run.error && <div className={`small ${run.status === 'failed' ? 'result-error' : 'warning-text'}`} data-testid="wf-run-error">{run.error}</div>
        )}
        {error && <div className="small result-error">{error}</div>}

        <div className="row wrap end">
          {live && (
            <Button size="sm" disabled={busy} onClick={() => void act({ type: 'wfRunPause', runId })}>
              Pause
            </Button>
          )}
          {run.status === 'paused' && !run.pending && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void act({ type: 'wfRunResume', runId })}>
              Resume
            </Button>
          )}
          {!finished && (
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void act({ type: 'wfRunStop', runId }, 'Stop this run? It cannot be resumed.')}>
              Stop
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={confirmingExport} onClick={() => setConfirmingExport(true)}>
            Export
          </Button>
          {finished && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ type: 'wfRunDelete', runId }, 'Delete this run and its records?')}>
              Delete
            </Button>
          )}
        </div>
        {confirmingExport && (
          <ExportWarning
            onConfirm={() => {
              setConfirmingExport(false);
              void exportRun();
            }}
            onCancel={() => setConfirmingExport(false)}
          />
        )}

        <details open={!finished}>
          <summary className="small">Steps ({checkpoints.length} record(s))</summary>
          <table className="usage-table" data-testid="wf-checkpoints">
            <thead>
              <tr>
                <th>Step</th>
                <th>Item</th>
                <th>State</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {checkpoints.map((c) => (
                <tr key={c.id}>
                  <td className="mono">{c.stepPath.join(' › ')}</td>
                  <td>{c.iterations.length ? c.iterations.map((i) => i + 1).join('.') : ''}</td>
                  <td>
                    <Badge tone={CHECKPOINT_TONE[c.state]}>{c.state}</Badge>
                  </td>
                  <td className="small">{c.error ? `${c.error.code}: ${c.error.message}` : typeof c.output === 'string' ? c.output.slice(0, 120) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
        <details>
          <summary className="small">Log ({run.log.length})</summary>
          <ul className="task-log">
            {run.log.map((l, i) => (
              <li key={i} className={`log-entry ${l.level === 'error' ? 'log-error' : l.level === 'warn' ? 'log-uncertain' : ''}`}>
                <span className="log-meta">{time(l.at)}</span> <span className="log-text">{l.stepId ? `[${l.stepId}] ` : ''}{l.message}</span>
              </li>
            ))}
          </ul>
        </details>
      </div>
    </Card>
  );
}
