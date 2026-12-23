import { useState } from 'react';
import type { CandidateView, FactView } from '../../../candidate/service';
import { DRAFT_LANGUAGES, FACT_KINDS, FACT_USES, type DraftLanguage, type FactInput, type FactKind, type FactSource } from '../../../candidate/types';
import { localDay } from '../../../candidate/facts';
import { request } from '../../api/client';
import { Badge, Button, Card, Empty, Field, Input, Select, TextArea } from '../primitives';
import { errText, factLabel, KIND_LABEL, LANGUAGE_LABEL, PROBLEM_TEXT, USE_LABEL, type Run } from './labels';

function sourceText(s: FactSource, view: CandidateView): string {
  if (s.kind === 'owner') return s.note;
  if (s.kind === 'import') return `imported from ${s.fileName}`;
  const a = view.attachments.find((x) => x.id === s.attachmentId);
  return a ? `${a.name}, version ${a.version}` : 'a removed file';
}

function FactForm({ view, fact, onDone }: { view: CandidateView; fact?: FactView; onDone: (saved: boolean) => void }) {
  const [f, setF] = useState<FactInput>(() => (fact ? { kind: fact.kind, texts: fact.texts, effectiveDate: fact.effectiveDate, uses: fact.uses, source: fact.source } : { kind: 'skill', texts: {}, effectiveDate: localDay(Date.now()), uses: [], source: { kind: 'owner', note: 'My own statement' } }));
  const [language, setLanguage] = useState<DraftLanguage>(() => DRAFT_LANGUAGES.find((l) => fact?.texts[l]) ?? 'en');
  const [error, setError] = useState('');
  const save = () =>
    void request({ type: 'candidateFactSave', profileId: view.profile.id, fact: f, ...(fact && { edit: { id: fact.id, revision: fact.revision } }) })
      .then(() => onDone(true))
      .catch((e: unknown) => setError(errText(e)));
  return (
    <div className="stack" data-testid="fact-form">
      <Field label="Kind of fact">
        <Select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as FactKind })}>
          {FACT_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Language of the wording" hint="Write the wording yourself for each language you apply in; nothing is translated.">
        <Select value={language} onChange={(e) => setLanguage(e.target.value as DraftLanguage)}>
          {DRAFT_LANGUAGES.map((l) => (
            <option key={l} value={l}>
              {LANGUAGE_LABEL[l]}
              {f.texts[l] ? ' (written)' : ''}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Fact" hint="Stated exactly as written here.">
        <TextArea rows={2} value={f.texts[language] ?? ''} onChange={(e) => setF({ ...f, texts: { ...f.texts, [language]: e.target.value } })} />
      </Field>
      <Field label="Effective date">
        <Input type="date" value={f.effectiveDate} onChange={(e) => setF({ ...f, effectiveDate: e.target.value })} />
      </Field>
      <Field label="Source">
        <Select
          value={f.source.kind === 'attachment' ? f.source.attachmentId : f.source.kind}
          onChange={(e) => {
            const v = e.target.value;
            if (v === 'import') return;
            setF({ ...f, source: v === 'owner' ? { kind: 'owner', note: 'My own statement' } : { kind: 'attachment', attachmentId: v } });
          }}
        >
          <option value="owner">My own statement or record</option>
          {f.source.kind === 'import' && <option value="import">Imported from {f.source.fileName}</option>}
          {view.attachments.map((a) => (
            <option key={a.id} value={a.id}>
              File: {a.name}
            </option>
          ))}
        </Select>
      </Field>
      {f.source.kind === 'owner' && <Input aria-label="Source note" value={f.source.note} onChange={(e) => setF({ ...f, source: { kind: 'owner', note: e.target.value } })} />}
      <fieldset className="row wrap candidate-uses">
        <legend className="field-label">Permitted uses</legend>
        {FACT_USES.map((u) => (
          <label key={u} className="check-inline">
            <input type="checkbox" checked={f.uses.includes(u)} onChange={(e) => setF({ ...f, uses: e.target.checked ? [...f.uses, u] : f.uses.filter((x) => x !== u) })} />
            {USE_LABEL[u]}
          </label>
        ))}
      </fieldset>
      {error && <div className="result-error small" role="alert">{error}</div>}
      <div className="row">
        <Button size="sm" variant="primary" onClick={save}>
          Save fact
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onDone(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function FactRow({ view, f, run, onEdit }: { view: CandidateView; f: FactView; run: Run; onEdit: () => void }) {
  const profileId = view.profile.id;
  return (
    <li className="memory-record" data-testid="candidate-fact">
      <div className="row wrap">
        <Badge>{KIND_LABEL[f.kind]}</Badge>
        {f.problem ? <Badge tone="warning">{PROBLEM_TEXT[f.problem]}</Badge> : <Badge tone="success">Verified</Badge>}
      </div>
      {DRAFT_LANGUAGES.filter((l) => f.texts[l]).map((l) => (
        <div key={l} className="small memory-content" lang={l}>
          {f.texts[l]}
        </div>
      ))}
      <div className="muted small">
        From {sourceText(f.source, view)}. Effective {f.effectiveDate}. Permitted: {f.uses.map((u) => USE_LABEL[u]).join(', ') || 'nothing'}.
      </div>
      <div className="row">
        {(f.problem === 'unverified' || f.problem === 'source_changed') && (
          <Button size="sm" variant="primary" onClick={() => void run(() => request({ type: 'candidateFactVerify', profileId, id: f.id, revision: f.revision }))}>
            Verify
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onEdit}>
          Correct
        </Button>
        <Button size="sm" variant="danger" onClick={() => confirm(`Delete “${factLabel(f)}”? This cannot be undone.`) && void run(() => request({ type: 'candidateFactDelete', profileId, id: f.id }))}>
          Delete
        </Button>
      </div>
    </li>
  );
}

export function FactsCard({ view, run }: { view: CandidateView; run: Run }) {
  const [editing, setEditing] = useState<string | null>(null);
  const done = (saved: boolean) => {
    setEditing(null);
    if (saved) void run(async () => undefined);
  };
  const facts = [...view.facts].sort((a, b) => FACT_KINDS.indexOf(a.kind) - FACT_KINDS.indexOf(b.kind) || a.createdAt - b.createdAt);
  return (
    <Card
      title="Facts"
      actions={
        <Button size="sm" onClick={() => setEditing('new')} disabled={editing !== null}>
          New fact…
        </Button>
      }
    >
      <div className="muted small">Only facts you verify are used, and only for the uses you permit. Demographic answers, passwords, identity documents and signatures are refused here.</div>
      {editing === 'new' && <FactForm view={view} onDone={done} />}
      {facts.length ? (
        <ul className="memory-list">
          {facts.map((f) => (editing === f.id ? <li key={f.id} className="memory-record"><FactForm view={view} fact={f} onDone={done} /></li> : <FactRow key={f.id} view={view} f={f} run={run} onEdit={() => setEditing(f.id)} />))}
        </ul>
      ) : (
        editing === null && <Empty title="No facts yet">Write one, or import a file below.</Empty>
      )}
    </Card>
  );
}
