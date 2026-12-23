import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { LoopRolloverView } from '../../../research/loop/coordinatorRollover';
import type { UiRequest, UiResponseMap } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { Badge, Button, Card, Input, TextArea } from '../primitives';
import { errText } from '../research/labels';

const STATE_LABEL: Record<NonNullable<LoopRolloverView['current']>['state'], string> = {
  requested: 'waiting for the new conversation link',
  conversation_captured: 'conversation captured',
  handoff_prepared: 'waiting for you to send the handoff',
  handoff_submitted: 'waiting for the confirmation',
  submit_uncertain: 'handoff send unclear',
  verified: 'verified',
  activated: 'activated',
  rolled_back: 'rolled back',
};

export interface RolloverViewProps {
  view: LoopRolloverView;
  busy: boolean;
  url: string;
  reply: string;
  onUrl: (v: string) => void;
  onReply: (v: string) => void;
  onStart: () => void;
  onCapture: () => void;
  onConfirm: () => void;
  onCancel: () => void;
  /** Approve the automatic replacement (one approval, bound to this rollover). Absent: the button is not offered. */
  onAuto?: () => void;
}

/** Automatic steps during which the manual inputs are hidden: the extension is acting on the page. */
const AUTO_RUNNING = new Set(['approved', 'opening', 'opened', 'checked', 'sending', 'sent', 'captured']);

/**
 * Pure view of a loop's coordinator rollover (#31), with or without a
 * researcher pool. By hand, the owner creates the new ChatGPT conversation,
 * pastes its link, sends the handoff and pastes the reply. With "Replace
 * automatically" (one approval for this rollover), the extension does those
 * steps itself and the view shows its progress. Never shows a URL.
 */
export function RolloverView({ view: v, busy, url, reply, onUrl, onReply, onStart, onCapture, onConfirm, onCancel, onAuto }: RolloverViewProps) {
  const c = v.current;
  const autoRunning = !!c?.auto && AUTO_RUNNING.has(c.auto.step);
  const offerAuto = !!onAuto && !!v.autoAvailable && (!c || (c.state === 'requested' && !c.auto));
  return (
    <div data-testid="loop-rollover">
      <dl className="facts">
        <dt>Coordinator</dt>
        <dd data-testid="loop-rollover-generation">{v.generation ? `generation ${v.generation}` : '—'}</dd>
        {c && (
          <>
            <dt>Rollover</dt>
            <dd data-testid="loop-rollover-state">
              <Badge tone="warning">{STATE_LABEL[c.state]}</Badge> · {c.pending} open assignment(s) kept{c.lastWaveId ? ` · last ${v.unlinked ? 'research' : 'wave'} ${c.lastWaveId}` : ''}
            </dd>
            {c.auto && (
              <>
                <dt>Automatic</dt>
                <dd data-testid="loop-rollover-auto">
                  <Badge tone={autoRunning ? 'neutral' : 'warning'}>{c.auto.label}</Badge>
                  {c.auto.stopped ? ` · ${c.auto.stopped}` : ''}
                </dd>
              </>
            )}
          </>
        )}
        {!c && v.last && (
          <>
            <dt>Last rollover</dt>
            <dd data-testid="loop-rollover-last">
              <Badge tone={v.last.state === 'activated' ? 'success' : 'danger'}>{STATE_LABEL[v.last.state]}</Badge>
              {v.last.error ? ` · ${v.last.error}` : ''}
            </dd>
          </>
        )}
      </dl>
      {v.proposal && !c && (
        <p className="small" data-testid="loop-rollover-proposal">
          <Badge tone="warning">proposed</Badge> {v.proposal.evidence}. Starting a rollover is your decision{offerAuto ? ': replace it automatically (one approval), or by hand' : ''}.
        </p>
      )}
      {c?.error && (
        <p className="error-text small" data-testid="loop-rollover-error">
          {c.error}
        </p>
      )}
      {!c && (
        <>
          <p className="muted small">Replace the coordinator conversation when it is full or you want a fresh one. Dispatch freezes until the new coordinator confirms; wave IDs, open assignments and researchers are kept.</p>
          <div className="row wrap">
            {offerAuto && (
              <Button size="sm" variant="primary" disabled={busy || !!v.startProblem} title={v.startProblem} onClick={onAuto}>
                Replace automatically
              </Button>
            )}
            <Button size="sm" disabled={busy || !!v.startProblem} title={v.startProblem} onClick={onStart}>
              Start coordinator rollover
            </Button>
            {v.startProblem && <span className="muted small">{v.startProblem}</span>}
          </div>
        </>
      )}
      {offerAuto && c && (
        <div className="row wrap" style={{ marginTop: 8 }}>
          <Button size="sm" variant="primary" disabled={busy} onClick={onAuto}>
            Replace automatically
          </Button>
          <span className="muted small">or continue by hand below.</span>
        </div>
      )}
      {autoRunning && (
        <p className="small" data-testid="loop-rollover-auto-note">
          The extension is replacing the coordinator in a background ChatGPT tab. Nothing else is typed until it finishes; any problem rolls back or holds for you.
        </p>
      )}
      {c?.state === 'requested' && !autoRunning && (
        <div className="stack" style={{ marginTop: 8 }}>
          <p className="small">Create a new private ChatGPT conversation yourself (send it any first message so it gets a /c/ link), then paste its link.</p>
          <div className="row wrap">
            <Input aria-label="New coordinator conversation link" placeholder="https://chatgpt.com/c/…" value={url} onChange={(e) => onUrl(e.target.value)} disabled={busy} />
            <Button size="sm" variant="primary" disabled={busy || !url.trim()} onClick={onCapture}>
              Use this conversation
            </Button>
          </div>
        </div>
      )}
      {c?.handoffText && !autoRunning && (
        <div className="stack" style={{ marginTop: 8 }}>
          <p className="small">Paste this handoff into the new conversation and send it, then paste the coordinator's whole reply below.</p>
          <TextArea aria-label="Coordinator handoff" readOnly rows={6} value={c.handoffText} data-testid="loop-rollover-handoff" />
          <TextArea aria-label="New coordinator reply" rows={4} placeholder="The reply with the coordinator_ready JSON block" value={reply} onChange={(e) => onReply(e.target.value)} disabled={busy} />
          <div className="row wrap">
            <Button size="sm" variant="primary" disabled={busy || !reply.trim()} onClick={onConfirm}>
              Confirm new coordinator
            </Button>
            {c.verifyAttempts > 0 && <span className="muted small">{c.verifyAttempts} confirmation(s) not accepted</span>}
          </div>
        </div>
      )}
      {c && (
        <div className="row wrap" style={{ marginTop: 8 }}>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel rollover
          </Button>
        </div>
      )}
    </div>
  );
}

/** An unmatched generic handoff from an older build can only be cancelled in Exact mode. */
export function hasLegacyExactRollover(view: LoopRolloverView, exactIntentId?: string): boolean {
  return !!view.current && view.current.id !== exactIntentId;
}

/** Loads the rollover state of a loop and wires the view to the `orchRollover*` routes. */
export function CoordinatorRolloverCard({ loopId, refreshKey, onChanged, exactPanel, exactIntentId }: { loopId: string; refreshKey?: unknown; onChanged?: () => void; exactPanel?: ReactNode; exactIntentId?: string }) {
  const [view, setView] = useState<LoopRolloverView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState('');
  const [reply, setReply] = useState('');
  const load = useCallback(() => {
    request({ type: 'orchRolloverStatus', loopId })
      .then(setView)
      .catch((e: unknown) => setError(errText(e)));
  }, [loopId]);
  useEffect(load, [load, refreshKey]);
  // While the extension replaces the coordinator by itself, its progress is read again every few seconds.
  const autoStep = view?.current?.auto?.step;
  useEffect(() => {
    if (!autoStep || !AUTO_RUNNING.has(autoStep)) return undefined;
    const t = setInterval(load, 2_000);
    return () => clearInterval(t);
  }, [autoStep, load]);
  const run = async (req: Extract<UiRequest, { type: `orchRollover${string}` }>, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setError(null);
    try {
      const v = (await request(req)) as UiResponseMap['orchRolloverStatus'];
      setView(v);
      if (req.type === 'orchRolloverCapture') setUrl('');
      if (req.type === 'orchRolloverConfirm' && !v.current) setReply('');
      onChanged?.();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Coordinator rollover">
      {error && <p className="error-text">{error}</p>}
      {view && exactPanel ? (
        hasLegacyExactRollover(view, exactIntentId) ? (
          <>
            <p className="small">An earlier rollover is still in progress. Cancel it to keep the current coordinator and unlock the Exact rollover controls. Nothing new will be sent.</p>
            <Button size="sm" disabled={busy} onClick={() => void run({ type: 'orchRolloverCancel', loopId }, 'Cancel the earlier rollover? The current coordinator stays active.')}>Cancel rollover</Button>
          </>
        ) : exactPanel
      ) : view ? (
        <RolloverView
          view={view}
          busy={busy}
          url={url}
          reply={reply}
          onUrl={setUrl}
          onReply={setReply}
          onStart={() => void run({ type: 'orchRolloverStart', loopId }, 'Start a coordinator rollover? Nothing new is sent to the coordinator or the researchers until it is confirmed or cancelled.')}
          onCapture={() => void run({ type: 'orchRolloverCapture', loopId, url })}
          onConfirm={() => void run({ type: 'orchRolloverConfirm', loopId, reply })}
          onCancel={() => void run({ type: 'orchRolloverCancel', loopId }, 'Cancel the rollover? The current coordinator stays active.')}
          onAuto={() =>
            void run(
              { type: 'orchRolloverAuto', loopId, ...(view.current && { rolloverId: view.current.id }) },
              'Replace the coordinator automatically? This approval is for this rollover only. The extension opens a new ChatGPT chat in a background tab of this browser, sends it the master prompt and the handoff, keeps the new conversation\'s address locally and activates it once the coordinator confirms this project. Nothing else is sent meanwhile; any problem rolls back or holds for you.',
            )
          }
        />
      ) : (
        !error && <p className="muted small">Loading…</p>
      )}
    </Card>
  );
}
