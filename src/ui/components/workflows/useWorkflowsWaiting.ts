import { useEffect, useState } from 'react';
import { request, subscribe } from '../../api/client';

/**
 * Whether any workflow run waits for the person (an uncertain step or a
 * pauseForUser step), kept live from the `workflowRun` event. Used for the
 * Workflows tab's nav-dot (M5).
 */
export function useWorkflowsWaiting(): boolean {
  const [waiting, setWaiting] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const load = () =>
      request({ type: 'wfRuns' })
        .then((runs) => setWaiting(new Set(runs.filter((r) => r.pending).map((r) => r.id))))
        .catch(() => undefined);
    load();
    return subscribe((e) => {
      if (e.type !== 'workflowRun') return;
      setWaiting((cur) => {
        const has = cur.has(e.run.id);
        if (!!e.run.pending === has) return cur;
        const next = new Set(cur);
        if (e.run.pending) next.add(e.run.id);
        else next.delete(e.run.id);
        return next;
      });
    }, load);
  }, []);
  return waiting.size > 0;
}
