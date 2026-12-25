import { useCallback, useEffect, useState } from 'react';
import type { PictureFacts, PictureList, PictureView } from '../../../qa/visual/PictureReview';
import { timeText } from '../../../qa/report/view';
import { request } from '../../api/client';
import { Badge, Button, Card } from '../primitives';
import { errText } from '../research/labels';
import { useAction } from './RetestPanel';

const about = (p: PictureFacts) => `${p.project}: ${p.environment}, version ${p.version}, ${p.state}. ${p.setting}. ${timeText(p.at)}`;

function Picture({ title, image, alt }: { title: string; image: string; alt: string }) {
  return (
    <figure className="log-look">
      <figcaption className="small">{title}</figcaption>
      <a href={image} download="picture.png" aria-label={`Save: ${alt}`}><img src={image} alt={alt} /></a>
    </figure>
  );
}

/** Pictures of the visual checks (#350): compare a new one with the approved one, then approve or discard it. */
export function PicturesPanel() {
  const [list, setList] = useState<PictureList | null>(null);
  const [open, setOpen] = useState<(PictureView & { waiting: boolean }) | null>(null);
  const [failed, setFailed] = useState('');
  const { act, busy, note } = useAction();
  const load = useCallback(async () => setList(await request({ type: 'qaPictureList' })), []);
  useEffect(() => void load().catch((e: unknown) => setFailed(errText(e))), [load]);

  const look = (p: PictureFacts, waiting: boolean) => act(async () => setOpen({ ...(await request({ type: 'qaPictureShow', id: p.id, digest: p.digest })), waiting }));
  const after = async (text: string) => {
    setOpen(null);
    await load();
    return text;
  };
  const approve = (v: PictureView) => act(async () => {
    const { removed } = await request({ type: 'qaPictureApprove', id: v.picture.id, digest: v.picture.digest, replaces: v.replaces });
    return after(`Approved. Later runs compare with this picture.${removed ? ` ${removed} old approved pictures were removed to stay within the limit.` : ''}`);
  });
  const drop = (v: PictureView & { waiting: boolean }) => {
    if (!v.waiting && !confirm('Delete this approved picture? Later runs have nothing to compare this page with.')) return;
    void act(async () => {
      await request({ type: v.waiting ? 'qaPictureDiscard' : 'qaPictureRemove', id: v.picture.id });
      return after(v.waiting ? 'Discarded. The approved picture was not changed.' : 'Deleted.');
    });
  };
  const clear = () => {
    if (!confirm('Delete all pictures, the approved ones too? This cannot be undone.')) return;
    void act(async () => {
      await request({ type: 'qaPictureClear' });
      return after('All pictures deleted.');
    });
  };

  if (failed) return <Card title="Pictures"><div className="error-text" role="alert">{failed}</div></Card>;
  // Nothing to show until an audit has taken pictures.
  if (!list) return null;
  const rows = (items: PictureFacts[], waiting: boolean) => (
    <ul className="task-list" aria-label={waiting ? 'Pictures that wait for your decision' : 'Approved pictures'}>
      {items.map((p) => {
        const shown = open?.picture.id === p.id && open.picture.digest === p.digest;
        return (
          <li key={p.id} data-testid={waiting ? 'picture-waiting' : 'picture-approved'}>
            <div className="task-row">
              <button type="button" className="task-row-main" aria-expanded={shown} disabled={busy} onClick={() => (shown ? setOpen(null) : void look(p, waiting))}>
                <span style={{ overflowWrap: 'anywhere' }}>{p.page}</span>
                <span className="muted small">{about(p)}</span>
              </button>
            </div>
            {shown && (
              <div className="stack small" data-testid="picture-view">
                {open.reference && <Picture title={`Approved: version ${open.reference.version}, ${timeText(open.reference.at)}`} image={open.reference.image} alt={`Approved picture of ${p.page}`} />}
                {waiting && !open.reference && <div>There is no approved picture of this page in this setting yet.</div>}
                <Picture title={waiting ? 'New' : 'Approved'} image={open.image} alt={`${waiting ? 'New' : 'Approved'} picture of ${p.page}`} />
                {open.hidden.length > 0 && <div className="muted">Black areas: {open.hidden.join(', ')}.</div>}
                <div className="row wrap">
                  {waiting && <Button size="sm" variant="primary" disabled={busy} onClick={() => void approve(open)}>{open.replaces ? 'Replace the approved picture' : 'Approve this picture'}</Button>}
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => drop(open)}>{waiting ? 'Discard' : 'Delete'}</Button>
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
  const none = !list.waiting.length && !list.approved.length;
  return (
    <Card title="Pictures">
      <div className="stack" data-testid="qa-pictures">
        {none && <div className="small muted">No pictures. A full UX audit takes them when you turn them on in Workflows, Run a check.</div>}
        {list.waiting.length > 0 && (
          <>
            <div className="small"><Badge tone="warning">{list.waiting.length} to decide</Badge> A run never changes an approved picture. Only you do, here.</div>
            {rows(list.waiting, true)}
          </>
        )}
        {list.approved.length > 0 && (
          <details>
            <summary>Approved ({list.approved.length})</summary>
            {rows(list.approved, false)}
          </details>
        )}
        <div className="small">{note}</div>
        {!none && (
          <>
            <div className="muted small">Kept on this device: approved pictures for 180 days, at most 100. New ones for 7 days, at most 20.</div>
            <div className="row"><Button size="sm" variant="ghost" disabled={busy} onClick={clear}>Delete all pictures</Button></div>
          </>
        )}
      </div>
    </Card>
  );
}
