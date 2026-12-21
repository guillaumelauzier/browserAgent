import { useEffect, useState } from 'react';
import { routingRationaleText, type TaskComplexity } from '../../../agent/complexity';
import type { TaskMetrics, TaskRecord, TaskStage } from '../../../agent/types';
import { checkPerfConsistency, summarizePerformance } from '../../../agent/perf/performanceSummary';
import { Button } from '../primitives';
import { performanceLines, performanceReport, safeModelName } from './performanceReport';

const secs = (ms: number) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`);

/**
 * What the task is doing right now and for how long (#144): waiting for the
 * model, checking its answer, reading the page or running a browser action.
 */
export function TaskStageLine({ stage, now: fixedNow }: { stage: TaskStage; now?: number }) {
  const [now, setNow] = useState(() => fixedNow ?? Date.now());
  useEffect(() => {
    if (fixedNow !== undefined) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [fixedNow]);
  const elapsed = Math.max(0, (fixedNow ?? now) - stage.since);
  return (
    <div className="small" data-testid="task-stage" data-stage={stage.kind}>
      <span className="muted">Stage: </span>
      {stage.label} · {secs(elapsed)}
    </div>
  );
}

/** Model and browser timing, tokens and retries of the task (no content). */
export function TaskMetricsLine({ metrics: m }: { metrics: TaskMetrics }) {
  const parts = [
    m.model.calls ? `model ${m.model.calls} call(s), avg ${secs(m.model.totalMs / m.model.calls)}, max ${secs(m.model.maxMs)}` : '',
    m.model.promptTokens ? `${m.model.promptTokens.toLocaleString('en')} prompt / ${m.model.completionTokens.toLocaleString('en')} completion tokens` : '',
    m.model.retries ? `${m.model.retries} correction(s)` : '',
    m.model.failures ? `${m.model.failures} failed request(s)` : '',
    m.tools.count ? `browser ${m.tools.count} action(s), avg dispatch ${Math.round(m.tools.totalMs / m.tools.count)} ms (includes waits)` : '',
    m.firstActionMs !== undefined ? `first action after ${secs(m.firstActionMs)}` : '',
    m.idleDecisions ? `${m.idleDecisions} decision(s) without an action` : '',
    m.truncatedPrompts ? `${m.truncatedPrompts} prompt(s) filled the model's context` : '',
    m.stages ? `time: planning ${secs(m.stages.planningMs)}, inference ${secs(m.stages.inferenceMs)}, browser ${secs(m.stages.browserMs)}` : '',
  ].filter(Boolean);
  if (!parts.length) return null;
  return (
    <div className="muted small" data-testid="task-metrics">
      {parts.join(' · ')}
    </div>
  );
}

/** The task's cost class and why (#174, PERF-11): names and a fixed sentence, no content. */
export function TaskComplexityLine({ complexity }: { complexity: TaskComplexity }) {
  return (
    <div className="muted small" data-testid="task-complexity" data-complexity={complexity.complexity} data-task-class={complexity.taskClass}>
      Classification: {routingRationaleText(complexity)}
    </div>
  );
}

/**
 * Performance of the task (#174): timing, tokens, cache, compression, routing,
 * timeouts and retries, with a per-call table and a redacted report to copy.
 * Figures the server did not send are labelled "not reported"; character-based
 * token counts are labelled "estimated".
 */
export function TaskPerformance({ task }: { task: TaskRecord }) {
  const [copied, setCopied] = useState<string | null>(null);
  const s = summarizePerformance(task);
  const violations = checkPerfConsistency(s);
  const copy = () => {
    void navigator.clipboard
      .writeText(performanceReport(s, new Date()))
      .then(() => setCopied('Performance report copied.'))
      .catch(() => setCopied('Could not copy to the clipboard.'));
  };
  return (
    <details className="small" data-testid="task-performance">
      <summary>Performance</summary>
      {/* Inline layout: the shared stylesheet is claimed by another open PR (#169). */}
      <dl className="perf-list" data-testid="perf-summary" style={{ margin: '4px 0' }}>
        {performanceLines(s).map(([k, v, id]) => (
          <div key={id} data-testid={`perf-${id}`} style={{ display: 'flex', gap: 8 }}>
            <dt className="muted" style={{ minWidth: '11em' }}>{k}</dt>
            <dd style={{ margin: 0 }}>{v}</dd>
          </div>
        ))}
      </dl>
      {violations.length > 0 && (
        <div className="small" role="status" data-testid="perf-consistency-warning">
          These figures do not add up ({violations.map((x) => x.code).join(', ')}); see the copied report for the numbers.
        </div>
      )}
      {s.calls.length > 0 && (
        <table className="perf-calls" data-testid="perf-calls" style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'right' }}>
          <thead>
            <tr>
              <th>#</th>
              <th>Phase</th>
              <th>Model</th>
              <th>ms</th>
              <th>TTFT</th>
              <th>In</th>
              <th>Out</th>
              <th>tok/s</th>
              <th>Cached</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            {s.calls.map((c, i) => (
              <tr key={i} data-outcome={c.outcome} {...(c.retry && { 'data-retry': c.retry })}>
                <td>{c.call ?? '–'}</td>
                <td>{c.phase ?? '–'}</td>
                <td>{safeModelName(c.model)}</td>
                <td>{Math.round(c.ms)}</td>
                <td>{c.ttftMs !== undefined ? Math.round(c.ttftMs) : '–'}</td>
                <td>{c.tokensIn !== undefined ? `${c.tokensIn}${c.estimated ? '~' : ''}` : '–'}</td>
                <td>{c.tokensOut !== undefined ? `${c.tokensOut}${c.estimated ? '~' : ''}` : '–'}</td>
                <td>{c.tokensPerSecond !== undefined ? c.tokensPerSecond.toFixed(1) : '–'}</td>
                <td>{c.cachedTokens ?? '–'}</td>
                <td>{`${c.outcome.replace('_', ' ')}${c.retry ? ' (retry)' : ''}${c.resends ? ` (+${c.resends} resent)` : ''}`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {s.calls.some((c) => c.estimated) && <div className="muted">~ estimated from characters: the server reported no token counts.</div>}
      <div className="row">
        <Button size="sm" onClick={copy}>
          Copy performance report
        </Button>
        {copied && <span className="muted" data-testid="perf-copied">{copied}</span>}
      </div>
    </details>
  );
}
