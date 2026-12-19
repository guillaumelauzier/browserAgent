import { useEffect, useState } from 'react';
import type { TaskMetrics, TaskStage } from '../../../agent/types';
import { routingRationaleText, type TaskComplexity } from '../../../agent/complexity';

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
    m.tools.count ? `browser ${m.tools.count} action(s), avg ${Math.round(m.tools.totalMs / m.tools.count)} ms` : '',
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
      Routing: {routingRationaleText(complexity)}
    </div>
  );
}
