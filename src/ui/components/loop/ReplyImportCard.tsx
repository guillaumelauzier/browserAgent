import { useState } from 'react';
import { previewReply } from '../../../research/loop/replyImport';
import type { LoopProjectView } from '../../../research/loop/types';
import type { UiRequest } from '../../../shared/types/messages';
import { Button, TextArea } from '../primitives';

/** Draft text stays in this component until the owner approves the displayed mapping. */
export function ReplyImportCard({ view, busy, act }: {
  view: LoopProjectView; busy: boolean; act: (req: UiRequest) => Promise<void>;
}) {
  const [reply, setReply] = useState('');
  const [review, setReview] = useState<ReturnType<typeof previewReply>>();
  const revision = view.importPoolRevision;
  if (revision === undefined || !view.exactRoster) return null;
  const n = { perplexity: 0, gemini: 0 };
  const roster = view.exactRoster.map(r => ({ ...r, ordinal: ++n[r.provider] }));
  return (
    <details className="confirm-box" data-testid="loop-import-reply">
      <summary>Import coordinator reply</summary>
      <p>Copy the entire finished ChatGPT answer, including the researcher headings and code fences. Only use this if you haven’t sent any of these prompts.</p>
      <TextArea aria-label="Coordinator reply" rows={7} style={{ width: '100%' }} spellCheck={false}
        disabled={busy} value={reply} onChange={e => { setReply(e.target.value); setReview(undefined); }} />
      <Button size="sm" disabled={!reply.trim() || busy} onClick={() => setReview(previewReply(reply, roster))}>Preview assignments</Button>
      {review?.error && <p role="alert">{review.error}</p>}
      {review?.prompts && <>
        <p>Review all eight destinations and prompts. Approval starts one sequential wave after session and Drive checks. No message goes to ChatGPT.</p>
        {review.prompts.map(x => <details key={x.researcherId}>
          <summary>{roster.find(r => r.id === x.researcherId)?.label} ({x.researcherId}) · {x.text.length} characters</summary>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{x.text}</pre>
        </details>)}
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void act({
          type: 'loopImportReply', id: view.project.id,
          input: { reply, expectedUpdatedAt: view.project.updatedAt, registryRevision: revision },
        })}>Approve and launch 8 prompts</Button>
      </>}
    </details>
  );
}
