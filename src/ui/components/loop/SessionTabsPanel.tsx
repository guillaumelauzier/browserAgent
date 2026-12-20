import { useCallback, useEffect, useState } from 'react';
import { SESSION_TAB_CONFIRM_ABOVE, type SessionTabPreferences, type SessionTabPreviewRow, type SessionTabScope } from '../../../research/loop/SessionTabPlan';
import type { SessionTabRow } from '../../../research/loop/sessionTabs';
import type { LoopStatus } from '../../../research/loop/types';
import type { SessionTabOpenView, SessionTabPreview, UiRequest, UiResponseMap } from '../../../shared/types/messages';
import { request } from '../../api/client';
import { Badge, Button, Card, Toggle, type Tone } from '../primitives';
import { errText } from '../research/labels';

const PLATFORM: Record<SessionTabPreviewRow['platform'], string> = { chatgpt: 'ChatGPT', perplexity: 'Perplexity', gemini: 'Gemini' };
const STATE_TONE: Record<SessionTabRow['state'], Tone> = { open: 'success', missing: 'neutral', needs_attention: 'warning' };
const STATE_TEXT: Record<SessionTabRow['state'], string> = { open: 'Tab open', missing: 'No tab', needs_attention: 'Needs attention' };
const ATTENTION: Record<NonNullable<SessionTabRow['attention']>, string> = {
  login: 'sign-in required',
  captcha: 'CAPTCHA',
  unexpected_navigation: 'left the conversation',
  blocked_by_policy: 'blocked by domain policy',
  load_failed: 'did not load',
};
const REASON: Record<NonNullable<SessionTabPreviewRow['reason']>, string> = {
  invalid_url: 'invalid link',
  wrong_account: 'wrong account',
  duplicate_session: 'duplicate session',
  duplicate_conversation: 'conversation used twice',
  ambiguous_tabs: 'several tabs on it',
  missing_identity: 'missing identity',
  disabled: 'disabled',
  archived: 'archived',
  needs_attention: 'needs attention',
  not_associated: 'no previous tab',
  restore_off: 'restore off',
  rollover_in_progress: 'coordinator rollover in progress',
};

const roleText = (role: SessionTabRow['role'], generation?: number) => (role === 'coordinator' ? (generation !== undefined ? `Coordinator · generation ${generation}` : 'Coordinator') : 'Researcher');

const PREF_TEXT: { key: keyof SessionTabPreferences; label: string; description: string }[] = [
  { key: 'autoOpenOnSave', label: 'Open sessions when a configuration is saved', description: 'Navigation only: no message is sent and nothing starts.' },
  { key: 'reuseExistingTabs', label: 'Reuse tabs already showing a conversation', description: 'Uses the existing tab instead of opening a duplicate (and focuses it for a single open when background opening is off).' },
  { key: 'groupByProject', label: 'Group tabs by project', description: "One tab group per project, named after it (never a link) and coloured automatically (change the colour in the tab control centre). Holds the tabs the extension opens and your tabs that show the project's sessions; other tabs are never moved." },
  { key: 'restoreMissingTabs', label: 'Restore missing session tabs', description: `When the browser starts, reopens session tabs that are gone. A tab you close is not reopened until then. More than ${SESSION_TAB_CONFIRM_ABOVE} new tabs still wait for you.` },
  { key: 'openInBackground', label: 'Open in the background', description: 'New tabs do not take focus.' },
  { key: 'startAuthorizedResearch', label: 'Offer to start authorized research', description: 'Shows a Start button once every gate passes. Never starts by itself.' },
];

/**
 * Session tabs (#66): open the configured conversations in browser tabs,
 * preview and confirm large batches, see each session's role, provider and
 * tab state. Opening never sends a message or starts the loop.
 */
export function SessionTabsPanel({ projectId, status, refreshKey, act }: { projectId: string; status: LoopStatus; refreshKey: number; act: (req: UiRequest, confirmText?: string) => Promise<void> }) {
  const [info, setInfo] = useState<UiResponseMap['loopTabsStatus'] | null>(null);
  const [preview, setPreview] = useState<{ scope: SessionTabScope; plan: SessionTabPreview } | null>(null);
  const [result, setResult] = useState<SessionTabOpenView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showPrefs, setShowPrefs] = useState(false);

  const load = useCallback(() => {
    request({ type: 'loopTabsStatus', projectId }).then(setInfo).catch((e: unknown) => setError(errText(e)));
  }, [projectId]);
  useEffect(load, [load, refreshKey]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      load();
    }
  };

  /** Shows the preview first; opens right away only when no confirmation is needed. */
  const open = (scope: SessionTabScope) =>
    run(async () => {
      setResult(null);
      const plan = await request({ type: 'loopTabsPreview', scope });
      if (!plan.ok || plan.requiresConfirmation) {
        setPreview({ scope, plan });
        return;
      }
      setPreview(null);
      setResult(await request({ type: 'loopTabsOpen', scope }));
    });
  const confirm = () =>
    preview &&
    run(async () => {
      setResult(await request({ type: 'loopTabsOpen', scope: preview.scope, confirmed: true }));
      setPreview(null);
    });
  const setPref = (key: keyof SessionTabPreferences, value: boolean) =>
    run(async () => {
      await request({ type: 'loopTabsSetPrefs', prefs: { [key]: value } });
    });

  const rows = info?.rows ?? [];
  // A loop linked to a researcher pool: show the stable researcher IDs.
  const pool = rows.some((r) => r.generation !== undefined);
  return (
    <Card
      title="Session tabs"
      actions={
        <Button size="sm" variant="ghost" onClick={() => setShowPrefs((v) => !v)}>
          {showPrefs ? 'Hide tab preferences' : 'Tab preferences'}
        </Button>
      }
    >
      <div className="stack small" data-testid="loop-session-tabs">
        <div className="muted">Opens each configured conversation in its own tab. No message is sent and the loop does not start.</div>
        <div className="row wrap">
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void open({ kind: 'project', projectId })}>
            Open sessions
          </Button>
          <Button size="sm" disabled={busy} onClick={() => void open({ kind: 'all' })}>
            Open all projects&apos; sessions
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => void (await request({ type: 'loopTabsClose', projectId })))}>
            Close tabs opened by the extension
          </Button>
          {info?.prefs.startAuthorizedResearch && info.gate.allowed && (
            <Button size="sm" variant="primary" disabled={busy} data-testid="loop-start-authorized" onClick={() => void act({ type: 'loopCommand', command: { projectId, action: 'start', expectedStatus: status } }, 'Start the research loop now? Prompts will be sent to the configured conversations.')}>
              Start authorized research
            </Button>
          )}
        </div>
        {info?.notice && !preview && (
          <div className="pending" data-testid="loop-tabs-notice">
            {info.notice.trigger === 'restore' ? 'After the browser restarted: ' : 'After the researcher pool was saved: '}
            {info.notice.text}
          </div>
        )}
        {info?.prefs.startAuthorizedResearch && !info.gate.allowed && (
          <div className="muted" data-testid="loop-start-gate">
            Not ready to start: {info.gate.reasons.join(' ')}
          </div>
        )}

        {preview && (
          <div className="confirm-box" data-testid="loop-tabs-preview">
            <div className="strong">{preview.plan.ok ? `${preview.plan.newTabs} new tab(s) will be opened` : 'These sessions cannot be opened'}</div>
            {!preview.plan.ok && <div className="banner-danger small">{preview.plan.reason}</div>}
            {preview.plan.notice && <div className="muted">{preview.plan.notice}</div>}
            <PreviewTable rows={preview.plan.preview} />
            <div className="row end">
              <Button size="sm" variant="ghost" onClick={() => setPreview(null)}>
                Cancel
              </Button>
              {preview.plan.ok && (
                <Button size="sm" variant="primary" disabled={busy} onClick={() => void confirm()}>
                  Open {preview.plan.newTabs} tabs
                </Button>
              )}
            </div>
          </div>
        )}
        {result && (
          <div className={result.warning ? 'pending' : 'muted'} data-testid="loop-tabs-result">
            {result.executed ? `Opened ${result.opened}, reused ${result.reused}.` : 'Nothing was opened.'} {result.warning}
          </div>
        )}

        <table className="usage-table" data-testid="loop-tabs-status">
          <thead>
            <tr>
              <th>Session</th>
              {pool && <th>ID</th>}
              <th>Role</th>
              <th>Provider</th>
              <th>Tab</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.sessionId} data-testid={`loop-tab-${t.sessionId}`}>
                <td>{t.label}</td>
                {pool && (
                  <td>
                    <code>{t.sessionId}</code>
                  </td>
                )}
                <td>
                  {roleText(t.role, t.generation)}
                  {t.roleText && <div className="muted">{t.roleText}</div>}
                </td>
                <td>{PLATFORM[t.platform]}</td>
                <td>
                  {t.enabled ? <Badge tone={STATE_TONE[t.state]}>{STATE_TEXT[t.state]}</Badge> : <Badge>Disabled</Badge>}
                  {t.attention && <span className="muted"> {ATTENTION[t.attention]}</span>}
                  {t.hold && <span className="muted" data-testid={`loop-tab-hold-${t.sessionId}`}> Held: {REASON[t.hold]}</span>}
                  {t.enabled && !t.hold && t.state !== 'open' && (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void open({ kind: 'session', projectId, sessionId: t.sessionId })}>
                      {t.state === 'missing' ? 'Open' : 'Reopen'}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {showPrefs && info && (
          <div className="stack" data-testid="loop-tab-prefs">
            {PREF_TEXT.map((p) => (
              <Toggle key={p.key} checked={info.prefs[p.key]} onChange={(v) => void setPref(p.key, v)} label={p.label} description={p.description} />
            ))}
            <div className="muted">Stored only in this browser.</div>
          </div>
        )}
        {error && (
          <div className="banner-danger small" role="alert">
            {error}
          </div>
        )}
      </div>
    </Card>
  );
}

function PreviewTable({ rows }: { rows: SessionTabPreviewRow[] }) {
  return (
    <table className="usage-table">
      <thead>
        <tr>
          <th>Project</th>
          <th>Session</th>
          <th>Role</th>
          <th>Provider</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={`${r.projectId}/${r.sessionId}`}>
            <td>{r.projectName}</td>
            <td>{r.label}</td>
            <td>{roleText(r.role, r.generation)}</td>
            <td>{PLATFORM[r.platform]}</td>
            <td>
              {r.action === 'open' ? 'Open' : r.action === 'reuse' ? 'Reuse tab' : r.action === 'reject' ? 'Refused' : 'Skip'}
              {r.reason && <span className="muted"> ({REASON[r.reason]})</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
