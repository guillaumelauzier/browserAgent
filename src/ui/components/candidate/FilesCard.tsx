import { useState } from 'react';
import type { CandidateImportPreview, CandidateView } from '../../../candidate/service';
import { ATTACHMENT_KINDS, DRAFT_LANGUAGES, LIMITS, type AttachmentFile, type AttachmentKind, type CandidateAttachment, type DraftLanguage } from '../../../candidate/types';
import type { CandidateImportFile } from '../../../shared/types/candidateMessages';
import { request } from '../../api/client';
import { Badge, Button, Card, Select } from '../primitives';
import { errText, FILE_LABEL, KIND_LABEL, LANGUAGE_LABEL, type Run } from './labels';

/** Hashes the file here in the panel: only its name, size and hash leave this function. */
async function describeFile(file: File): Promise<AttachmentFile> {
  if (file.size > LIMITS.fileBytes) throw new Error('The file is larger than 20 MB.');
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return { name: file.name, size: file.size, sha256: [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('') };
}

function FilePick({ label, accept, onPick }: { label: string; accept?: string; onPick: (f: File) => void }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <input
        type="file"
        className="small"
        {...(accept && { accept })}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) onPick(f);
        }}
      />
    </label>
  );
}

const STATUS = { current: ['success', 'Approved version'], changed: ['danger', 'Not the approved version'], removed: ['danger', 'File gone'] } as const;

function FileRow({ profileId, a, run }: { profileId: string; a: CandidateAttachment; run: Run }) {
  const [action, setAction] = useState<'check' | 'replace' | null>(null);
  const [tone, text] = STATUS[a.status];
  const pick = (file: File) =>
    void run(async () => {
      const d = await describeFile(file);
      if (action === 'check') await request({ type: 'candidateAttachmentCheck', profileId, id: a.id, sha256: d.sha256 });
      else await request({ type: 'candidateAttachmentSave', profileId, kind: a.kind, file: d, id: a.id });
      setAction(null);
    });
  return (
    <li className="memory-record" data-testid="candidate-file">
      <div className="row wrap">
        <Badge>{FILE_LABEL[a.kind]}</Badge>
        <Badge tone={tone}>{text}</Badge>
        <strong>{a.name}</strong>
      </div>
      <div className="muted small">
        Version {a.version}, last checked {new Date(a.checkedAt).toLocaleString()}.
      </div>
      {action && <FilePick label={action === 'check' ? 'Pick the file as it is now' : 'Pick the new version to approve'} onPick={pick} />}
      <div className="row wrap">
        <Button size="sm" onClick={() => setAction('check')}>
          Check…
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setAction('replace')}>
          New version…
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void run(() => request({ type: 'candidateAttachmentCheck', profileId, id: a.id, sha256: null }))}>
          File is gone
        </Button>
        <Button size="sm" variant="danger" onClick={() => confirm(`Remove the reference to “${a.name}”?`) && void run(() => request({ type: 'candidateAttachmentDelete', profileId, id: a.id }))}>
          Remove
        </Button>
      </div>
    </li>
  );
}

export function FilesCard({ view, run }: { view: CandidateView; run: Run }) {
  const profileId = view.profile.id;
  const [kind, setKind] = useState<AttachmentKind>('cv');
  return (
    <Card title="Approved files">
      <div className="muted small">Only the name, size and hash are kept, not the file. The extension cannot see a file change by itself: use Check before you rely on one.</div>
      {view.attachments.length > 0 && (
        <ul className="memory-list">
          {view.attachments.map((a) => (
            <FileRow key={a.id} profileId={profileId} a={a} run={run} />
          ))}
        </ul>
      )}
      <Select value={kind} onChange={(e) => setKind(e.target.value as AttachmentKind)} aria-label="Kind of file">
        {ATTACHMENT_KINDS.map((k) => (
          <option key={k} value={k}>
            {FILE_LABEL[k]}
          </option>
        ))}
      </Select>
      <FilePick label="Approve a file" onPick={(f) => void run(async () => request({ type: 'candidateAttachmentSave', profileId, kind, file: await describeFile(f) }))} />
    </Card>
  );
}

export function ImportCard({ view, run }: { view: CandidateView; run: Run }) {
  const profileId = view.profile.id;
  const [language, setLanguage] = useState<DraftLanguage>('en');
  const [pending, setPending] = useState<{ file: CandidateImportFile; preview: CandidateImportPreview } | null>(null);
  const [error, setError] = useState('');
  const pick = (f: File) => {
    setPending(null);
    setError('');
    void (async () => {
      if (f.size > LIMITS.importChars * 4) throw new Error('The file is too large.');
      const file = { fileName: f.name, text: await f.text(), language };
      setPending({ file, preview: await request({ type: 'candidateImportPreview', profileId, file }) });
    })().catch((e: unknown) => setError(errText(e)));
  };
  const add = pending?.preview.rows.filter((r) => r.action === 'add').length ?? 0;
  return (
    <Card title="Import facts">
      <div className="muted small">An exported profile (.json), or a text file with one “kind: fact” per line, for example “skill: Technical writing”. Imported facts are unverified until you review them.</div>
      <Select value={language} onChange={(e) => setLanguage(e.target.value as DraftLanguage)} aria-label="Language of a text file">
        {DRAFT_LANGUAGES.map((l) => (
          <option key={l} value={l}>
            Text file in {LANGUAGE_LABEL[l]}
          </option>
        ))}
      </Select>
      <FilePick label="File to import" accept=".json,.txt,.md" onPick={pick} />
      {error && <div className="result-error small" role="alert">{error}</div>}
      {pending && (
        <div className="stack" data-testid="candidate-import-preview">
          <ul className="memory-list small">
            {pending.preview.rows.map((r, i) => (
              <li key={i}>{r.action === 'refused' ? `Refused, row ${r.row}: ${r.reason}` : `${r.action === 'add' ? 'Add' : 'Already recorded'}, ${KIND_LABEL[r.kind]}: ${r.text}`}</li>
            ))}
          </ul>
          <div className="row">
            <Button
              size="sm"
              variant="primary"
              disabled={!add}
              onClick={() => void run(() => request({ type: 'candidateImportApply', profileId, file: pending.file, digest: pending.preview.digest })).then((ok) => ok && setPending(null))}
            >
              Import {add} fact(s)
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setPending(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
