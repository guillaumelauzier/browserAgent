import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectSources } from '../../../research/ResearchProjects';
import type { SourceCheckResultOutcome, SourceCheckRun } from '../../../research/SourceVerifier';
import type { ProjectSourceState } from '../../../research/sources';
import type { SourceRejection, SourceVerificationState } from '../../../research/types';
import { request } from '../../api/client';
import { Badge, Button, Card, type Tone } from '../primitives';
import { errText } from './labels';

const STATE_LABEL: Record<ProjectSourceState, string> = { unverified: 'Not checked', verified: 'Checked', disputed: 'Disputed', stale: 'Check again' };
const STATE_TONE: Record<ProjectSourceState, Tone> = { unverified: 'neutral', verified: 'success', disputed: 'danger', stale: 'warning' };
const REJECTED: Record<SourceRejection, string> = {
  invalid: 'not a valid address',
  scheme: 'not a web address',
  credentials: 'contained a user name or password',
  private_host: 'pointed to a private or local network',
  too_long: 'too long',
};

const RUN_LABEL: Record<SourceCheckRun['status'], string> = {
  awaiting_approval: 'Waiting for your approval of the sites to open…',
  running: 'Checking',
  completed: 'Check finished',
  denied: 'Check not approved: nothing was opened',
  cancelled: 'Check cancelled',
  failed: 'Check failed',
};
const OUTCOME_LABEL: Record<SourceCheckResultOutcome, string> = {
  match: 'quote found',
  no_match: 'quote not found',
  unreachable: 'page missing',
  no_claim: 'reachable, nothing quoted',
  kept_manual: 'your verdict kept',
  over_limit: 'over the limit',
  blocked: 'blocked',
  not_approved: 'not opened',
  no_access: 'no site access',
  redirected: 'redirected',
  timeout: 'timed out',
  cancelled: 'cancelled',
  error: 'error',
};
const live = (r: SourceCheckRun | null) => r?.status === 'awaiting_approval' || r?.status === 'running';

/**
 * The project's sources with their provenance (#7): evidence ID, canonical
 * URL, when the answer citing it was retrieved, and its check. Pages are
 * opened only by "Verify sources", after the user approves the listed sites;
 * the user's own verdict always wins over an automatic one.
 */
export function SourcesPanel({ projectId, rev }: { projectId: string; rev: number }) {
  const [data, setData] = useState<ProjectSources | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<SourceCheckRun | null>(null);
  const wasLive = useRef(false);

  const load = useCallback(() => {
    request({ type: 'researchSourcesList', projectId }).then(setData).catch((e: unknown) => setError(errText(e)));
  }, [projectId]);
  useEffect(load, [load, rev]);
  useEffect(() => {
    setCheck(null);
    request({ type: 'researchSourcesCheckStatus', projectId }).then(setCheck).catch(() => undefined);
  }, [projectId]);
  // Poll while a check waits for approval or runs; reload the verdicts as it goes and when it ends.
  useEffect(() => {
    if (!live(check)) {
      if (wasLive.current) load();
      wasLive.current = false;
      return;
    }
    wasLive.current = true;
    const t = setTimeout(() => {
      request({ type: 'researchSourcesCheckStatus', projectId })
        .then((r) => {
          if (r && r.done !== check?.done) load();
          setCheck(r);
        })
        .catch((e: unknown) => setError(errText(e)));
    }, 1_000);
    return () => clearTimeout(t);
  }, [check, projectId, load]);

  const startCheck = async () => {
    setError(null);
    try {
      setCheck(await request({ type: 'researchSourcesCheck', projectId }));
    } catch (e) {
      setError(errText(e));
    }
  };
  const cancelCheck = async () => {
    try {
      setCheck(await request({ type: 'researchSourcesCheckCancel', projectId }));
    } catch (e) {
      setError(errText(e));
    }
  };

  const mark = async (evidenceId: string, state: SourceVerificationState) => {
    setError(null);
    setBusy(true);
    try {
      setData(await request({ type: 'researchSourceVerify', projectId, evidenceId, state }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!data) return error ? <Card title="Sources">{error}</Card> : null;
  const rejected = Object.entries(data.rejected) as [SourceRejection, number][];
  if (!data.sources.length && !rejected.length) return null;

  return (
    <Card title={`Sources (${data.sources.length})`}>
      <div data-testid="research-sources">
        {error && <div className="result-error small" role="alert">{error}</div>}
        <div className="row wrap" data-testid="source-check">
          {live(check) ? (
            <Button size="sm" variant="ghost" onClick={() => void cancelCheck()}>
              Cancel check
            </Button>
          ) : (
            <Button size="sm" disabled={!data.sources.length} onClick={() => void startCheck()} title="Open the cited pages in background tabs, after you approve the sites, and look for the quoted text.">
              Verify sources
            </Button>
          )}
          {check && (
            <span className="small muted" role="status" data-testid="source-check-status">
              {RUN_LABEL[check.status]}
              {check.status !== 'awaiting_approval' && check.status !== 'denied' && check.total > 0 ? ` (${check.done}/${check.total})` : ''}
              {check.status === 'completed' && check.total === 0 ? ': nothing to open' : ''}
              {check.error ? `: ${check.error}` : ''}
            </span>
          )}
        </div>
        {check && !live(check) && check.results.length > 0 && (
          <ul className="small muted" data-testid="source-check-results">
            {check.results.map((r) => (
              <li key={r.evidenceId}>
                <span className="truncate">{r.canonicalUrl}</span>: {OUTCOME_LABEL[r.outcome]}. {r.detail}
              </li>
            ))}
          </ul>
        )}
        <ul className="citations">
          {data.sources.map((s) => (
            <li key={s.evidenceId} data-testid="research-source">
              <div className="row wrap">
                <a href={s.canonicalUrl} target="_blank" rel="noopener noreferrer" className="truncate">
                  {s.canonicalUrl}
                </a>
                <Badge tone={STATE_TONE[s.state]} title={s.staleReason ?? s.verification?.note}>
                  {STATE_LABEL[s.state]}
                  {s.verification?.by === 'auto' && s.state !== 'unverified' ? ' (auto)' : ''}
                </Badge>
              </div>
              <div className="small muted">
                {s.evidenceId} · {s.fromPlatform ? 'returned by' : 'mentioned by'} {s.citedBy.join(', ')} · retrieved {new Date(s.lastRetrievedAt).toLocaleString()}
                {s.verification?.at ? ` · checked ${new Date(s.verification.at).toLocaleString()}` : ''}
                {s.staleReason ? ` · ${s.staleReason}` : ''}
              </div>
              {s.verification?.by === 'auto' && (
                <div className="small muted" data-testid="source-auto-check">
                  Automatic check{s.verification.fetchedAt ? ` (page read ${new Date(s.verification.fetchedAt).toLocaleString()})` : ''}: {s.verification.note}
                  {s.verification.evidence && (
                    <>
                      {' '}Page text: <q>{s.verification.evidence}</q>
                    </>
                  )}
                </div>
              )}
              <div className="row end wrap">
                {(s.state !== 'verified' || s.verification?.by === 'auto') && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void mark(s.evidenceId, 'verified')}>
                    Mark checked
                  </Button>
                )}
                {(s.state !== 'disputed' || s.verification?.by === 'auto') && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void mark(s.evidenceId, 'disputed')}>
                    Dispute
                  </Button>
                )}
                {s.state !== 'unverified' && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void mark(s.evidenceId, 'unverified')}>
                    Clear
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
        {rejected.length > 0 && (
          <div className="small muted" role="status">
            Links left out: {rejected.map(([k, n]) => `${n} ${REJECTED[k]}`).join('; ')}.
          </div>
        )}
      </div>
    </Card>
  );
}
