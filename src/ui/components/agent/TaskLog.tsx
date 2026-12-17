import { useEffect, useRef } from 'react';
import type { AgentLogEntry } from '../../../agent/types';
import { formatTime } from '../format';

const KIND_LABEL: Partial<Record<AgentLogEntry['kind'], string>> = { action: 'Action', user: 'You', error: 'Error', plan: 'Plan', summary: 'Summary' };

function outcomeClass(e: AgentLogEntry): string {
  if (!e.outcome) return '';
  if (!e.outcome.success) return 'log-failed';
  return e.outcome.verification === 'verified' ? 'log-verified' : e.outcome.verification === 'not_applicable' ? 'log-done' : 'log-uncertain';
}

/** Transcript of the agent's actions, results, questions and answers. */
export function TaskLog({ entries }: { entries: AgentLogEntry[] }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'nearest' });
  }, [entries.length]);
  return (
    <div className="task-log" data-testid="task-log">
      {entries.map((e, i) => (
        <div key={i} className={`log-entry log-${e.kind} ${outcomeClass(e)}`}>
          <div className="log-meta">
            <span>{formatTime(e.at)}</span>
            {KIND_LABEL[e.kind] && <span className="log-kind">{KIND_LABEL[e.kind]}</span>}
            {e.stepKey && <span className="log-step">{e.stepKey}</span>}
          </div>
          <div className="log-text">{e.text}</div>
        </div>
      ))}
      <div ref={end} />
    </div>
  );
}
