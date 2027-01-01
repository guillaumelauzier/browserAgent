import { useState } from 'react';
import type { DraftView } from '../../../candidate/draft';
import type { CandidateView, DraftPreview } from '../../../candidate/service';
import { DRAFT_LANGUAGES, type DraftInput, type DraftKind, type DraftLanguage } from '../../../candidate/types';
import { request } from '../../api/client';
import { ConfirmedExportButton } from '../ExportWarning';
import { Badge, Button, Card, Field, Input, Select, TextArea } from '../primitives';
import { changeText, errText, factLabel, FILE_LABEL, ISSUE_TEXT, KIND_LABEL, LANGUAGE_LABEL, questionText, saveFile, type Run } from './labels';

const EMPTY: DraftInput = { kind: 'cv', language: 'en', role: '', employer: '', listing: '', exclude: [], attachmentIds: [] };

/** The document, with each claim marked by the fact it states and unsupported claims shown as missing. */
function DraftBody({ draft, language, view }: { draft: DraftView; language: DraftLanguage; view: CandidateView }) {
  const fact = (id: string) => view.facts.find((f) => f.id === id);
  return (
    <div className="candidate-draft stack" data-testid="candidate-draft-text">
      {draft.lines.map((l, i) => {
        if (l.role === 'missing') return <div key={i} className="result-error small">[Missing: {ISSUE_TEXT[l.code]}]</div>;
        if (l.role === 'heading') return <strong key={i} lang={language}>{l.text}</strong>;
        if (l.role !== 'claim') return <div key={i} className="muted" lang={language}>{l.text}</div>;
        const f = fact(l.factId);
        return (
          <div key={i} lang={language} data-testid="candidate-claim">
            {l.text} {f && <Badge title={`Stated by a fact you verified, effective ${f.effectiveDate}`}>{KIND_LABEL[f.kind]} fact</Badge>}
          </div>
        );
      })}
      {draft.issues.filter((i) => i.attachmentId).map((i) => (
        <div key={i.attachmentId} className="result-error small">{ISSUE_TEXT[i.code]}</div>
      ))}
    </div>
  );
}

export function DraftCard({ view, run, job }: { view: CandidateView; run: Run; job?: Partial<DraftInput> }) {
  const profileId = view.profile.id;
  const [input, setInput] = useState<DraftInput>({ ...EMPTY, ...job });
  const [preview, setPreview] = useState<DraftPreview | null>(null);
  const [error, setError] = useState('');
  const load = (next: DraftInput) =>
    void request({ type: 'candidateDraftPreview', profileId, input: next })
      .then((p) => {
        setPreview(p);
        setError('');
      })
      .catch((e: unknown) => {
        setPreview(null);
        setError(errText(e));
      });
  /** Any change to the request invalidates what was shown. */
  const set = (patch: Partial<DraftInput>) => {
    setInput({ ...input, ...patch });
    setPreview(null);
  };
  const toggle = (id: string) => {
    const next = { ...input, exclude: input.exclude.includes(id) ? input.exclude.filter((x) => x !== id) : [...input.exclude, id] };
    setInput(next);
    load(next);
  };
  const text = (id: string) => factLabel(view.facts.find((f) => f.id === id));
  return (
    <Card title="New draft">
      <Field label="Document">
        <Select value={input.kind} onChange={(e) => set({ kind: e.target.value as DraftKind })}>
          <option value="cv">CV for this job</option>
          <option value="cover_letter">Cover letter</option>
        </Select>
      </Field>
      <Field label="Draft language">
        <Select value={input.language} onChange={(e) => set({ language: e.target.value as DraftLanguage })}>
          {DRAFT_LANGUAGES.map((l) => (
            <option key={l} value={l}>
              {LANGUAGE_LABEL[l]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Role">
        <Input value={input.role} onChange={(e) => set({ role: e.target.value })} />
      </Field>
      <Field label="Employer">
        <Input value={input.employer} onChange={(e) => set({ employer: e.target.value })} />
      </Field>
      <Field label="Job listing (optional)" hint="Used only to order your facts and to ask questions. It is not saved and never changes a fact or a permission.">
        <TextArea rows={4} value={input.listing} onChange={(e) => set({ listing: e.target.value })} />
      </Field>
      {view.attachments.filter((a) => a.status === 'current').map((a) => (
        <label key={a.id} className="check-inline">
          <input type="checkbox" checked={input.attachmentIds.includes(a.id)} onChange={(e) => set({ attachmentIds: e.target.checked ? [...input.attachmentIds, a.id] : input.attachmentIds.filter((x) => x !== a.id) })} />
          Goes with {FILE_LABEL[a.kind]}: {a.name}, version {a.version}
        </label>
      ))}
      <Button variant="primary" onClick={() => load(input)}>
        Preview draft
      </Button>
      {error && <div className="result-error small" role="alert">{error}</div>}
      {preview && (
        <div className="stack" data-testid="candidate-draft-preview">
          <DraftBody draft={preview} language={input.language} view={view} />
          {preview.questions.length > 0 && (
            <>
              <strong>Questions for you</strong>
              <ul className="small" data-testid="candidate-questions">
                {preview.questions.map((q, i) => (
                  <li key={i}>{questionText(q, text)}</li>
                ))}
              </ul>
            </>
          )}
          <strong>Changes from your standard order</strong>
          <ul className="memory-list small" data-testid="candidate-changes">
            {preview.changes.map((c) => (
              <li key={c.factId} className="row between">
                <span>
                  {KIND_LABEL[c.kind]}: {text(c.factId)}. <span className="muted">{changeText(c)}</span>
                </span>
                {(c.op !== 'left_out' || c.reason === 'excluded') && (
                  <Button size="sm" variant="ghost" onClick={() => toggle(c.factId)}>
                    {c.reason === 'excluded' ? 'Put back' : 'Leave out'}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <Button
            variant="primary"
            onClick={() =>
              void run(() => request({ type: 'candidateDraftSave', profileId, input, digest: preview.digest })).then((ok) => {
                if (!ok) return;
                setPreview(null);
                setInput(EMPTY);
              })
            }
          >
            Save draft
          </Button>
        </div>
      )}
    </Card>
  );
}

export function SavedDrafts({ view, run, onEdit }: { view: CandidateView; run: Run; onEdit?: (draft: Partial<DraftInput>) => void }) {
  const profileId = view.profile.id;
  if (!view.drafts.length) return null;
  return (
    <Card title="Saved drafts">
      {view.drafts.map((d) => (
        <details key={d.id} data-testid="candidate-saved-draft">
          <summary>
            {d.kind === 'cv' ? 'CV' : 'Cover letter'}, {LANGUAGE_LABEL[d.language]}: {d.role} at {d.employer} {d.ready ? <Badge tone="success">Supported</Badge> : <Badge tone="danger">Draft again</Badge>}
          </summary>
          <div className="stack">
            <DraftBody draft={d} language={d.language} view={view} />
            {onEdit && <Button size="sm" onClick={() => onEdit({
              kind: d.kind, language: d.language, role: d.role, employer: d.employer,
              attachmentIds: d.attachments.filter((saved) => view.attachments.some((file) => file.id === saved.attachmentId && file.sha256 === saved.sha256 && file.status === 'current')).map((file) => file.attachmentId),
            })}>Rebuild as an editable draft</Button>}
            <div className="row wrap">
              <ConfirmedExportButton disabled={!d.ready} onExport={() => void run(() => request({ type: 'candidateDraftExport', profileId, id: d.id }).then((r) => saveFile(r.name, r.text, 'text/plain')))}>
                Download text
              </ConfirmedExportButton>
              <Button size="sm" variant="danger" onClick={() => void run(() => request({ type: 'candidateDraftDelete', profileId, id: d.id }))}>
                Delete draft
              </Button>
            </div>
          </div>
        </details>
      ))}
    </Card>
  );
}
