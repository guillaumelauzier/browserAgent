import { useCallback, useEffect, useState } from 'react';
import type { GateOverview, LoopOverview, ProjectOverview, ResearcherOverview, ResearcherStatus } from '../../../research/loop/overview';
import type { LoopCommandAction } from '../../../research/loop/types';
import type { UiRequest } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { useBackground } from '../../hooks/useBackground';
import { Badge, Button, Card, type Tone } from '../primitives';
import { PROJECT_LABEL, PROJECT_TONE, errText } from '../research/labels';

export const RESEARCHER_TONE: Record<ResearcherStatus, Tone> = { idle: 'neutral', assigned: 'accent', writing: 'accent', replied: 'accent', verified: 'success', blocked: 'danger' };
export const RESEARCHER_TEXT: Record<ResearcherStatus, string> = { idle: 'idle', assigned: 'assigned', writing: 'writing', replied: 'replied', verified: 'verified', blocked: 'blocked' };
const GATE_TEXT: Record<GateOverview['state'], string> = { open: 'open', closed: 'closed', not_configured: 'none', not_started: '—' };
const time = (t?: number) => (t ? new Date(t).toLocaleTimeString() : '');

export const EMERGENCY_CONFIRM = 'Emergency stop: stop EVERY research loop now? Nothing more is sent; histories are kept. Stopped loops cannot be resumed.';
export const PAUSE_ALL_CONFIRM = 'Pause every running research loop? Each can be resumed from its row.';

/** One researcher, compactly: label, status, cooldown and lease. Never a conversation link. */
export function ResearcherChip({ r }: { r: ResearcherOverview }) {
  const extra = [r.cooldownUntil && `cooldown until ${time(r.cooldownUntil)}`, r.leaseExpiresAt && `lease until ${time(r.leaseExpiresAt)}`, r.problem].filter(Boolean).join(' · ');
  return (
    <span className="row" data-testid={`researcher-${r.id}`} title={extra || undefined} style={{ gap: 4 }}>
      <span>{r.label}</span>
      <Badge tone={r.cooldownUntil && r.status !== 'blocked' ? 'warning' : RESEARCHER_TONE[r.status]}>{r.cooldownUntil && r.status !== 'blocked' ? 'cooldown' : RESEARCHER_TEXT[r.status]}</Badge>
      {r.quietSince ? <Badge tone="warning">{`no new text since ${time(r.quietSince)}`}</Badge> : null}
      {r.leaseExpiresAt ? <span className="muted small">leased</span> : null}
    </span>
  );
}

const gate = (g: GateOverview) => `${GATE_TEXT[g.state]}${g.problems ? ` (${g.problems} problem${g.problems > 1 ? 's' : ''})` : ''}${g.lastReadAt ? ` · read ${time(g.lastReadAt)}` : ''}`;

export interface ControlCentreViewProps {
  overview: LoopOverview;
  busy: boolean;
  selectedId?: string | null;
  onOpen: (id: string) => void;
  onCommand: (p: ProjectOverview, action: Extract<LoopCommandAction, 'pause' | 'resume'>) => void;
  onPauseAll: () => void;
  onEmergencyStop: () => void;
  onNotifyWithName?: (p: ProjectOverview, on: boolean) => void;
}

/**
 * Pure view of the control centre: one row per project (status, phase, wave,
 * coordinator generation and rollover, researchers, gates, blocker), the
 * approvals and blocked work of every project, and the page-level controls.
 */
export function ControlCentreView({ overview: o, busy, selectedId, onOpen, onCommand, onPauseAll, onEmergencyStop, onNotifyWithName }: ControlCentreViewProps) {
  const running = o.counts.running;
  return (
    <Card
      title={
        <span className="row">
          <span>Control centre</span>
          <Badge tone="neutral">{`${o.counts.total} project${o.counts.total === 1 ? '' : 's'} · ${running} running`}</Badge>
          {o.counts.needsOwner > 0 && <Badge tone="warning">{`${o.counts.needsOwner} need you`}</Badge>}
        </span>
      }
      actions={
        <>
          <Button size="sm" disabled={busy || running === 0} data-testid="control-centre-pause-all" onClick={onPauseAll}>
            Pause all
          </Button>
          <span aria-hidden="true" style={{ display: 'inline-block', width: 16 }} />
          <Button size="sm" variant="danger" disabled={busy} data-testid="control-centre-emergency-stop" onClick={onEmergencyStop}>
            Emergency stop: all loops
          </Button>
        </>
      }
    >
      <div className="stack small" data-testid="control-centre">
        {o.projects.length === 0 ? (
          <div className="muted">No research loops yet.</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="usage-table" data-testid="control-centre-table">
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Status</th>
                  <th>Wave</th>
                  <th>Coordinator</th>
                  <th>Researchers</th>
                  <th>Gates</th>
                  <th>Blocker</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {o.projects.map((p) => (
                  <tr key={p.id} data-testid={`control-centre-row-${p.id}`} className={p.id === selectedId ? 'selected' : ''}>
                    <td>
                      <div className="truncate">{p.name}</div>
                      <div className="muted">{p.linked ? 'researcher pool' : 'two agents'}</div>
                    </td>
                    <td>
                      <Badge tone={PROJECT_TONE[p.status]}>{PROJECT_LABEL[p.status]}</Badge>
                      <div className="muted">{p.phase.replace(/_/g, ' ')}</div>
                    </td>
                    <td>{p.wave ? `${p.wave.label ?? `#${p.wave.seq}`} · ${p.wave.completed}/${p.wave.total} · ${p.wave.state}` : '—'}</td>
                    <td>
                      gen {p.coordinator.generation}
                      {p.coordinator.rollover !== 'none' && (
                        <div>
                          <Badge tone="warning">{p.coordinator.rollover === 'proposed' ? 'rollover proposed' : 'rollover in progress'}</Badge>
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="stack" style={{ gap: 2 }}>
                        {p.researchers.length ? p.researchers.map((r) => <ResearcherChip key={r.id} r={r} />) : <span className="muted">—</span>}
                      </div>
                    </td>
                    <td>
                      <div>delivery: {gate(p.gates.delivery)}</div>
                      <div>register: {gate(p.gates.register)}</div>
                    </td>
                    <td>{p.blockerReason ?? ''}</td>
                    <td>
                      <div className="row wrap" style={{ gap: 4 }}>
                        <Button size="sm" variant="ghost" onClick={() => onOpen(p.id)}>
                          Open
                        </Button>
                        <Button size="sm" variant="ghost" disabled={busy || p.status !== 'running'} onClick={() => onCommand(p, 'pause')}>
                          Pause
                        </Button>
                        <Button size="sm" variant="ghost" disabled={busy || (p.status !== 'paused' && p.status !== 'awaiting_user' && !p.approvals.some((a) => a.kind === 'session_attention'))} onClick={() => onCommand(p, 'resume')}>
                          Resume
                        </Button>
                        {onNotifyWithName && (
                          <label className="muted" title="Include this project's local name in desktop alerts (off by default).">
                            <input type="checkbox" checked={p.notifyWithName} disabled={busy} onChange={(e) => onNotifyWithName(p, e.target.checked)} /> name in alerts
                          </label>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div data-testid="control-centre-approvals">
          <strong>Pending approvals</strong>
          {o.approvals.length === 0 ? (
            <div className="muted">Nothing waits for you.</div>
          ) : (
            <ul>
              {o.approvals.map((a, i) => (
                <li key={`${a.projectId}-${a.kind}-${i}`}>
                  <button type="button" className="link-btn" onClick={() => onOpen(a.projectId)}>
                    {a.projectName}
                  </button>
                  : {a.label}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div data-testid="control-centre-blocked">
          <strong>Blocked or failed</strong>
          {o.blocked.length === 0 ? (
            <div className="muted">Nothing is blocked.</div>
          ) : (
            <ul>
              {o.blocked.map((b, i) => (
                <li key={`${b.projectId}-${b.label}-${i}`}>
                  <button type="button" className="link-btn" onClick={() => onOpen(b.projectId)}>
                    {b.projectName}
                  </button>
                  : {b.label} ({b.state.replace(/_/g, ' ')}){b.problem ? ` — ${b.problem}` : ''}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Card>
  );
}

/** Loads the overview (refreshed on every loop update) and wires the view to the background. */
export function ControlCentre({ selectedId, onOpen }: { selectedId?: string | null; onOpen: (id: string) => void }) {
  const { loopRev, refreshLoops } = useBackground();
  const [overview, setOverview] = useState<LoopOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    request({ type: 'loopOverview' })
      .then(setOverview)
      .catch((e: unknown) => setError(errText(e)));
  }, []);
  useEffect(load, [load, loopRev]);

  const act = async (req: UiRequest, confirmText?: string, done?: (r: unknown) => string | undefined) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await request(req);
      setNotice(done?.(r) ?? null);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      load();
      refreshLoops();
    }
  };

  if (!overview) return <Card title="Control centre">{error ?? 'Loading…'}</Card>;
  return (
    <div className="stack">
      {error && <p className="error-text">{error}</p>}
      {notice && (
        <p className="small" role="status" data-testid="control-centre-notice">
          {notice}
        </p>
      )}
      <ControlCentreView
        overview={overview}
        busy={busy}
        {...(selectedId !== undefined && { selectedId })}
        onOpen={onOpen}
        onCommand={(p, action) => void act({ type: 'loopCommand', command: { projectId: p.id, action, expectedStatus: p.status } })}
        onPauseAll={() =>
          void act({ type: 'loopPauseAll' }, PAUSE_ALL_CONFIRM, (r) => {
            const x = r as { paused: string[]; failed: unknown[] };
            return `Paused ${x.paused.length} loop(s)${x.failed.length ? `; ${x.failed.length} could not be paused` : ''}.`;
          })
        }
        onEmergencyStop={() =>
          void act({ type: 'loopEmergencyStop' }, EMERGENCY_CONFIRM, (r) => {
            const x = r as { stopped: string[]; stopping?: string[]; failed: unknown[] };
            const finishing = x.stopping?.length ?? 0;
            return `Emergency stop: ${x.stopped.length} loop(s) stopped${finishing ? `; ${finishing} still finishing a page action (nothing more is sent)` : ''}${x.failed.length ? `; ${x.failed.length} could not be stopped` : ''}.`;
          })
        }
        onNotifyWithName={(p, on) => void act({ type: 'loopSetAlertPrefs', projectId: p.id, notifyWithName: on })}
      />
    </div>
  );
}
