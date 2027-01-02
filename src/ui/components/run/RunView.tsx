import { useEffect, useState } from 'react';
import type { CapabilityRunView, FindingView, ItemViewState, RunViewStatus } from '../../../capabilities/types';
import { request } from '../../api/client';
import { Badge, Button, type Tone } from '../primitives';
import { SiteMapView } from './SiteMapView';

const STATUS: Record<RunViewStatus, [string, Tone]> = {
  running: ['Running', 'accent'], waiting: ['Waiting to retry', 'warning'], paused: ['Paused', 'neutral'],
  needs_you: ['Needs you', 'warning'], finished: ['Finished', 'success'], stopped: ['Stopped', 'neutral'],
};
const ITEM: Record<ItemViewState, [string, Tone]> = {
  waiting: ['waiting', 'neutral'], running: ['checking', 'accent'], retrying: ['will retry', 'warning'],
  completed: ['done', 'success'], blocked: ['blocked', 'warning'], failed: ['failed', 'danger'],
};

export const isOver = (r: CapabilityRunView): boolean => r.status === 'finished' || r.status === 'stopped';
/** Pages without a result. */
export const openPages = (r: CapabilityRunView): string[] => r.items.filter((i) => i.state !== 'completed').map((i) => i.url);

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

function Findings({ title, list, open }: { title: string; list: FindingView[]; open?: boolean }) {
  if (!list.length) return null;
  return (
    <details open={open}>
      <summary>{title} ({list.length})</summary>
      <ul className="memory-list">
        {list.map((f) => (
          <li key={f.fingerprint} className="memory-record small">
            <strong>{f.priority} · {f.title}</strong>
            <span>{f.actual}</span>
            <span className="muted">Expected: {f.expected}. Pages: {f.routes.join(', ')}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** One run: progress, results as they arrive, and the controls that apply now. */
export function RunView({ run, onChange, onError, onAgain, onReport }: { run: CapabilityRunView; onChange: (r: CapabilityRunView) => void; onError: (m: string) => void; onAgain: (r: CapabilityRunView) => void; onReport: () => void }) {
  const [busy, setBusy] = useState(false);
  const [, tick] = useState(0);
  const waiting = run.status === 'waiting';
  useEffect(() => {
    if (!waiting) return undefined;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [waiting]);
  const send = (type: 'capabilityPause' | 'capabilityResume' | 'capabilityCancel') => {
    setBusy(true);
    void request({ type, planId: run.planId }).then(onChange).catch((e: unknown) => onError(e instanceof Error ? e.message : String(e))).finally(() => setBusy(false));
  };
  const n = (s: ItemViewState) => run.items.filter((i) => i.state === s).length;
  const [done, blocked, failed, total] = [n('completed'), n('blocked'), n('failed'), run.items.length];
  const over = isOver(run);
  const [label, tone]: [string, Tone] = run.finalizing ? ['Finalizing', 'accent'] : STATUS[run.status];
  const c = run.changes;
  const change = (text: string, list: string[]) => list.length > 0 && <li>{text}: {list.join('; ')}</li>;
  return (
    <section className="memory-record" data-testid="capability-run" aria-label={`${run.label}, ${run.projectName}`}>
      <div className="row wrap">
        <Badge tone={tone}>{label}</Badge>
        <strong>{run.label}</strong>
        <span className="small muted">{run.projectName}: {run.environmentLabel}, {new Date(run.startedAt).toLocaleString()}</span>
      </div>
      {!run.map && <div className="progress" role="progressbar" aria-label="Pages checked" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done + blocked + failed}>
        <div className="progress-bar" style={{ width: `${total ? (100 * (done + blocked + failed)) / total : 0}%` }} />
      </div>}
      <div className="small" role="status">
        {run.map ? `${run.map.opened} pages opened, ${Object.values(run.map.totals).reduce((a, b) => a + b, 0)} known.` : `${done} of ${total} pages done, ${blocked} blocked, ${failed} failed, ${total - done - blocked - failed} ${run.status === 'stopped' ? 'not checked' : 'remaining'}.`}
      </div>
      <div className="small muted">
        Working time {duration(run.activeMs)}.{run.remainingMs !== undefined && ` About ${duration(run.remainingMs)} of work left (estimate).`}
        {run.background && ` ${run.background.running} pages open in background tabs, ${run.background.waiting} waiting.`}
        {run.nextAttemptAt !== undefined && ` Next try in ${duration(Math.max(0, run.nextAttemptAt - Date.now()))}.`}
      </div>
      {run.message && <div className="small" role="alert">{run.message}</div>}
      <div className="row wrap">
        {((run.status === 'running' && !run.finalizing) || waiting) && <Button size="sm" disabled={busy} onClick={() => send('capabilityPause')}>Pause</Button>}
        {(run.status === 'paused' || run.status === 'needs_you') && <Button size="sm" variant="primary" disabled={busy} onClick={() => send('capabilityResume')}>Resume</Button>}
        {!over && !run.finalizing && <Button size="sm" variant="ghost" disabled={busy} onClick={() => send('capabilityCancel')}>Stop run</Button>}
        {over && openPages(run).length > 0 && <Button size="sm" onClick={() => onAgain(run)}>{run.map ? 'Review it again' : 'Review unfinished pages again'}</Button>}
        {run.report?.saved && <Button size="sm" onClick={onReport}>Open the reports</Button>}
      </div>
      {run.report?.saved === false && <div className="small" role="alert">No report was saved. {run.report.reason}</div>}
      {run.map && <SiteMapView map={run.map} />}
      <Findings title="Problems" list={run.defects} open />
      <Findings title="Possible problems, not proven" list={run.hypotheses} />
      <Findings title="Could not be checked" list={run.untested} />
      {over && done > 0 && !run.defects.length && <div className="small">No problems found by this check. It covers only what the plan lists.</div>}
      {run.leftOut > 0 && <div className="small muted">{run.leftOut} results were left out because private data could not be removed safely.</div>}
      {c && (
        <div className="small" data-testid="run-changes">
          <strong>Since the run of {new Date(c.comparedWith).toLocaleString()}</strong>
          {c.added.length + c.remaining.length + c.gone.length + c.notChecked.length === 0 ? <div>No change.</div> : (
            <ul>
              {change('New', c.added)}
              {change('Still there', c.remaining)}
              {change('No longer seen', c.gone)}
              {change('Not checked again', c.notChecked)}
            </ul>
          )}
        </div>
      )}
      {!run.map && <details>
        <summary>Pages ({total})</summary>
        <ul className="memory-list">
          {run.items.map((i) => (
            <li key={i.id} className="small">
              <Badge tone={ITEM[i.state][1]}>{ITEM[i.state][0]}</Badge> <span style={{ overflowWrap: 'anywhere' }}>{i.url}</span>
              {i.message && <div className="muted">{i.message}</div>}
            </li>
          ))}
        </ul>
      </details>}
    </section>
  );
}
