import { useState } from 'react';
import { buildInfo, buildSummary, extensionVersion, shortCommit, type BuildInfo } from '../../shared/buildInfo';
import { Button, Card } from './primitives';

/**
 * Settings → About this build: the version Chrome loaded, and the commit and
 * date the bundle was built from, so the owner can confirm which
 * implementation runs (docs/UPDATING.md). The full SHA is in the tooltip and
 * can be copied; it is public repository data.
 */
export function BuildInfoCard({ info = buildInfo, manifestVersion = extensionVersion() }: { info?: BuildInfo; manifestVersion?: string | undefined }) {
  const [copied, setCopied] = useState<'commit' | 'summary' | 'failed' | null>(null);
  const copy = (what: 'commit' | 'summary', text: string) =>
    void navigator.clipboard
      .writeText(text)
      .then(() => setCopied(what))
      .catch(() => setCopied('failed'))
      .finally(() => setTimeout(() => setCopied(null), 1500));
  const mismatch = manifestVersion !== undefined && info.version !== 'unknown' && manifestVersion !== info.version;
  return (
    <Card title="About this build">
      <dl className="facts" data-testid="build-info">
        <dt>Version</dt>
        <dd data-testid="build-version">{manifestVersion ?? info.version}</dd>
        <dt>Build commit</dt>
        <dd>
          <code data-testid="build-commit" title={info.commit === 'unknown' ? 'Built without git (for example from a source archive)' : `Full commit: ${info.commit}`} style={{ userSelect: 'all' }}>
            {shortCommit(info)}
          </code>{' '}
          {info.commit !== 'unknown' && (
            <Button size="sm" variant="ghost" aria-label="Copy full commit" onClick={() => copy('commit', info.commit)}>
              Copy
            </Button>
          )}
        </dd>
        <dt>Build date</dt>
        <dd data-testid="build-date" title={info.dateSource === 'source-date-epoch' ? 'From SOURCE_DATE_EPOCH' : info.dateSource === 'commit' ? 'Time of the build commit (reproducible), not when the build ran' : undefined}>
          {info.buildDate}
        </dd>
      </dl>
      {info.dirty && <div className="muted small">Built with uncommitted changes: not a release build.</div>}
      {mismatch && <div className="muted small">The loaded manifest says {manifestVersion} but the code was built as {info.version}: reload the extension after building.</div>}
      <div className="row">
        <Button size="sm" variant="ghost" onClick={() => copy('summary', `Browser Intelligence Agent ${buildSummary(info, manifestVersion)} ${info.commit}`)}>
          Copy build details
        </Button>
        {copied && <span className="muted small" role="status">{copied === 'failed' ? 'Copy failed: select the text instead' : 'Copied'}</span>}
      </div>
    </Card>
  );
}
