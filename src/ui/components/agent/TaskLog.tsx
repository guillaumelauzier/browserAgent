import { useEffect, useRef, useState } from 'react';
import type { AgentLogEntry } from '../../../agent/types';
import type { ShownLook } from '../../../vision/LookStore';
import { request } from '../../api/client';
import { formatTime } from '../format';
import { Badge } from '../primitives';

const KIND_LABEL: Partial<Record<AgentLogEntry['kind'], string>> = { action: 'Action', user: 'You', error: 'Error', plan: 'Plan', summary: 'Summary' };

function outcomeClass(e: AgentLogEntry): string {
  if (!e.outcome) return '';
  if (!e.outcome.success) return 'log-failed';
  return e.outcome.verification === 'verified' ? 'log-verified' : e.outcome.verification === 'not_applicable' ? 'log-done' : 'log-uncertain';
}

/** Transcript of the agent's actions, results, questions and answers. */
export function TaskLog({ entries, taskId }: { entries: AgentLogEntry[]; taskId?: string }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'nearest' });
  }, [entries.length]);
  // Only the last screenshot is kept, so only the last "screenshot sent" entry offers it.
  let lastLook = -1;
  entries.forEach((e, i) => {
    if (e.look) lastLook = i;
  });
  return (
    <div className="task-log" data-testid="task-log">
      {entries.map((e, i) => (
        <div key={i} className={`log-entry log-${e.kind} ${outcomeClass(e)}${e.visual ? ' log-visual' : ''}`}>
          <div className="log-meta">
            <span>{formatTime(e.at)}</span>
            {KIND_LABEL[e.kind] && <span className="log-kind">{KIND_LABEL[e.kind]}</span>}
            {e.visual && (
              <span className="badge badge-warning" data-testid="visual-check" title="The model's reading of a screenshot, not a check of the page">
                Visual check
              </span>
            )}
            {e.stepKey && <span className="log-step">{e.stepKey}</span>}
            {e.outcome && !e.outcome.success && e.outcome.errorCode && (
              <span data-testid="log-error-code">
                <Badge tone={e.outcome.errorCode === 'POLICY_BLOCKED' || e.outcome.errorCode === 'APPROVAL_REJECTED' ? 'warning' : 'danger'}>{e.outcome.errorCode}</Badge>
              </span>
            )}
          </div>
          <div className="log-text">{e.text}</div>
          {taskId && i === lastLook && <LastLook taskId={taskId} />}
        </div>
      ))}
      <div ref={end} />
    </div>
  );
}

/** "What the model saw": the last screenshot sent for the task, fetched from memory on demand. */
function LastLook({ taskId }: { taskId: string }) {
  const [state, setState] = useState<{ look: ShownLook | null } | 'loading' | 'error' | null>(null);
  if (!state || state === 'error') {
    return (
      <div className="log-look">
        <button
          type="button"
          className="link-button"
          data-testid="show-look"
          onClick={() => {
            setState('loading');
            request({ type: 'getLastLook', taskId }).then(
              (look) => setState({ look }),
              () => setState('error'),
            );
          }}
        >
          Show what the model saw
        </button>
        {state === 'error' && <span className="muted"> Could not load it.</span>}
      </div>
    );
  }
  if (state === 'loading') return <div className="log-look muted">Loading…</div>;
  if (!state.look) {
    return (
      <div className="log-look muted" data-testid="look-gone">
        The screenshot is no longer available: it is kept in memory only, for the last few tasks, and is dropped when the extension restarts or screenshot sharing is turned off.
      </div>
    );
  }
  const l = state.look;
  const hidden = [l.maskedFields && `${l.maskedFields} sensitive field(s)`, l.maskedFrames && `${l.maskedFrames} frame(s)`].filter(Boolean).join(', ');
  return (
    <figure className="log-look" data-testid="look-view">
      <img src={l.image} alt={`Screenshot of ${l.url} as sent to the model`} width={l.width} height={l.height} />
      <figcaption className="muted">
        {l.url} at {formatTime(l.at)}: {l.marked} element(s) marked{hidden ? `; blacked out: ${hidden}` : ''}.{' '}
        <button type="button" className="link-button" onClick={() => setState(null)}>
          Hide
        </button>
      </figcaption>
    </figure>
  );
}
