import { useCallback, useEffect, useState } from 'react';
import type { ProjectSources } from '../../../research/ResearchProjects';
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

/**
 * The project's sources with their provenance (#7): evidence ID, canonical
 * URL, when the answer citing it was retrieved, and the user's check. Nothing
 * is opened or fetched automatically; "Checked" is the user's own verdict.
 */
export function SourcesPanel({ projectId, rev }: { projectId: string; rev: number }) {
  const [data, setData] = useState<ProjectSources | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    request({ type: 'researchSourcesList', projectId }).then(setData).catch((e: unknown) => setError(errText(e)));
  }, [projectId]);
  useEffect(load, [load, rev]);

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
        <ul className="citations">
          {data.sources.map((s) => (
            <li key={s.evidenceId} data-testid="research-source">
              <div className="row wrap">
                <a href={s.canonicalUrl} target="_blank" rel="noopener noreferrer" className="truncate">
                  {s.canonicalUrl}
                </a>
                <Badge tone={STATE_TONE[s.state]} title={s.staleReason}>
                  {STATE_LABEL[s.state]}
                </Badge>
              </div>
              <div className="small muted">
                {s.evidenceId} · {s.fromPlatform ? 'returned by' : 'mentioned by'} {s.citedBy.join(', ')} · retrieved {new Date(s.lastRetrievedAt).toLocaleString()}
                {s.verification?.at ? ` · checked ${new Date(s.verification.at).toLocaleString()}` : ''}
                {s.staleReason ? ` · ${s.staleReason}` : ''}
              </div>
              <div className="row end wrap">
                {s.state !== 'verified' && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void mark(s.evidenceId, 'verified')}>
                    Mark checked
                  </Button>
                )}
                {s.state !== 'disputed' && (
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
