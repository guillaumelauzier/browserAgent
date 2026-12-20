import { useState } from 'react';
import type { OpsView, SessionOpsState } from '../../../research/loop/opsView';
import type { LoopCommandAction, LoopStatus } from '../../../research/loop/types';
import type { UiRequest } from '../../../shared/types/messages';
import { Badge, Button, Card, Input, type Tone } from '../primitives';
import { ResearcherChip } from './ControlCentre';

const SESSION_TONE: Record<SessionOpsState, Tone> = {
  disabled: 'neutral',
  idle: 'neutral',
  sending: 'accent',
  waiting_reply: 'accent',
  needs_user: 'warning',
  blocked: 'danger',
  cooldown: 'warning',
};
const SESSION_TEXT: Record<SessionOpsState, string> = {
  disabled: 'Disabled',
  idle: 'Idle',
  sending: 'Sending',
  waiting_reply: 'Waiting for reply',
  needs_user: 'Needs you',
  blocked: 'Blocked',
  cooldown: 'Usage-limit cooldown',
};
const time = (t?: number) => (t ? new Date(t).toLocaleTimeString() : '—');

/**
 * Operations panel (#40): what every conversation is doing, wave progress,
 * Drive verification and current problems, with typed commands. Each command
 * carries the status shown here, so it is refused if the loop changed meanwhile.
 */
export function OpsPanel({ id, ops, status, busy, act }: { id: string; ops: OpsView; status: LoopStatus; busy: boolean; act: (req: UiRequest, confirmText?: string) => Promise<void> }) {
  const [limit, setLimit] = useState(String(ops.mode.limit ?? 10));
  const cmd = (action: LoopCommandAction, extra: { limit?: number } = {}, confirmText?: string) => act({ type: 'loopCommand', command: { projectId: id, action, expectedStatus: status, ...extra } }, confirmText);
  const w = ops.wave;
  return (
    <Card
      title="Operations"
      actions={
        <Button size="sm" variant="danger" disabled={busy} data-testid="loop-emergency-stop" onClick={() => void act({ type: 'loopEmergencyStop' }, 'Emergency stop: stop EVERY research loop now? Nothing more is sent; histories are kept.')}>
          Emergency stop (all loops)
        </Button>
      }
    >
      <div className="stack small" data-testid="loop-ops">
        <div className="row">
          <span>Coordinator generation {ops.coordinatorGeneration}</span>
          <Badge tone={ops.stale ? 'warning' : 'neutral'} title={`Last activity ${time(ops.lastActivityAt)}`}>
            {ops.stale ? 'No activity recently' : `Last activity ${time(ops.lastActivityAt)}`}
          </Badge>
        </div>
        <div className="row" data-testid="loop-ops-mode">
          <span>Mode: {ops.mode.kind === 'one_wave' ? 'one wave at a time' : `continuous${ops.mode.limit ? ` (${ops.mode.started}/${ops.mode.limit} automatic rounds)` : ' (no limit)'}`}</span>
          <Button size="sm" variant="ghost" disabled={busy || ops.mode.kind === 'one_wave'} onClick={() => void cmd('one_wave')}>
            One wave
          </Button>
          <Input aria-label="Automatic round limit" type="number" min={1} max={100} value={limit} onChange={(e) => setLimit(e.target.value)} style={{ width: '5em' }} />
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void cmd('continuous', { limit: Number(limit) })}>
            Continuous
          </Button>
        </div>
        <table className="usage-table">
          <thead>
            <tr>
              <th>Conversation</th>
              <th>State</th>
              <th>Capabilities</th>
              <th>Problem</th>
            </tr>
          </thead>
          <tbody>
            {ops.sessions.map((s) => (
              <tr key={s.session} data-testid={`loop-ops-session-${s.session}`}>
                <td>{s.label}</td>
                <td>
                  <Badge tone={SESSION_TONE[s.state]}>{SESSION_TEXT[s.state]}</Badge>
                  {s.cooldownUntil && <span className="muted"> until {time(s.cooldownUntil)}</span>}
                </td>
                <td className="small">
                  {Object.entries(s.capabilities)
                    .map(([k, v]) => `${k.replace('_', ' ')}: ${v}`)
                    .join(' · ') || '—'}
                </td>
                <td className="small">{s.problem ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {ops.researchers.length > 0 && (
          <div className="row wrap" data-testid="loop-ops-researchers">
            <span>Researchers:</span>
            {ops.researchers.map((r) => (
              <ResearcherChip key={r.id} r={r} />
            ))}
          </div>
        )}
        {w && (
          <div data-testid="loop-ops-wave">
            Wave {w.seq}
            {w.researchId ? ` (${w.researchId}${w.round !== undefined ? `, round ${w.round}` : ''})` : ''}: {w.completed}/{w.total} complete · Drive: {ops.verification.apiVerified} verified by API
            {ops.verification.contentChecked ? ` (${ops.verification.contentChecked} with text)` : ''}
            {ops.verification.userAttested ? `, ${ops.verification.userAttested} confirmed by you` : ''}
            {ops.verification.missing.length ? ` · missing: ${ops.verification.missing.join(', ')}` : ''}
          </div>
        )}
        {ops.recentProblems.length > 0 && (
          <ul className="small" data-testid="loop-ops-problems">
            {ops.recentProblems.map((e) => (
              <li key={`${e.at}-${e.message}`}>
                <Badge tone={e.level === 'error' ? 'danger' : 'warning'}>{time(e.at)}</Badge> {e.message}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
