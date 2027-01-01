import { useState } from 'react';
import { previewReply } from '../../../research/loop/replyImport';
import type { LoopProjectView } from '../../../research/loop/types';
import type { UiRequest } from '../../../shared/types/messages';
import { EXACT_LIMITS } from '../../../research/loop/exactExtract';
import { Button, TextArea } from '../primitives';

/** Draft text stays in this component until the owner approves the displayed mapping. */
export function ReplyImportCard({ view, busy, act }: {
  view: LoopProjectView; busy: boolean; act: (req: UiRequest) => Promise<void>;
}) {
  const [reply, setReply] = useState('');
  const [individual, setIndividual] = useState(false);
  const [drafts, setDrafts] = useState<Map<string, string>>(() => new Map());
  const [review, setReview] = useState<ReturnType<typeof previewReply>>();
  const [reviewed, setReviewed] = useState<{ updatedAt: number; revision: number }>();
  const revision = view.importPoolRevision;
  const stale = reviewed !== undefined && (reviewed.updatedAt !== view.project.updatedAt || reviewed.revision !== revision);
  if (revision === undefined || !view.exactRoster) return null;
  const n = { perplexity: 0, gemini: 0 };
  const roster = view.exactRoster.map(r => ({ ...r, ordinal: ++n[r.provider] }));
  const enabled = roster.filter(r => r.usable);
  const required = enabled.filter(r => r.required !== false);
  const filled = required.filter(r => drafts.get(r.id)?.trim()).length;
  // Encode only the approved roster IDs and the original field values. JSON
  // preserves indentation and nested fences without any delimiter guessing.
  const candidate = individual ? JSON.stringify({
    assignments: enabled.filter(r => drafts.get(r.id)?.trim()).map(r => ({ researcher_id: r.id, prompt: drafts.get(r.id) ?? '' })),
  }) : reply;
  return (
    <details open className="confirm-box" data-testid="loop-import-reply">
      <summary>Import coordinator reply</summary>
      <p>Paste only the latest finished assistant answer containing the research assignments. Do not paste the conversation history or master instructions. Check that none of the prompts have already been sent.</p>
      <label><input type="checkbox" checked={individual} disabled={busy}
        onChange={e => { setIndividual(e.target.checked); setReview(undefined); }} /> Paste one prompt per researcher</label>
      {individual ? <>
        <p>Copy each prompt into its matching field. Omit the outer code fences and researcher headings. Check each destination before approval.</p>
        {enabled.map(r => <label key={r.id} className="stack">
          {r.label} ({r.id}){r.required === false && ' · optional'}
          <TextArea rows={4} style={{ width: '100%' }} spellCheck={false} autoComplete="off"
            disabled={busy} value={drafts.get(r.id) ?? ''} onChange={e => {
              setDrafts(new Map(drafts).set(r.id, e.target.value));
              setReview(undefined);
            }} />
        </label>)}
        <p role="status">{filled} of {required.length} required prompts entered</p>
        {roster.some(r => (drafts.get(r.id)?.length ?? 0) > EXACT_LIMITS.maxPromptChars) &&
          <p role="alert">A prompt exceeds the character limit. No text has been shortened.</p>}
      </> : <>
        <p>Include the researcher headings and code fences, or the complete JSON assignment list. Use the individual fields if the copied answer cannot be parsed.</p>
        <TextArea aria-label="Coordinator reply" rows={7} style={{ width: '100%' }} spellCheck={false} autoComplete="off"
          disabled={busy} value={reply} onChange={e => { setReply(e.target.value); setReview(undefined); }} />
      </>}
      <Button size="sm" disabled={busy || (individual ? filled !== required.length : !reply.trim())}
        onClick={() => { setReviewed({ updatedAt: view.project.updatedAt, revision }); setReview(previewReply(candidate, roster, view.project.orchestration?.registryProjectId)); }}>Preview assignments</Button>
      {review?.error && <p role="alert">{review.error} Nothing was sent. Try the individual prompt fields.</p>}
      {review?.prompts && <>
        <p role="status">{review.prompts.length} assignments matched. Nothing has been sent yet.</p>
        {stale && <p role="alert">The loop changed since preview. Preview assignments again; your pasted text is preserved.</p>}
        <p>Review the destinations and prompts. Approval starts one sequential wave after session and Drive checks. No message goes to ChatGPT.</p>
        {review.prompts.map(x => <details key={x.researcherId}>
          <summary>{roster.find(r => r.id === x.researcherId)?.label} ({x.researcherId}) · {x.text.length} characters</summary>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{x.text}</pre>
        </details>)}
        <Button size="sm" variant="primary" disabled={busy || stale} onClick={() => void act({
          type: 'loopImportReply', id: view.project.id,
          input: { reply: candidate, expectedUpdatedAt: view.project.updatedAt, registryRevision: revision },
        })}>Approve and launch {review.prompts.length} prompts</Button>
      </>}
    </details>
  );
}
