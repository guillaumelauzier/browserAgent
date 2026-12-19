import { useState } from 'react';
import type { PublicationFolder, PublicationFormat, PublishPreview, ReportPartFile, ReportPublication, ResearchArtifact } from '../../../research/types';
import { request } from '../../api/client';
import { requestGooglePermissions } from '../../api/googlePermissions';
import { safeHref } from '../Markdown';
import { Badge, Button } from '../primitives';
import { errText } from './labels';

const STATE: Record<ReportPublication['state'], { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' }> = {
  sending: { label: 'Uploading', tone: 'neutral' },
  published: { label: 'Published', tone: 'success' },
  uncertain: { label: 'Result unknown', tone: 'warning' },
  failed: { label: 'Not published', tone: 'danger' },
  incomplete: { label: 'Incomplete', tone: 'warning' },
};

const PART_STATE: Record<ReportPartFile['state'], string> = {
  pending: 'not uploaded',
  sending: 'uploading',
  created: 'created, not checked',
  verified: 'checked',
  uncertain: 'result unknown',
  failed: 'not published',
};

const size = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);

function PublicationRow({ artifactId, pub, onError }: { artifactId: string; pub: ReportPublication; onError: (m: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  const s = STATE[pub.state];
  const url = pub.url && safeHref(pub.url);
  const split = pub.split;
  const check = () => {
    const granted = requestGooglePermissions();
    setBusy(true);
    onError(null);
    void (async () => {
      try {
        if (!(await granted)) throw new Error('Google access was not granted.');
        await request(split ? { type: 'researchPublishRetry', artifactId, key: pub.key } : { type: 'researchPublishCheck', artifactId, key: pub.key });
      } catch (e) {
        onError(errText(e));
      } finally {
        setBusy(false);
      }
    })();
  };
  return (
    <div className="publication" data-testid="publication">
      <div className="row wrap">
        <Badge tone={s.tone}>{s.label}</Badge>
        <span className="small">
          {pub.fileName} · {pub.account} · {new Date(pub.startedAt).toLocaleString()}
          {split && ` · ${split.of} parts and an index`}
        </span>
      </div>
      {split && (
        <ol className="small" data-testid="publication-parts">
          {[...split.parts, split.index].map((f) => {
            const href = f.state === 'verified' ? safeHref(f.url) : undefined;
            return (
              <li key={f.key} value={f.part || undefined}>
                {href ? (
                  <a href={href} target="_blank" rel="noopener noreferrer">
                    {f.fileName}
                  </a>
                ) : (
                  f.fileName
                )}{' '}
                <span className="muted">· {PART_STATE[f.state]}</span>
              </li>
            );
          })}
        </ol>
      )}
      {pub.state === 'published' && url && (
        <div className="small">
          <a href={url} target="_blank" rel="noopener noreferrer">
            Open in Google Drive
          </a>
          {pub.verified === false && !pub.verification && <span className="muted"> · created, but could not be read back</span>}
        </div>
      )}
      {pub.error && <div className={`small ${pub.state === 'failed' ? 'result-error' : 'warning-text'}`}>{pub.error}</div>}
      {split
        ? (pub.state === 'incomplete' || pub.state === 'uncertain' || pub.state === 'failed') && (
            <div className="row wrap">
              <span className="small muted">Retry checks each part in Google Drive first; parts already there are reused, never uploaded twice.</span>
              <Button size="sm" disabled={busy} onClick={check}>
                Retry
              </Button>
            </div>
          )
        : (pub.state === 'uncertain' || pub.state === 'sending') && (
            <div className="row wrap">
              <span className="small muted">Nothing will be uploaded again until you check.</span>
              <Button size="sm" disabled={busy} onClick={check}>
                Check Google Drive
              </Button>
            </div>
          )}
    </div>
  );
}

/**
 * Publish a report to Google Drive. Nothing is uploaded until the user has
 * seen the account, file name, folder and size and pressed Publish.
 */
export function PublishPanel({ artifact }: { artifact: ResearchArtifact }) {
  const [preview, setPreview] = useState<PublishPreview | null>(null);
  const [format, setFormat] = useState<PublicationFormat>('markdown');
  const [folder, setFolder] = useState<PublicationFolder>('app');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pubs = artifact.publications ?? [];
  const pending = pubs.some((p) => p.state === 'uncertain' || p.state === 'sending');

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const start = () => {
    const granted = requestGooglePermissions(); // inside the click
    void run(async () => {
      if (!(await granted)) throw new Error('Google access was not granted.');
      const p = await request({ type: 'researchPublishPrepare', artifactId: artifact.id });
      setFormat('markdown');
      setPreview(p);
    });
  };

  const publish = () =>
    preview &&
    void run(async () => {
      const p = preview;
      setPreview(null);
      await request({ type: 'researchPublishConfirm', prepareId: p.prepareId, format, folder });
    });

  return (
    <div className="publish" data-testid="publish-panel">
      {pubs.map((p) => (
        <PublicationRow key={p.key} artifactId={artifact.id} pub={p} onError={setError} />
      ))}
      {error && <div className="result-error small" role="alert">{error}</div>}
      {preview ? (
        <div className="confirm-box" role="dialog" aria-label="Publish to Google Drive" data-testid="publish-confirm">
          <div className="strong">Publish this report to Google Drive?</div>
          <dl className="facts">
            <dt>Account</dt>
            <dd>
              {preview.account.name !== preview.account.email && `${preview.account.name} · `}
              <strong>{preview.account.email}</strong>
            </dd>
            <dt>{preview.split ? 'Files' : 'File'}</dt>
            <dd>
              {preview.split ? (
                <span data-testid="publish-split">
                  Too large for one file: {preview.split.parts} parts ({preview.split.fileNames[format][0]} … {preview.split.fileNames[format][preview.split.parts - 1]}) and an index, {preview.split.indexNames[format]}. Each part links to the index and to the parts before and after it.
                </span>
              ) : (
                preview.fileNames[format]
              )}
            </dd>
            <dt>Folder</dt>
            <dd>
              <select className="input select" aria-label="Folder" value={folder} onChange={(e) => setFolder(e.target.value as PublicationFolder)}>
                <option value="app">{preview.folders.app}</option>
                <option value="root">{preview.folders.root}</option>
              </select>
            </dd>
            <dt>Format</dt>
            <dd>
              <select className="input select" aria-label="Format" value={format} onChange={(e) => setFormat(e.target.value as PublicationFormat)}>
                <option value="markdown">Markdown file (.md)</option>
                {preview.canConvertMarkdown && <option value="doc">Google Doc (converted by Google)</option>}
              </select>
            </dd>
            <dt>Size</dt>
            <dd>{size(preview.bytes)}</dd>
          </dl>
          <div className="small muted">
            The file is private to your Drive unless you share it. The extension can see only the files it creates.
            {preview.publishedBefore > 0 && ` This report was published ${preview.publishedBefore} time(s) before; this makes another copy.`}
          </div>
          <div className="row end">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPreview(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={publish}>
              Publish
            </Button>
          </div>
        </div>
      ) : (
        <div className="row end">
          <Button size="sm" disabled={busy || pending} title={pending ? 'Check the earlier upload first.' : undefined} onClick={start}>
            {busy ? 'Working…' : 'Publish to Google Drive…'}
          </Button>
        </div>
      )}
    </div>
  );
}
