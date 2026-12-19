import { useEffect, useState } from 'react';
import { MEMORY_IMPORT_MAX_CHARS, MEMORY_RECORD_KINDS, type MemoryImportPreview, type MemoryRecordView } from '../../shared/types/memoryMessages';
import type { MemoryKind } from '../../storage/memory/types';
import { request } from '../api/client';
import { Badge, Button, Field, Input, Select, TextArea } from './primitives';

/**
 * Settings → Memory forms (#135): write or edit a record, and import an
 * exported file after a preview. Every write here is the user's own action;
 * new, edited and imported records are hypotheses until the user verifies them.
 */

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const tagList = (s: string) =>
  s
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

export const KIND_LABELS: Record<MemoryKind, string> = {
  fact: 'Fact or preference',
  procedure: 'Procedure (how to do something)',
  observation: 'Observation (for example a task outcome)',
};

interface Draft {
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string;
}

function DraftFields({ draft, setDraft }: { draft: Draft; setDraft: (d: Draft) => void }) {
  return (
    <>
      <Field label="Kind">
        <Select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as MemoryKind })} aria-label="Record kind">
          {MEMORY_RECORD_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_LABELS[k]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Title">
        <Input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} aria-label="Record title" maxLength={200} />
      </Field>
      <Field label="Text" hint="Do not include passwords or tokens: memory refuses credential-shaped text.">
        <TextArea rows={3} value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} aria-label="Record text" maxLength={8000} />
      </Field>
      <Field label="Tags" hint="Comma-separated.">
        <Input value={draft.tags} onChange={(e) => setDraft({ ...draft, tags: e.target.value })} aria-label="Record tags" />
      </Field>
    </>
  );
}

/** Edits kind, title, text and tags of the revision shown; any change returns the record to hypothesis. */
export function RecordEditor({ r, onDone, onCancel }: { r: MemoryRecordView; onDone: () => void; onCancel: () => void }) {
  const [draft, setDraft] = useState<Draft>({ kind: r.kind, title: r.title, content: r.content, tags: r.tags.join(', ') });
  const [error, setError] = useState('');
  const save = () =>
    void request({ type: 'memoryRevise', projectId: r.projectId, id: r.id, revision: r.revision, patch: { kind: draft.kind, title: draft.title, content: draft.content, tags: tagList(draft.tags) } })
      .then(onDone)
      .catch((e: unknown) => setError(errText(e)));
  return (
    <div className="stack" data-testid="memory-editor">
      <DraftFields draft={draft} setDraft={setDraft} />
      {r.trusted && <div className="muted small">Saving a change makes this record a hypothesis again until you verify the new text.</div>}
      <div className="row">
        <Button size="sm" variant="primary" disabled={!draft.title.trim() || !draft.content.trim()} onClick={save}>
          Save
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {error && <div className="result-error small" role="alert">{error}</div>}
    </div>
  );
}

/** Writes a new record for a project (an existing one, or a new name). Saved as a hypothesis, kept until deleted. */
export function NewRecordForm({ project, onDone, onCancel }: { project: string; onDone: (projectId: string) => void; onCancel: () => void }) {
  const [projectId, setProjectId] = useState(project);
  const [draft, setDraft] = useState<Draft>({ kind: 'fact', title: '', content: '', tags: '' });
  const [error, setError] = useState('');
  const save = () =>
    void request({ type: 'memoryCreate', record: { projectId: projectId.trim(), kind: draft.kind, title: draft.title, content: draft.content, tags: tagList(draft.tags) } })
      .then((r) => onDone(r.projectId))
      .catch((e: unknown) => setError(errText(e)));
  return (
    <div className="stack" data-testid="memory-new-record">
      <Field label="Project" hint="A site such as site:shop.example, or your own name such as project:weekly-report.">
        <Input value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label="Record project" />
      </Field>
      <DraftFields draft={draft} setDraft={setDraft} />
      <div className="muted small">Saved as a hypothesis: it is given to the model only after you verify it.</div>
      <div className="row">
        <Button size="sm" variant="primary" disabled={!projectId.trim() || !draft.title.trim() || !draft.content.trim()} onClick={save}>
          Save record
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {error && <div className="result-error small" role="alert">{error}</div>}
    </div>
  );
}

const ACTION_LABEL: Record<MemoryImportPreview['items'][number]['action'], string> = { add: 'Will import', duplicate: 'Duplicate, skipped', invalid: 'Invalid, skipped', expired: 'Expired, skipped' };

/** Import of an exported memory file: validated preview first, nothing written until the user approves. */
export function ImportPanel({ onDone }: { onDone: (message: string) => void }) {
  const [json, setJson] = useState('');
  const [preview, setPreview] = useState<MemoryImportPreview | null>(null);
  const [error, setError] = useState('');
  const reset = () => {
    setJson('');
    setPreview(null);
  };
  const choose = async (file: File | undefined) => {
    setError('');
    setPreview(null);
    if (!file) return;
    if (file.size > MEMORY_IMPORT_MAX_CHARS) return setError(`The file is larger than ${MEMORY_IMPORT_MAX_CHARS} bytes.`);
    try {
      const text = await file.text();
      const p = await request({ type: 'memoryImportPreview', json: text });
      setJson(text);
      setPreview(p);
    } catch (e) {
      setError(errText(e));
    }
  };
  const approve = () =>
    preview &&
    void request({ type: 'memoryImportApply', json, digest: preview.digest })
      .then((r) => {
        reset();
        onDone(`Imported ${r.added} record(s) as hypotheses; skipped ${r.skipped}.`);
      })
      .catch((e: unknown) => setError(errText(e)));
  return (
    <div className="stack" data-testid="memory-import">
      <Field label="Import an exported memory file" hint="Shown for review first. Imported records start unverified; duplicates are skipped and nothing is overwritten.">
        <input type="file" accept="application/json,.json" aria-label="Memory file to import" onChange={(e) => void choose(e.target.files?.[0])} />
      </Field>
      {preview && (
        <div className="stack" data-testid="memory-import-preview">
          <div className="small">
            {preview.counts.add} to import, {preview.counts.duplicate} duplicate, {preview.counts.invalid} invalid, {preview.counts.expired} expired.
          </div>
          <ul className="memory-list">
            {preview.items.map((i) => (
              <li key={i.index} className="small" data-testid="memory-import-item">
                <Badge tone={i.action === 'add' ? 'success' : i.action === 'invalid' ? 'danger' : 'neutral'}>{ACTION_LABEL[i.action]}</Badge> {i.projectId ?? `record ${i.index + 1}`}
                {i.kind ? ` · ${i.kind}` : ''}
                {i.title ? ` · ${i.title}` : ''}
                {i.reason ? <span className="muted"> ({i.reason})</span> : null}
              </li>
            ))}
          </ul>
          <div className="row">
            <Button size="sm" variant="primary" disabled={!preview.counts.add} onClick={approve}>
              Import {preview.counts.add} record(s)
            </Button>
            <Button size="sm" variant="ghost" onClick={reset}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {error && <div className="result-error small" role="alert">{error}</div>}
    </div>
  );
}

/** Explicit memory project for a new task (#135). Empty value: the site of the first page (the default). */
export function MemoryProjectPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [projects, setProjects] = useState<string[]>([]);
  useEffect(() => void request({ type: 'memoryProjects' }).then(setProjects).catch(() => setProjects([])), []);
  const known = projects.includes(value) || value === '';
  const [custom, setCustom] = useState(!known);
  return (
    <Field label="Memory project for this task" hint="Which project's verified memory this task uses and files its outcome under.">
      <div className="row">
        <Select
          value={custom ? '__custom' : value}
          onChange={(e) => {
            const v = e.target.value;
            setCustom(v === '__custom');
            onChange(v === '__custom' ? '' : v);
          }}
          aria-label="Task memory project"
        >
          <option value="">Automatic: site of the first page</option>
          {projects.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
          <option value="__custom">Other project…</option>
        </Select>
        {custom && <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder="project:my-project" aria-label="Memory project name" />}
      </div>
    </Field>
  );
}
