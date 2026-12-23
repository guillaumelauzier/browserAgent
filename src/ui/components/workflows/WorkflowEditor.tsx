import { useMemo, useState } from 'react';
import { validateWorkflowDefinition } from '../../../workflows/schema';
import { editDraft, editText, switchMode, type EditorMode, type EditorState, type Json } from '../../../workflows/form';
import { TextArea } from '../primitives';
import { WorkflowForm } from './WorkflowForm';
import { isResearchConfig } from '../../../research/loop/poolLaunch';

const TABS: readonly [EditorMode, string][] = [
  ['form', 'Form'],
  ['json', 'JSON'],
];

/**
 * The definition editor of the Workflows page (M5 phase 5.3, issue #4): a Form
 * tab and a JSON tab over the same definition. Problems are listed as you
 * edit, from `validateWorkflowDefinition`, the same check Publish runs in the
 * background (it runs again there; nothing here can publish).
 */
export function WorkflowEditor({ state, onState }: { state: EditorState; onState: (fn: (s: EditorState) => EditorState) => void }) {
  const [said, setSaid] = useState('');
  const researchConfig = isResearchConfig(state.draft);
  const problems = useMemo(() => {
    if (researchConfig) return [];
    const v = validateWorkflowDefinition(state.draft);
    return v.ok ? [] : v.errors;
  }, [state.draft, researchConfig]);
  const onDraft = (fn: (d: Json) => Json) => onState((s) => editDraft(s, fn(s.draft)));
  const tabId = (m: EditorMode) => `wf-editor-tab-${m}`;

  return (
    <div className="stack">
      <div className="segmented" role="tablist" aria-label="Edit the workflow as">
        {TABS.map(([m, label]) => (
          <button
            key={m}
            type="button"
            role="tab"
            id={tabId(m)}
            aria-selected={state.mode === m}
            aria-controls="wf-editor-panel"
            tabIndex={state.mode === m ? 0 : -1}
            className={state.mode === m ? 'active' : ''}
            onClick={() => onState((s) => switchMode(s, m))}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
              e.preventDefault();
              const next = m === 'form' ? 'json' : 'form';
              onState((s) => switchMode(s, next));
              setTimeout(() => document.getElementById(tabId(next))?.focus(), 0);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div id="wf-editor-panel" role="tabpanel" aria-labelledby={tabId(state.mode)}>
        {state.mode === 'form' ? (
          researchConfig ? <div className="small">Research configuration. Switch to JSON to edit it.</div> : <WorkflowForm def={state.draft} problems={problems} onChange={onDraft} announce={setSaid} />
        ) : (
          <TextArea
            aria-label="Workflow definition (JSON)"
            rows={14}
            className="mono small"
            value={state.text}
            onChange={(e) => {
              const text = e.target.value;
              onState((s) => editText(s, text));
            }}
            placeholder='{ "id": "my-flow", "version": 1, … }'
            spellCheck={false}
          />
        )}
      </div>
      {state.textError && (
        <div className="small result-error" role="alert" data-testid="wf-json-error">
          {state.textError}
        </div>
      )}
      <div className="small" role="status" aria-live="polite" data-testid="wf-form-status">
        {state.textError ? 'The JSON text does not parse; the problems below are for the last text that did.' : researchConfig ? 'Research configuration detected; review the launch below.' : problems.length ? `${problems.length} problem${problems.length === 1 ? '' : 's'} to fix before publishing.` : 'No problems found. Publish checks it again.'}
      </div>
      {problems.length > 0 && (
        <ul className="small result-error" data-testid="wf-form-problems">
          {problems.map((p, i) => (
            <li key={i}>
              <span className="mono">{p.path || '(root)'}</span>: {p.message}
            </li>
          ))}
        </ul>
      )}
      <div className="sr-only" aria-live="polite" data-testid="wf-form-announce">
        {said}
      </div>
    </div>
  );
}
