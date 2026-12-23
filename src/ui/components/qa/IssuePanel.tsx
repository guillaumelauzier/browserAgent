import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { GITHUB_API } from '../../../integrations/github/GitHubClient';
import { MAX_EVIDENCE } from '../../../qa/issues/draft';
import type { IssueCheck, IssuePreview, IssueState, PostLink } from '../../../qa/issues/IssuePublisher';
import { offers, type IssueMatch, type Offer } from '../../../qa/issues/matching';
import { OUTCOME_LABELS } from '../../../qa/retest/outcome';
import { timeText, type FindingView } from '../../../qa/report/view';
import { hostPermissions } from '../../../security/permissions/HostPermissionManager';
import { request } from '../../api/client';
import { Badge, Button, Field, Input } from '../primitives';
import { errText } from '../research/labels';

const E2E = import.meta.env.MODE === 'e2e';
/** Must run synchronously inside a click. */
const requestGitHub = (): Promise<boolean> => (E2E ? Promise.resolve(true) : hostPermissions().request(GITHUB_API));

const KIND: Record<IssueMatch['kind'], string> = {
  saved: 'Linked',
  own: 'Same finding',
  hint: 'Has the finding ID, but not written by you as an issue. Check it',
  similar: 'Similar words only',
};
const offerText = (o: Offer): string => (o.action === 'create' ? 'Preview a new issue' : o.action === 'comment' ? `Preview a comment on #${o.issue}` : `Preview a new issue that refers to #${o.issue}`);

const IssueAnchor = ({ url, children }: { url: string; children: ReactNode }) => (
  <a href={url} target="_blank" rel="noopener noreferrer">
    {children}
  </a>
);

function Setup({ runId, fingerprint, state, onSaved }: { runId: string; fingerprint: string; state: IssueState; onSaved: (message: string) => void }) {
  const [repository, setRepository] = useState(state.target?.repository ?? '');
  const [labels, setLabels] = useState(state.target?.labels.join(', ') ?? '');
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);

  const save = (work: () => Promise<unknown>, message: string) => {
    setError(null);
    work().then(
      () => onSaved(message),
      (e: unknown) => setError(errText(e)),
    );
  };
  return (
    <details className="target-box" open={!state.hasToken || !state.target}>
      <summary>Repository and token</summary>
      <div className="stack">
        <form
          className="stack"
          aria-label="GitHub repository"
          onSubmit={(e) => {
            e.preventDefault();
            save(() => request({ type: 'qaIssueSetRepository', runId, fingerprint, repository, labels: labels.split(',') }), 'Repository saved.');
          }}
        >
          <Field label="Repository" hint={`owner/name. Used for all findings of this project (${state.projectKey.slice(0, 9)}…).`}>
            <Input value={repository} maxLength={140} autoComplete="off" onChange={(e) => setRepository(e.target.value)} />
          </Field>
          <Field label="Labels" hint="Separated by commas. Only labels that the repository has are used.">
            <Input value={labels} maxLength={600} onChange={(e) => setLabels(e.target.value)} />
          </Field>
          <div className="row">
            <Button type="submit" size="sm">
              Save repository
            </Button>
          </div>
        </form>
        <form
          className="stack"
          aria-label="GitHub token"
          onSubmit={(e) => {
            e.preventDefault();
            save(() => request({ type: 'qaIssueSetToken', token }), 'Token saved.');
            setToken('');
          }}
        >
          <Field label="GitHub token" hint="A fine-grained token for this repository only, with Issues: Read and write. It stays in this browser and is not shown again.">
            <Input type="password" value={token} autoComplete="off" placeholder={state.hasToken ? 'Saved' : ''} onChange={(e) => setToken(e.target.value)} />
          </Field>
          <div className="row">
            <Button type="submit" size="sm" disabled={!token.trim()}>
              Save token
            </Button>
            {state.hasToken && (
              <Button size="sm" variant="ghost" onClick={() => save(() => request({ type: 'qaIssueSetToken', token: '' }), 'Token removed.')}>
                Remove token
              </Button>
            )}
          </div>
        </form>
        {error && (
          <div className="error-text" role="alert">
            {error}
          </div>
        )}
      </div>
    </details>
  );
}

function PreviewBox({ p, busy, onApprove, onCancel }: { p: IssuePreview; busy: boolean; onApprove: () => void; onCancel: () => void }) {
  const { visibility, fullName } = p.repository;
  return (
    <section className="stack" aria-label="Post preview" data-testid="qa-issue-preview">
      {visibility !== 'private' && (
        <div className="banner banner-warning">
          {visibility === 'public' ? 'This repository is public. Anyone on the internet can read the post.' : 'This repository is internal. Everyone in the organization can read the post.'}
        </div>
      )}
      <div>
        Action: {p.action === 'comment' ? 'comment on' : p.action === 'regression' ? 'new issue that refers to' : 'new issue'}
        {p.issue && ` #${p.issue.number} (${p.issue.state}): ${p.issue.title}`}
      </div>
      <div>
        Repository: {fullName} <Badge tone={visibility === 'public' ? 'warning' : 'neutral'}>{visibility}</Badge>
      </div>
      <div>Posted as: {p.account}</div>
      {p.title !== undefined && <div>Title: {p.title}</div>}
      {p.action !== 'comment' && <div>Labels: {p.labels.join(', ') || 'None'}</div>}
      {p.missingLabels.length > 0 && <div>Not in the repository, so left out: {p.missingLabels.join(', ')}</div>}
      <pre className="text-out" tabIndex={0} role="region" aria-label="Exact text">
        {p.body}
      </pre>
      <div>Private data was removed automatically. Names of people or companies can remain, so read the text first. Valid until {timeText(p.expiresAt)}.</div>
      <div className="row">
        <Button size="sm" variant="primary" disabled={busy} onClick={onApprove}>
          Approve and post
        </Button>
        <Button size="sm" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

/** The GitHub issue of one finding (#356): text to copy, or search, preview, approve and post. */
export function IssuePanel({ runId, f }: { runId: string; f: FindingView }) {
  const { fingerprint } = f;
  const [state, setState] = useState<IssueState | null>(null);
  const [evidence, setEvidence] = useState<string[]>([]);
  const [text, setText] = useState<string | null>(null);
  const [check, setCheck] = useState<IssueCheck | null>(null);
  const [notSame, setNotSame] = useState<number[]>([]);
  const [preview, setPreview] = useState<IssuePreview | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Set at once, unlike state: a second click in the same frame does nothing. */
  const running = useRef(false);

  const load = useCallback(() => request({ type: 'qaIssueState', runId, fingerprint }).then(setState), [runId, fingerprint]);
  useEffect(() => {
    load().catch((e: unknown) => setError(errText(e)));
  }, [load]);

  const act = async (work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await work();
    } catch (e) {
      setError(errText(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  /** Anything that leads to another text makes the shown one void. */
  const toggle = <T,>(xs: T[], x: T): T[] => {
    setPreview(null);
    setText(null);
    return xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x];
  };
  const reset = async (note: string) => {
    setCheck(null);
    setPreview(null);
    setNotSame([]);
    await load();
    setMessage(note);
  };
  const posted = (link: PostLink, differs: string[]) =>
    reset(`Posted: ${link.repository} #${link.number}.${differs.length ? ` Look at it: GitHub shows something different from the preview (${differs.join(', ')}).` : ' Read back and equal to the preview.'}`);

  const search = () => {
    const granted = requestGitHub();
    void act(async () => {
      if (!(await granted)) throw new Error('Access to GitHub was declined. You can still copy the text.');
      setPreview(null);
      setNotSame([]);
      setCheck(await request({ type: 'qaIssueCheck', runId, fingerprint }));
    });
  };
  const approve = () =>
    act(async () => {
      const p = preview!;
      // The preview stays until the end, so a second click does not hit something that moved under the pointer.
      const r = await request({ type: 'qaIssuePublish', previewId: p.id, digest: p.digest }).finally(async () => {
        await load();
        setPreview(null);
        setCheck(null);
      });
      if (r.status === 'posted') await posted(r.link, r.differs);
    });
  const reconcile = () => {
    const granted = requestGitHub();
    void act(async () => {
      await granted;
      const r = await request({ type: 'qaIssueReconcile', fingerprint });
      if (r.status === 'posted') await posted(r.link, r.differs);
      else if (r.status === 'absent') await reset('The post did not arrive. You can start again.');
      else setMessage(r.message);
    });
  };

  const texts = f.occurrences.flatMap((o) => o.evidence.filter((e) => !e.image));
  const images = f.occurrences.some((o) => o.evidence.some((e) => e.image));
  const found = check ? [...check.confirmed, ...check.hints, ...check.similar] : [];
  const possible = check ? offers(check, notSame) : [];

  return (
    <div className="stack" role="group" aria-label={`GitHub issue for ${f.title}`}>
      {state?.link && (
        <div>
          Linked: <IssueAnchor url={state.link.url}>{`${state.link.repository} #${state.link.number}`}</IssueAnchor>{' '}
          <Button size="sm" variant="ghost" disabled={busy || !!state.hold} onClick={() => void act(async () => (await request({ type: 'qaIssueUnlink', fingerprint }), await reset('Link removed. The issue itself is unchanged.')))}>
            Remove link
          </Button>
        </div>
      )}
      {state?.hold && (
        <div className="banner banner-warning" data-testid="qa-issue-hold">
          <div className="stack">
            It is not known whether the post to {state.hold.repository} of {timeText(state.hold.at)} arrived. Nothing else is posted for this finding until that is clear.
            <div className="row">
              <Button size="sm" disabled={busy} onClick={reconcile}>
                Check what happened
              </Button>
            </div>
          </div>
        </div>
      )}
      {texts.length > 0 && (
        <fieldset className="target-box">
          <legend>Evidence to include (none unless ticked, at most {MAX_EVIDENCE})</legend>
          {texts.map((e) => (
            <label key={e.ref} className="row">
              <input type="checkbox" checked={evidence.includes(e.ref)} disabled={busy} onChange={() => setEvidence(toggle(evidence, e.ref))} />
              <span>{e.text}</span>
            </label>
          ))}
        </fieldset>
      )}
      {images && <div className="muted">Images are never sent.</div>}
      <div className="row">
        <Button size="sm" disabled={busy} onClick={() => void act(async () => setText(await request({ type: 'qaIssueMarkdown', runId, fingerprint, evidence })))}>
          Show as text
        </Button>
        {state?.publishable && !state.hold && (
          <Button size="sm" disabled={busy || !state.hasToken || !state.target} onClick={search}>
            Search GitHub
          </Button>
        )}
      </div>
      {state && !state.publishable && <div>Only confirmed and intermittent findings can be posted. The text says that this one is not confirmed.</div>}
      {text !== null && (
        <>
          <pre className="text-out" tabIndex={0} role="region" aria-label="Issue as text">
            {text}
          </pre>
          <div className="row">
            <Button size="sm" onClick={() => void act(async () => (await navigator.clipboard.writeText(text), setMessage('Copied.')))}>
              Copy
            </Button>
          </div>
        </>
      )}
      {state?.publishable && <Setup runId={runId} fingerprint={fingerprint} state={state} onSaved={(m) => void reset(m)} />}
      {check && (
        <div className="stack" data-testid="qa-issue-matches">
          <div>
            {check.repository.fullName}, as {check.account}. {found.length ? 'Existing issues:' : 'No matching issue found.'}
          </div>
          {check.problem !== undefined && <div className="banner banner-warning">A duplicate cannot be ruled out, so nothing can be posted. {check.problem}</div>}
          {found.length > 0 && (
            <ul>
              {found.map((m) => (
                <li key={m.number}>
                  <IssueAnchor url={m.url}>#{m.number}</IssueAnchor> {m.title} <Badge>{m.state}</Badge> {KIND[m.kind]}. By {m.author}.
                  <div className="row">
                    {m.kind !== 'saved' && !state?.hold && (
                      <Button size="sm" disabled={busy} aria-label={`Link issue ${m.number}`} onClick={() => void act(async () => (await request({ type: 'qaIssueLink', runId, fingerprint, number: m.number }), await reset(`Linked to #${m.number}. Nothing was posted.`)))}>
                        Link
                      </Button>
                    )}
                    {m.kind === 'hint' && (
                      <label>
                        <input type="checkbox" checked={notSame.includes(m.number)} disabled={busy} onChange={() => setNotSame(toggle(notSame, m.number))} /> #{m.number} is not the same problem
                      </label>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div className="row">
            {possible.map((o) => (
              <Button key={`${o.action}${o.issue ?? ''}`} size="sm" disabled={busy} onClick={() => void act(async () => setPreview(await request({ type: 'qaIssuePreview', input: { runId, fingerprint, ...o, evidence, notSame } })))}>
                {offerText(o)}
              </Button>
            ))}
            {state?.retest && state.link && check.problem === undefined && (
              <Button size="sm" disabled={busy} onClick={() => void act(async () => setPreview(await request({ type: 'qaIssuePreview', input: { runId, fingerprint, action: 'comment', issue: state.link!.number, retest: state.retest!.id, evidence: [], notSame } })))}>
                Preview the retest result on #{state.link.number} ({OUTCOME_LABELS[state.retest.outcome]})
              </Button>
            )}
          </div>
        </div>
      )}
      {preview && <PreviewBox p={preview} busy={busy} onApprove={() => void approve()} onCancel={() => setPreview(null)} />}
      <div role="status">{busy ? 'Working…' : message}</div>
      {error && (
        <div className="error-text" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
