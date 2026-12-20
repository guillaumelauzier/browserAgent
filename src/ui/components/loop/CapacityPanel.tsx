/**
 * Capacity (audit items 62, 63, 69): this project's slot ("Queued — waiting
 * for a free project slot"), browser-action permits, a read-only resource
 * sample and the project's wave metrics. Read-only: it refreshes while shown
 * and never changes anything.
 */
import { useEffect, useState } from 'react';
import type { LoopCapacityView, ProjectSlotState } from '../../../research/loop/capacity';
import { WAVE_METRIC_KINDS, WAVE_METRIC_LABEL } from '../../../research/loop/waveMetrics';
import { request } from '../../api/client';
import { Badge, Card, type Tone } from '../primitives';

const SLOT_TONE: Record<ProjectSlotState, Tone> = { active: 'success', queued: 'warning', not_running: 'neutral' };
const SLOT_LABEL: Record<ProjectSlotState, string> = { active: 'Active', queued: 'Queued', not_running: 'Not running' };

const ms = (v: number) => (v < 1_000 ? `${v} ms` : v < 120_000 ? `${(v / 1_000).toFixed(1)} s` : `${(v / 60_000).toFixed(1)} min`);

export function CapacityPanel({ projectId, refreshMs = 5_000 }: { projectId: string; refreshMs?: number }) {
  const [view, setView] = useState<LoopCapacityView | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    const load = () =>
      void request({ type: 'loopCapacity', projectId })
        .then((v) => {
          if (!live) return;
          setView(v);
          setFailed(false);
        })
        .catch(() => live && setFailed(true));
    load();
    const t = setInterval(load, refreshMs);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [projectId, refreshMs]);

  if (failed && !view) return null;
  if (!view) return null;
  const slot = view.project;
  const r = view.resources;
  const b = view.browserActions;
  const metrics = view.metrics ?? {};
  const kinds = WAVE_METRIC_KINDS.filter((k) => metrics[k]);
  return (
    <Card title="Capacity">
      <div className="stack small" data-testid="loop-capacity">
        {slot && (
          <div className="row" data-testid="loop-capacity-slot">
            <Badge tone={SLOT_TONE[slot.state]}>{SLOT_LABEL[slot.state]}</Badge>
            <span>{slot.text}</span>
          </div>
        )}
        <div data-testid="loop-capacity-projects">
          Project slots: {view.admission.active.length} of {view.admission.max} in use{view.admission.queue.length ? ` · ${view.admission.queue.length} queued` : ''}
        </div>
        {b && (
          <div data-testid="loop-capacity-actions">
            Browser actions (typing, Send): {b.actions.active} of {b.actions.limit} running{b.actions.waiting ? `, ${b.actions.waiting} waiting` : ''} · inspections: {b.inspections.active} of {b.inspections.limit}
          </div>
        )}
        {r && (
          <div data-testid="loop-capacity-resources">
            Tabs: {r.tabs.open} open ({r.tabs.loopBound} research{r.tabs.discarded ? `, ${r.tabs.discarded} discarded by Chrome` : ''})
            {r.eventLoopLagMs !== undefined && ` · worker lag ${r.eventLoopLagMs} ms`}
            {r.storage && ` · storage ${r.storage.usageMB} MB (${r.storage.percent}%)`}
            {r.heap && ` · memory ${r.heap.usedMB} of ${r.heap.limitMB} MB`}
            <span className="muted"> · sampled {new Date(r.at).toLocaleTimeString()}</span>
          </div>
        )}
        {r && r.notes.length > 0 && (
          <ul className="warning-text" data-testid="loop-capacity-notes">
            {r.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
        {kinds.length > 0 ? (
          <table className="usage-table" data-testid="loop-capacity-metrics">
            <thead>
              <tr>
                <th>Wave timing</th>
                <th>Samples</th>
                <th>Median</th>
                <th>95th</th>
                <th>Last</th>
              </tr>
            </thead>
            <tbody>
              {kinds.map((k) => (
                <tr key={k}>
                  <td>{WAVE_METRIC_LABEL[k]}</td>
                  <td>{metrics[k]!.n}</td>
                  <td>{ms(metrics[k]!.p50)}</td>
                  <td>{ms(metrics[k]!.p95)}</td>
                  <td>{ms(metrics[k]!.last)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="muted">No wave timings recorded yet.</div>
        )}
        <div className="muted">Read-only. These numbers never raise a provider limit; extra work waits its turn.</div>
      </div>
    </Card>
  );
}
