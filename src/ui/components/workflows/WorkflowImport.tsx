import { useState } from 'react';
import { request } from '../../api/client';
import { Button, Card, Select } from '../primitives';
import { errText } from '../research/labels';
import { validationErrors } from './labels';
import { WORKFLOW_EXAMPLES } from '../../../workflows/examples';
import { useBackground } from '../../hooks/useBackground';
import { editorFor, type EditorState } from '../../../workflows/form';
import { WorkflowEditor } from './WorkflowEditor';
import { isResearchConfig } from '../../../research/loop/poolLaunch';
import { PoolLaunchCard } from '../loop/PoolLaunchCard';

/**
 * Write and publish a definition (M5 phase 5.2/5.3) in a form or as JSON: every validation problem is
 * shown with its path. The editor can also be filled from a built-in example or from a finished agent
 * task ("Save as workflow"): both open in the form; nothing is published until the person presses Publish.
 */
export function WorkflowImport({ onPublished }: { onPublished: (workflowId: string) => void }) {
  const { tasks } = useBackground();
  // Finished tasks that recorded at least one repeatable action.
  const savable = tasks.filter((t) => (t.status === 'completed' || t.status === 'failed' || t.status === 'stopped' || t.status === 'safety_violation') && t.log.some((e) => e.recorded));
  const [editor, setEditor] = useState<EditorState>(() => editorFor(undefined));
  const [draftNotes, setDraftNotes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<{ path: string; message: string }[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const researchConfig = !editor.textError && isResearchConfig(editor.draft);

  const loadExample = (i: string) => {
    const ex = WORKFLOW_EXAMPLES[Number(i)];
    if (!ex) return;
    setEditor(editorFor(ex.definition));
    setDraftNotes([]);
    setNote(null);
    setProblems([]);
    setError(null);
  };

  const draftFrom = async (taskId: string) => {
    if (!taskId) return;
    setError(null);
    setProblems([]);
    setNote(null);
    setBusy(true);
    try {
      const d = await request({ type: 'wfDraftFromTask', taskId });
      setEditor(editorFor(d.definition));
      setDraftNotes(d.notes);
      setProblems(d.problems);
    } catch (e) {
      setError(errText(e));
      setDraftNotes([]);
    } finally {
      setBusy(false);
    }
  };

  const publish = async () => {
    setError(null);
    setProblems([]);
    setNote(null);
    // The JSON tab's text must parse; the form always holds a definition object.
    if (editor.mode === 'json' && editor.textError) {
      setError(editor.textError);
      return;
    }
    if (isResearchConfig(editor.draft)) return;
    const definition: unknown = editor.draft;
    setBusy(true);
    try {
      const r = await request({ type: 'wfPublish', definition });
      setNote(r.unchanged ? `Version ${r.version} of ${r.workflowId} is already published with this content.` : `Published ${r.workflowId} version ${r.version}.`);
      onPublished(r.workflowId);
    } catch (e) {
      setError(errText(e));
      setProblems(validationErrors(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      title="Publish a workflow"
      actions={
        <Button size="sm" variant="ghost" onClick={() => loadExample('0')}>
          Load example
        </Button>
      }
    >
      <div className="stack">
        <div className="row">
          <Select aria-label="Load a built-in example" value="" onChange={(e) => loadExample(e.target.value)}>
            <option value="">Examples…</option>
            {WORKFLOW_EXAMPLES.map((ex, i) => (
              <option key={ex.definition.id} value={String(i)}>
                {ex.label}
              </option>
            ))}
          </Select>
          <Select aria-label="Save a finished task as a workflow" value="" disabled={busy || savable.length === 0} onChange={(e) => void draftFrom(e.target.value)}>
            <option value="">{savable.length ? 'Save a task as a workflow…' : 'No finished tasks to save'}</option>
            {savable.map((t) => (
              <option key={t.id} value={t.id}>
                {t.instruction.length > 60 ? `${t.instruction.slice(0, 59)}…` : t.instruction}
              </option>
            ))}
          </Select>
        </div>
        {draftNotes.length > 0 && (
          <ul className="small muted" data-testid="wf-draft-notes">
            <li>
              <strong>Draft, not published.</strong> Review and edit it below, then press Publish.
            </li>
            {draftNotes.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        )}
        <WorkflowEditor state={editor} onState={setEditor} />
        {researchConfig ? <PoolLaunchCard proposal={editor.draft} /> : <>
        <div className="muted small">A published version never changes. To change a workflow, raise its version and publish again.</div>
        {error && <div className="small result-error" data-testid="wf-publish-error">{error}</div>}
        {problems.length > 0 && (
          <ul className="small result-error" data-testid="wf-publish-problems">
            {problems.map((p, i) => (
              <li key={i}>
                <span className="mono">{p.path || '(root)'}</span>: {p.message}
              </li>
            ))}
          </ul>
        )}
        {note && <div className="small">{note}</div>}
        <div className="row end">
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void publish()}>
            Publish
          </Button>
        </div>
        </>}
      </div>
    </Card>
  );
}
