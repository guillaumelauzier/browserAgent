import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { awaitingImportedDispatch } from '../../../research/loop/replyImport';
import { PLATFORM_ORIGINS } from '../../../research/loop/identity';
import { ASSIGNMENT_STATUS_LABEL, LOOP_AGENTS, SESSION_LABEL, type AssignmentStatus, type ChatTurn, type LoopAgent, type LoopAssignment, type LoopProjectView, type LoopSessionKey } from '../../../research/loop/types';
import { requestGooglePermissions } from '../../api/googlePermissions';
import type { LoopDriveStatus, UiRequest } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { useBackground } from '../../hooks/useBackground';
import { Badge, Button, Card, Input, type Tone } from '../primitives';
import { PROJECT_LABEL, PROJECT_TONE, errText } from '../research/labels';
import { OpsPanel } from './OpsPanel';
import { CapacityPanel } from './CapacityPanel';
import { ProviderConfirmationCard } from './ProviderConfirmationCard';
import { CoordinatorRolloverCard } from './CoordinatorRolloverCard';
import { RolloverPanel } from './RolloverPanel';
import { DeliveryHoldNotice } from './DeliveryHoldNotice';
import { PoolLinkCard } from './PoolLinkCard';
import { SessionTabsPanel } from './SessionTabsPanel';
import { classifyWizardError } from '../google/wizardModel';
import { ReplyImportCard } from './ReplyImportCard';
import { ExactWaveCard } from './ExactWaveCard';
import { WaveReviewCard } from './WaveReviewCard';

const E2E = import.meta.env.MODE === 'e2e';

const STATUS_TONE: Record<AssignmentStatus, Tone> = {
  pending: 'neutral',
  prompt_prepared: 'neutral',
  prompt_submitted: 'accent',
  research_in_progress: 'accent',
  waiting_for_publication: 'accent',
  publication_reported: 'accent',
  publication_verified: 'success',
  completed: 'success',
  failed: 'danger',
  timed_out: 'warning',
  auth_required: 'warning',
  manual_intervention: 'warning',
};

const time = (t?: number) => (t ? new Date(t).toLocaleTimeString() : '—');
const pad = (n?: number) => (n === undefined ? '—' : String(n).padStart(2, '0'));

/** Only Google Docs/Drive links become clickable; anything else a model wrote stays text. */
function DriveLink({ url, children }: { url?: string; children?: ReactNode }) {
  let ok = false;
  try {
    const u = new URL(url ?? '');
    ok = u.protocol === 'https:' && (u.hostname === 'docs.google.com' || u.hostname === 'drive.google.com');
  } catch {
    ok = false;
  }
  if (!ok) return <span className="mono small">{url}</span>;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer">
      {children ?? url}
    </a>
  );
}

const AI_SITE_ORIGINS = [...PLATFORM_ORIGINS.chatgpt, ...PLATFORM_ORIGINS.perplexity, ...PLATFORM_ORIGINS.gemini];

/** AI site access is separate from Google sign-in. Must run inside the click. */
function requestSiteAccess(): Promise<boolean> {
  if (E2E) return Promise.resolve(true);
  return chrome.permissions.request({ origins: AI_SITE_ORIGINS });
}

async function hasSiteAccess(): Promise<boolean> {
  if (E2E) return Promise.resolve(true);
  return chrome.permissions.contains({ origins: AI_SITE_ORIGINS });
}

/** The Research Loop dashboard (Milestone 7): status, controls, agents, Drive and the timeline. */
export function LoopDashboard({ id, onEdit, onDeleted }: { id: string; onEdit: () => void; onDeleted: () => void }) {
  const { loopRev, setPage } = useBackground();
  const [view, setView] = useState<LoopProjectView | null>(null);
  const [driveRecovery, setDriveRecovery] = useState<{ id: string; at: number; state: 'connecting' | 'checking' | 'verified' | 'failed'; text: string }>();
  const [drive, setDrive] = useState<LoopDriveStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [siteAccess, setSiteAccess] = useState<'checking' | 'granted' | 'missing' | 'unknown'>('checking');
  const [siteBusy, setSiteBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [importFeedback, setImportFeedback] = useState<{ id: string; text: string; error: boolean }>();

  const load = useCallback(async () => {
    try {
      setView(await request({ type: 'loopGet', id }));
    } catch (e) {
      setError(errText(e));
    }
  }, [id]);
  useEffect(() => { void load(); }, [load, loopRev]);
  useEffect(() => {
    let active = true;
    hasSiteAccess().then((ok) => {
      if (active) setSiteAccess(ok ? 'granted' : 'missing');
    }).catch(() => {
      if (active) setSiteAccess('unknown');
    });
    return () => { active = false; };
  }, [loopRev]);
  useEffect(() => {
    request({ type: 'loopDriveStatus' }).then(setDrive).catch(() => undefined);
  }, [loopRev]);

  const act = async (req: UiRequest, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await request(req);
      await load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const approveImport = async (req: UiRequest) => {
    if (req.type !== 'loopImportReply') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setImportFeedback(undefined);
    try {
      const accepted = await request(req);
      setImportFeedback({ id: req.id, error: false, text: accepted.status === 'running'
        ? 'Import approved. Checking the saved sessions and Drive before dispatch. No coordinator message sent.'
        : `Import returned ${PROJECT_LABEL[accepted.status]}. Check the current hold and timeline.` });
      await load();
    } catch (e) {
      setImportFeedback({ id: req.id, error: true, text: `Import not approved: ${errText(e)}. Review the current loop before retrying.` });
      await load();
    } finally {
      setBusy(false);
    }
  };

  if (!view) return <Card>{error ?? 'Loading…'}</Card>;
  const { project: p, rounds, assignments, turns, events } = view;
  const round = rounds.find((r) => r.id === p.currentRoundId);
  const preWave = !p.currentRoundId && !rounds.length;
  const pendingReply = awaitingImportedDispatch(p, round);
  const checkingDestination = preWave || pendingReply || !!(round?.state === 'requesting' && round.exact && round.exact.recordedAt === undefined);
  const driveHold = pendingReply && !!p.blockedReason?.includes('Google Drive:') && ['awaiting_user', 'paused'].includes(p.status);
  const recovery = driveRecovery?.id === p.id && driveRecovery.at === p.updatedAt ? driveRecovery : undefined;
  const requiresDriveContent = !!p.orchestration || p.config.protocol === 'exact' || p.config.verification.mode === 'content';
  const current = assignments.filter((a) => a.roundId === p.currentRoundId);
  const coordTurns = turns.filter((t) => t.session === 'coordinator' &&
    // A detached legacy setup remains in the timeline, not in Exact mode's retry controls.
    !(p.config.protocol === 'exact' && !t.roundId && (t.kind === 'init' || t.kind === 'correction')));
  const coordTurn = coordTurns.at(-1);
  const live = p.status === 'running' || p.status === 'awaiting_user' || p.status === 'paused';
  const finished = p.status === 'completed' || p.status === 'stopped';

  const allowSites = async () => {
    setSiteBusy(true);
    setError(null);
    setNotice(null);
    try {
      // Call request synchronously in the user click, not after an async contains check.
      if (!await requestSiteAccess()) {
        setSiteAccess('missing');
        setNotice('AI site access was not granted. Nothing was sent; you can try again.');
        return;
      }
      const ok = await hasSiteAccess();
      setSiteAccess(ok ? 'granted' : 'missing');
      setNotice(ok
        ? 'Chrome confirms AI site permissions. This does not start or resume research.'
        : 'Chrome still reports missing AI site access. Check the extension’s site access settings.');
    } catch (e) {
      setSiteAccess('unknown');
      setError(`Could not check or request AI site access: ${errText(e)}`);
    } finally {
      setSiteBusy(false);
    }
  };

  const resumeLoop = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const resumed = await request({ type: 'loopResume', id });
      await load();
      setNotice(resumed.status === 'running'
        ? 'Resume accepted. The research loop is running.'
        : `Resume returned ${PROJECT_LABEL[resumed.status]}.${resumed.blockedReason ? ` ${resumed.blockedReason}` : ''}`);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  // This shortcut is only for a pre-wave legacy setup. Engine validation
  // remains authoritative; it does not start the loop or type anything.
  const canSwitchToExact = p.config.protocol !== 'exact' && !finished && p.status !== 'running' &&
    (p.phase === 'initializing' || p.phase === 'confirming_config') && !p.currentRoundId && !rounds.length;
  const switchToExact = () => act({
    type: 'loopUpdate', id,
    input: { projectName: p.config.projectName, coordinatorUrl: p.config.coordinatorUrl, protocol: 'exact' },
  });

  const connectDrive = async (freshConsent = false) => {
    const report = (state: 'connecting' | 'checking' | 'verified' | 'failed', text: string) =>
      setDriveRecovery({ id, at: p.updatedAt, state, text });
    report('connecting', 'Connecting to Google. Complete sign-in in the Google window if prompted.');
    let verifyingAfterConnect = false;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const ok = await requestGooglePermissions();
      if (!ok) {
        report('failed', 'Chrome permission was declined. Allow Google access to continue.');
        return;
      }
      const connected = await request({ type: 'loopDriveConnect', content: requiresDriveContent, ...(freshConsent && { freshConsent: true }) });
      setDrive(connected);
      if (!connected.metadata || (requiresDriveContent && !connected.content)) {
        report('failed', 'Google did not grant the required Drive read permissions. Nothing was sent.');
      } else if (checkingDestination) {
        verifyingAfterConnect = true;
        report('checking', 'Checking access to the saved Drive destination.');
        await request({ type: 'loopVerifyDrive', id });
        report('verified', 'Google authorization and destination access verified. Resume when ready. Nothing was sent.');
        setNotice('Google authorization and destination access verified. Resume when ready. Nothing was sent.');
      } else {
        setDriveRecovery(undefined);
        setNotice('Google authorization is connected. Verify Drive to check delivery access; reconnecting does not send prompts.');
      }
    } catch (e) {
      if (verifyingAfterConnect) report('failed', errText(e));
      else {
        const problem = classifyWizardError(e, 'connect');
        report('failed', problem.kind === 'scope_insufficient' ? 'Allow the requested Drive read permissions to verify deliveries.' : problem.title + '. ' + problem.fix);
      }
    } finally {
      setBusy(false);
    }
  };

  const verifyDrive = async () => {
    setDriveRecovery(undefined);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const checked = await request({ type: 'loopVerifyDrive', id });
      await load();
      if (checkingDestination) {
        setDriveRecovery({ id, at: checked.updatedAt, state: 'verified', text: 'Drive destination verified. Resume when ready.' });
        setNotice('Destination is readable with the required Drive authorization. Resume to rerun preflight. This check did not send prompts.');
      } else {
        const resume = ['awaiting_user', 'paused'].includes(checked.status) ? ' Select Resume when you are ready to continue.' : '';
        setNotice('Drive recheck complete. Review the delivery status.' + resume);
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const recoveryPanel = (
    <div className="stack small" data-testid="loop-drive-recovery">
      {recovery && <div role={recovery.state === 'failed' ? 'alert' : 'status'}>{recovery.text}</div>}
      {recovery?.state === 'failed' && <>
        {drive?.method === 'webAuthFlow' && drive.redirectUrl && <div>Web client redirect URI <code className="redirect">{drive.redirectUrl}</code></div>}
        {drive?.method === 'chrome' && <div>Chrome client extension ID <code>{chrome.runtime.id}</code></div>}
        <Button size="sm" disabled={busy} onClick={() => setPage('googleSetup')}>Review Google setup</Button>
        {drive?.method === 'webAuthFlow' && <Button size="sm" disabled={busy} onClick={() => void connectDrive(true)}>Choose account and review Drive consent</Button>}
      </>}
    </div>
  );

  return (
    <div className="stack" data-testid="loop-dashboard">
      <Card
        title={
          <span className="row">
            <span>{p.config.projectName}</span>
            <Badge tone={PROJECT_TONE[p.status]}>{PROJECT_LABEL[p.status]}</Badge>
          </span>
        }
      >
        <dl className="facts">
          <dt>Project</dt>
          <dd data-testid="loop-project">{p.config.projectName}</dd>
          <dt>Protocol</dt>
          <dd data-testid="loop-protocol">{p.config.protocol === 'exact' ? `Exact (coordinator prompts verbatim, ${p.config.dispatchMode ?? 'sequential'})` : 'Structured (extension protocol)'}</dd>
          <dt>AI site access</dt>
          <dd data-testid="loop-site-access" role="status">
            {siteAccess === 'granted' ? 'Granted by Chrome' : siteAccess === 'missing' ? 'Not granted for all AI sites' : siteAccess === 'checking' ? 'Checking…' : 'Could not check'}
          </dd>
          <dt>Coordinator</dt>
          <dd data-testid="loop-coordinator">
            ChatGPT — {p.sessionChecks.coordinator?.ok ? 'Connected' : p.sessionChecks.coordinator ? 'Not reachable' : 'Not checked'}
            {p.initializedAt ? ' · initialised' : ' · not initialised'}
          </dd>
          <dt>Research round</dt>
          <dd data-testid="loop-round">
            Round {pad(round?.round)}
            {round?.researchId && ` · ${round.researchId}`}
            {rounds.length > 0 && <span className="muted"> · request {rounds.length}</span>}
          </dd>
          <dt>Next action</dt>
          <dd data-testid="loop-next-action">{driveHold ? (recovery?.state === 'verified' ? 'Resume the approved wave.' : 'Reconnect the authorized Google account to continue the saved wave.') : view.importPoolRevision !== undefined ? 'Preview and approve the finished coordinator reply below, or use Resume to retry detection.' : view.nextAction}</dd>
        </dl>
        {importFeedback?.id === p.id && (
          <div className={importFeedback.error ? 'pending' : 'confirm-box'} role={importFeedback.error ? 'alert' : 'status'} data-testid="loop-import-feedback">
            {importFeedback.text}
          </div>
        )}
        {p.id === id && view.importPoolRevision !== undefined && (
          <ReplyImportCard key={`${p.id}:${view.importPoolRevision}`} view={view} busy={busy} act={approveImport} />
        )}
        {driveHold && <div className="confirm-box" data-testid="loop-pending-drive">
          <p>Eight approved prompts are saved. Reconnecting checks access only. Resume starts the saved wave after all checks pass.</p>
          {recovery?.state !== 'verified' && <Button size="sm" disabled={busy} onClick={() => void connectDrive()}>Reconnect Google Drive</Button>}
          {recoveryPanel}
        </div>}
        {!driveHold && view.importReplyProblem && <p className="small" data-testid="loop-import-unavailable">Import unavailable: {view.importReplyProblem}</p>}
        {p.blockedReason && p.status !== 'completed' && !(driveHold && recovery?.state === 'verified' && p.blockedReason.startsWith('Google Drive:')) && (
          <div className="pending" role="alert" data-testid="loop-blocked">
            {p.blockedReason}
          </div>
        )}
        {canSwitchToExact && (
          <div className="confirm-box" data-testid="loop-exact-switch">
            <div className="strong">Copy the coordinator’s prompts instead?</div>
            <p className="small">This project is still using the Structured setup protocol. Exact mode reads the latest finished coordinator reply and copies labelled researcher prompts verbatim. Switching keeps your configuration, linked pool and history; it sends nothing.</p>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void switchToExact()}>Switch to Exact mode</Button>
          </div>
        )}
        {p.config.protocol === 'exact' && p.phase === 'configured' && (
          <p className="small muted">Ask the coordinator for the labelled researcher prompts first. Initialize project reads its latest reply; it does not send a setup message.</p>
        )}
        <div className="row wrap" style={{ marginTop: 8 }}>
          <Button size="sm" variant="secondary" disabled={siteBusy} onClick={() => void allowSites()}>
            {siteBusy ? 'Requesting access…' : 'Allow site access'}
          </Button>
          {!p.initializedAt && !finished && (
            <Button size="sm" variant="primary" disabled={busy || p.phase === 'initializing'} onClick={() => void act({ type: 'loopInitialize', id })}>
              Initialize project
            </Button>
          )}
          {p.initializedAt && !finished && (p.phase === 'ready' || p.status === 'draft') && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void act({ type: 'loopStart', id })}>
              Start research loop
            </Button>
          )}
          {(p.status === 'running' || p.status === 'awaiting_user') && (
            <Button size="sm" disabled={busy} onClick={() => void act({ type: 'loopPause', id })}>
              Pause
            </Button>
          )}
          {(p.status === 'paused' || (p.status === 'running' && !!p.attentionHold) || (p.status === 'awaiting_user' && p.phase !== 'confirming_config')) && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void resumeLoop()}>
              Resume
            </Button>
          )}
          {live && (
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void act({ type: 'loopStop', id }, 'Stop the research loop? Nothing more is sent; the history is kept.')}>
              Stop
            </Button>
          )}
          {p.initializedAt && !finished && !pendingReply && (!round || round.state === 'completed') && (
            <Button size="sm" disabled={busy} onClick={() => void act({ type: 'loopRequestNext', id })}>
              Request Next manually
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => void act({ type: 'loopOpenSession', id, session: 'coordinator' })}>
            Open coordinator conversation
          </Button>
          {p.status !== 'running' && (
            <Button size="sm" variant="ghost" onClick={onEdit}>
              Edit configuration
            </Button>
          )}
          {p.initializedAt && !finished && p.status !== 'running' && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ type: 'loopInitialize', id, reinitialize: true }, 'Send the setup message to the coordinator again?')}>
              Initialize again
            </Button>
          )}
          {p.status !== 'running' && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                void (async () => {
                  if (!window.confirm('Delete this research loop and its history?')) return;
                  try {
                    await request({ type: 'loopDelete', id });
                    onDeleted();
                  } catch (e) {
                    setError(errText(e));
                  }
                })()
              }
            >
              Delete
            </Button>
          )}
        </div>
        {notice && <div className="small muted" role="status" data-testid="loop-action-feedback">{notice}</div>}
        {error && (
          <div className="banner-danger small" role="alert" style={{ marginTop: 6 }}>
            {error}
          </div>
        )}
      </Card>

      {p.phase === 'confirming_config' && p.proposed && (
        <div className="confirm-box" data-testid="loop-proposed">
          <div className="strong">The coordinator provided this configuration</div>
          <dl className="facts">
            {p.proposed.perplexityUrl && (
              <>
                <dt>Perplexity</dt>
                <dd className="mono small">{p.proposed.perplexityUrl}</dd>
              </>
            )}
            {p.proposed.geminiUrl && (
              <>
                <dt>Gemini</dt>
                <dd className="mono small">{p.proposed.geminiUrl}</dd>
              </>
            )}
            {p.proposed.driveFolderId && (
              <>
                <dt>Drive folder</dt>
                <dd className="mono small">{p.proposed.driveFolderId}</dd>
              </>
            )}
          </dl>
          <div className="small muted">Prompts will be typed only into these conversations. Check that they are yours.</div>
          <div className="row end">
            <Button size="sm" variant="ghost" onClick={() => void act({ type: 'loopConfirmConfig', id, accept: false })}>
              Reject
            </Button>
            <Button size="sm" variant="primary" onClick={() => void act({ type: 'loopConfirmConfig', id, accept: true })}>
              Use this configuration
            </Button>
          </div>
        </div>
      )}

      <OpsPanel id={id} ops={view.ops} status={p.status} busy={busy} act={act} />
      <CapacityPanel projectId={id} />

      <ProviderConfirmationCard project={p} busy={busy} act={act} />

      <SessionTabsPanel projectId={id} status={p.status} refreshKey={loopRev} act={act} />

      <Card title="ChatGPT coordinator">
        <div className="stack small">
          <div className="mono truncate" title={p.config.coordinatorUrl}>
            {p.config.coordinatorUrl}
          </div>
          {coordTurn && <TurnLine turn={coordTurn} />}
          {coordTurn && (coordTurn.state !== 'replied' || coordTurn.error) && coordTurn.state !== 'submitted' && coordTurn.state !== 'pending' && coordTurn.state !== 'submitting' && (
            <div className="row wrap">
              {coordTurn.state === 'uncertain' ? (
                <UncertainActions turn={coordTurn} act={act} />
              ) : (
                <Button size="sm" disabled={busy} onClick={() => void act({ type: 'loopRetryCoordinator', id, ...(coordTurn.state === 'failed' && coordTurn.submittedAt && { confirmDuplicate: window.confirm('ChatGPT received this message and answered with an error. Send it again?') }) })}>
                  Ask coordinator again
                </Button>
              )}
            </div>
          )}
        </div>
      </Card>

      {p.config.protocol === 'exact' && <ExactWaveCard view={view} busy={busy} act={act} />}
      {assignments.some((a) => a.artifact) && <WaveReviewCard key={p.id} loopId={p.id} />}
      <PoolLinkCard project={p} {...(round && { round })} current={current} assignments={assignments} busy={busy} act={act} />
      {(p.orchestration || p.initializedAt) && <CoordinatorRolloverCard loopId={p.id} refreshKey={p.updatedAt} onChanged={load}
        {...(p.orchestration && p.config.protocol === 'exact' && {
          exactPanel: <RolloverPanel project={p} generation={view.ops.coordinatorGeneration} busy={busy} act={act} />,
          exactIntentId: p.orchestration.rollover?.intentId,
        })} />}

      {LOOP_AGENTS.filter((a) => p.config.agents[a].enabled).map((agent) => (
        <AgentCard key={agent} agent={agent} view={view} assignments={current.filter((a) => a.agent === agent)} busy={busy} act={act} />
      ))}

      <Card
        title="Google Drive"
        actions={
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void verifyDrive()}>
            Verify Drive
          </Button>
        }
      >
        <dl className="facts" data-testid="loop-drive">
          <dt>Destination</dt>
          <dd>{view.drive.folderUrl ? <DriveLink url={view.drive.folderUrl}>Open Google Drive destination</DriveLink> : 'Not configured'}</dd>
          <dt>OAuth authorization</dt>
          <dd>
            {drive?.metadata ? `Connected (${drive.content ? 'metadata and text' : 'metadata'})` : 'Not connected'}{' '}
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void connectDrive()}>
              {drive?.metadata ? 'Resolve Google Drive access' : 'Connect Google Drive'}
            </Button>
            {!driveHold && recovery && recoveryPanel}
            {requiresDriveContent && !drive?.content && (
              <div>Document read access is required for this loop. Metadata access alone is not enough.</div>
            )}
          </dd>
          <dt>Expected this round</dt>
          <dd data-testid="loop-drive-expected">{view.drive.expected}</dd>
          <dt>Verified this round</dt>
          <dd data-testid="loop-drive-verified">{view.drive.verified}</dd>
          <dt>Missing this round</dt>
          <dd data-testid="loop-drive-missing">{view.drive.missing.length ? view.drive.missing.join(', ') : 'none'}</dd>
          <dt>Verified in all rounds</dt>
          <dd data-testid="loop-drive-total">{view.drive.verifiedTotal}</dd>
        </dl>
      </Card>

      {p.completion && (
        <Card title={p.status === 'completed' ? 'Research completed' : 'Completion flagged'}>
          <div className="stack small" data-testid="loop-completion">
            {p.completion.flagged && <div className="pending">{p.completion.flagged}</div>}
            <div className="summary">{p.completion.summary || 'No summary given.'}</div>
            {p.completion.deliverables.length > 0 && (
              <>
                <div className="muted">Final deliverables (as stated by the coordinator):</div>
                <ul className="citations">
                  {p.completion.deliverables.map((d) => (
                    <li key={d}>
                      <DriveLink url={d} />
                    </li>
                  ))}
                </ul>
              </>
            )}
            <div className="muted">
              {rounds.filter((r) => r.researchId).length} round(s) · {assignments.filter((a) => a.artifact).length} verified document(s)
            </div>
          </div>
        </Card>
      )}

      <History view={view} />

      <Card title="Execution timeline">
        <ol className="timeline" data-testid="loop-timeline">
          {[...events].reverse().map((e) => (
            <li key={e.id} className={`tl-item ${e.level === 'error' ? 'tl-failed' : e.level === 'success' ? 'tl-completed' : e.level === 'warning' ? 'tl-awaiting_approval' : 'tl-started'}`}>
              <span className="tl-dot" />
              <div>
                <div className="tl-summary small">{e.message}</div>
                <div className="tl-meta">
                  {time(e.at)}
                  {e.session && <span>{SESSION_LABEL[e.session]}</span>}
                </div>
              </div>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}

function TurnLine({ turn }: { turn: ChatTurn }) {
  const label: Record<ChatTurn['state'], string> = {
    pending: 'Not sent yet',
    submitting: 'Sending…',
    submitted: 'Sent — waiting for the reply',
    replied: 'Replied',
    uncertain: 'Unknown whether it was sent',
    timed_out: 'Timed out',
    failed: 'Failed',
    blocked: 'Needs you',
  };
  const kind: Record<ChatTurn['kind'], string> = { init: 'Setup message', next: '"Next"', correction: 'Correction request', research: 'Research prompt', publication_followup: 'Publication request', check: 'Check', receipts: 'Verified receipts', adopt: 'Latest reply read (nothing typed)' };
  return (
    <div>
      <span className="strong">{kind[turn.kind]}</span>: {label[turn.state]}
      {turn.submittedAt && <span className="muted"> · sent {time(turn.submittedAt)}</span>}
      {turn.repliedAt && <span className="muted"> · replied {time(turn.repliedAt)}</span>}
      {turn.error && <div className="tl-error">{turn.error}</div>}
    </div>
  );
}

function UncertainActions({ turn, act }: { turn: ChatTurn; act: (r: UiRequest, c?: string) => Promise<void> }) {
  return (
    <>
      <Button size="sm" onClick={() => void act({ type: 'loopResolveUncertain', turnId: turn.id, sent: true })}>
        It was sent
      </Button>
      <Button size="sm" onClick={() => void act({ type: 'loopResolveUncertain', turnId: turn.id, sent: false }, `Send the message to ${SESSION_LABEL[turn.session]}? Only do this if the conversation does not show it.`)}>
        It was not sent — send it
      </Button>
    </>
  );
}

function AgentCard({ agent, view, assignments, busy, act }: { agent: LoopAgent; view: LoopProjectView; assignments: LoopAssignment[]; busy: boolean; act: (r: UiRequest, c?: string) => Promise<void> }) {
  const p = view.project;
  const [attestFor, setAttestFor] = useState<string | null>(null);
  const [attestUrl, setAttestUrl] = useState('');
  const label = SESSION_LABEL[agent as LoopSessionKey];
  const retry = (a: LoopAssignment, turn: ChatTurn) => {
    const needsConfirm = turn.state === 'uncertain' || (turn.state === 'failed' && !!turn.submittedAt);
    if (needsConfirm && !window.confirm(`${a.exact?.researcherLabel ?? label} may already have received this prompt. Send it again?`)) return;
    void act({ type: 'loopRetryAgent', id: p.id, agent, assignmentId: a.id, turnId: turn.id, ...(needsConfirm && { confirmDuplicate: true }) });
  };
  return (
    <Card title={label} actions={<Button size="sm" variant="ghost" onClick={() => void act({ type: 'loopOpenSession', id: p.id, session: agent })}>Open {label} conversation</Button>}>
      <div className="stack small" data-testid={`loop-agent-${agent}`}>
        <div className="mono truncate muted" title={p.config.agents[agent].url}>
          {p.config.agents[agent].url ?? 'No conversation configured'} · {p.config.agents[agent].role}
          {p.sessionChecks[agent] && !p.sessionChecks[agent]!.ok && <span className="warning-text"> · {p.sessionChecks[agent]!.message}</span>}
        </div>
        {assignments.length === 0 && <div className="muted">No assignment in this round.</div>}
        {assignments.map((a) => {
          const t = view.turns.find((x) => x.id === a.turnIds.at(-1));
          return (
            <div key={a.id} className={`assignment ${a.status === 'completed' ? 'assignment-completed' : STATUS_TONE[a.status] === 'danger' ? 'assignment-failed' : STATUS_TONE[a.status] === 'warning' ? 'assignment-needs_user' : 'assignment-sending'}`}>
              <div className="row between">
                <span className="strong">
                  {a.researchId} · {a.objective}
                </span>
                <Badge tone={STATUS_TONE[a.status]}>{ASSIGNMENT_STATUS_LABEL[a.status]}</Badge>
              </div>
              <dl className="facts">
                <dt>Prompt</dt>
                <dd>{a.submittedAt ? `submitted ${time(a.submittedAt)}` : 'not submitted'}</dd>
                <dt>Research</dt>
                <dd>{a.researchDoneAt ? `finished ${time(a.researchDoneAt)}` : a.submittedAt ? 'in progress' : '—'}</dd>
                <dt>Drive publication</dt>
                <dd>{a.report ? <>reported{a.report.url && <> — <DriveLink url={a.report.url}>{a.report.title ?? 'document'}</DriveLink></>}</> : a.researchDoneAt ? 'not reported' : '—'}</dd>
                <dt>Verification</dt>
                <dd data-testid={`loop-verification-${agent}`}>
                  {a.artifact ? (
                    <>
                      {a.artifact.method === 'user_attested' ? 'Confirmed by you' : 'Verified in Drive'} — <DriveLink url={a.artifact.webViewLink}>{a.artifact.name}</DriveLink>
                      <span className="muted"> · file {a.artifact.fileId}</span>
                    </>
                  ) : a.verification.attempts ? (
                    `${a.verification.attempts} check(s): ${a.verification.lastMessage ?? ''}`
                  ) : (
                    'not checked yet'
                  )}
                </dd>
                <dt>Expected file</dt>
                <dd className="mono">{a.expectedFile}</dd>
              </dl>
              {a.deliveryHold ? <DeliveryHoldNotice a={a} busy={busy} onRecheck={() => void act({ type: 'loopVerifyDrive', id: view.project.id })} /> : a.error && <div className="tl-error">{a.error}</div>}
              {!a.deliveryHold && a.reconciled && <DeliveryHoldNotice a={a} busy={busy} />}
              <details>
                <summary>{a.submittedAt ? 'Submitted prompt' : 'Prepared prompt'}</summary>
                <pre className="answer">{view.turns.find((x) => x.id === a.turnIds[0])?.text}</pre>
              </details>
              {t?.reply && (
                <details>
                  <summary>Agent reply ({t.reply.length} characters)</summary>
                  <pre className="answer">{t.reply}</pre>
                </details>
              )}
              {a.status !== 'completed' && (
                <div className="row wrap">
                  {a.exact?.hold ? <span className="muted">Use the Exact wave card to resolve this assignment.</span> : t?.state === 'uncertain' ? (
                    <UncertainActions turn={t} act={act} />
                  ) : (
                    t && ['failed', 'timed_out', 'auth_required', 'manual_intervention'].includes(a.status) &&
                    !(a.exact && t.state === 'failed' && (t.submittedAt || t.ack || a.exact.submitVerified || ['intent', 'unknown', 'sent'].includes(a.exact.send?.state ?? ''))) && (
                      <Button size="sm" disabled={busy} onClick={() => retry(a, t)}>
                        Retry {label}
                      </Button>
                    )
                  )}
                  {t?.state === 'replied' && (
                    <Button size="sm" disabled={busy} onClick={() => void act({ type: 'loopRequestPublication', assignmentId: a.id })}>
                      Ask {label} to publish
                    </Button>
                  )}
                  {t?.state === 'replied' && (
                    <Button size="sm" variant="ghost" onClick={() => setAttestFor(attestFor === a.id ? null : a.id)}>
                      I checked the document myself
                    </Button>
                  )}
                </div>
              )}
              {attestFor === a.id && (
                <div className="paste">
                  <div className="muted">Only if the extension cannot read the document (for example, it is in another account). Open it, check it, then paste its link. It is recorded as confirmed by you.</div>
                  <Input value={attestUrl} onChange={(e) => setAttestUrl(e.target.value)} aria-label="Document link" placeholder="https://docs.google.com/document/d/…" />
                  <div className="row end">
                    <Button size="sm" variant="primary" onClick={() => void act({ type: 'loopAttest', assignmentId: a.id, url: attestUrl }).then(() => setAttestFor(null))}>
                      Confirm document
                    </Button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function History({ view }: { view: LoopProjectView }) {
  const done = view.rounds.filter((r) => r.researchId && r.id !== view.project.currentRoundId);
  if (!done.length) return null;
  return (
    <Card title="Research history">
      <ul className="task-list small" data-testid="loop-history">
        {[...done].reverse().map((r) => (
          <li key={r.id} className="stack" style={{ padding: '4px 0', borderBottom: '1px solid var(--border)' }}>
            <div className="row between">
              <span className="strong">
                Round {pad(r.round)} · {r.researchId}
              </span>
              <span className="muted">{r.state}</span>
            </div>
            {view.assignments
              .filter((a) => a.roundId === r.id)
              .map((a) => (
                <div key={a.id}>
                  {SESSION_LABEL[a.agent]}: {a.artifact ? <DriveLink url={a.artifact.webViewLink}>{a.artifact.name}</DriveLink> : ASSIGNMENT_STATUS_LABEL[a.status]}
                </div>
              ))}
          </li>
        ))}
      </ul>
    </Card>
  );
}
