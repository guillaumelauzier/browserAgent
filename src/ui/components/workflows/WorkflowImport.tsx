import { useState } from 'react';
import { request } from '../../api/client';
import { Button, Card, TextArea } from '../primitives';
import { errText } from '../research/labels';
import { EXAMPLE_WORKFLOW, validationErrors } from './labels';

/** Publish a definition pasted as JSON (M5 phase 5.2/5.3): every validation problem is shown with its path. */
export function WorkflowImport({ onPublished }: { onPublished: (workflowId: string) => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<{ path: string; message: string }[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const publish = async () => {
    setError(null);
    setProblems([]);
    setNote(null);
    let definition: unknown;
    try {
      definition = JSON.parse(text);
    } catch (e) {
      setError(`Not valid JSON: ${errText(e)}`);
      return;
    }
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
        <Button size="sm" variant="ghost" onClick={() => setText(JSON.stringify(EXAMPLE_WORKFLOW, null, 2))}>
          Load example
        </Button>
      }
    >
      <div className="stack">
        <TextArea aria-label="Workflow definition (JSON)" rows={8} className="mono small" value={text} onChange={(e) => setText(e.target.value)} placeholder='{ "id": "my-flow", "version": 1, … }' />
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
          <Button variant="primary" size="sm" disabled={busy || !text.trim()} onClick={() => void publish()}>
            Publish
          </Button>
        </div>
      </div>
    </Card>
  );
}
