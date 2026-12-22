import { useEffect, useState } from 'react';
import type { MemoryRecordView } from '../../shared/types/memoryMessages';
import { request } from '../api/client';
import { useBackground } from '../hooks/useBackground';
import { ImportPanel, KIND_LABELS, NewRecordForm, RecordEditor } from './MemoryRecordForms';
import { Badge, Button, Card, Empty, Input, Select, Toggle } from './primitives';
import { ExportWarning, LOCAL_STORAGE_NOTE } from './ExportWarning';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const when = (t: number) => new Date(t).toLocaleString();

function download(name: string, json: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

function StatusBadge({ r }: { r: MemoryRecordView }) {
  if (r.trusted) return <Badge tone="success" title="Verified for its current revision; shown to the model when memory is on">Verified</Badge>;
  if (r.status === 'rejected') return <Badge tone="danger">Rejected</Badge>;
  if (r.status === 'verified') return <Badge tone="warning" title="Its evidence is for an earlier revision">Needs re-verification</Badge>;
  return <Badge tone="neutral" title="Not shown to the model until you verify it">Hypothesis</Badge>;
}

function RecordRow({ r, onChange }: { r: MemoryRecordView; onChange: (msg?: string) => void }) {
  const [note, setNote] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const act = (fn: () => Promise<unknown>) => () =>
    void fn()
      .then(() => {
        setVerifying(false);
        setNote('');
        onChange();
      })
      .catch((e: unknown) => setError(errText(e)));
  return (
    <li className="memory-record" data-testid="memory-record">
      <div className="row">
        <StatusBadge r={r} />
        <Badge title={KIND_LABELS[r.kind]}>{r.kind}</Badge>
        <strong>{r.title}</strong>
      </div>
      <div className="small memory-content">{r.content}</div>
      {r.tags.length > 0 && <div className="muted small">Tags: {r.tags.join(', ')}</div>}
      <div className="muted small">
        From {r.provenance.source}
        {r.provenance.ref ? ` (${r.provenance.ref})` : ''}, {when(r.provenance.capturedAt)}. {r.retention.kind === 'ttl' ? `Deleted automatically after ${when(r.retention.expiresAt)}.` : 'Kept until you delete it.'}
      </div>
      {r.importedFrom !== undefined && <div className="muted small memory-content">Imported. Id in the file: {r.importedFrom}</div>}
      {editing ? (
        <RecordEditor
          r={r}
          onCancel={() => setEditing(false)}
          onDone={() => {
            setEditing(false);
            onChange();
          }}
        />
      ) : verifying ? (
        <div className="row">
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="How did you check it?" aria-label="Verification note" />
          <Button size="sm" variant="primary" disabled={!note.trim()} onClick={act(() => request({ type: 'memoryVerify', projectId: r.projectId, id: r.id, revision: r.revision, note }))}>
            Confirm
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setVerifying(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="row">
          {!r.trusted && (
            <Button size="sm" onClick={() => setVerifying(true)}>
              Verify…
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
            Edit
          </Button>
          {r.status !== 'rejected' && (
            <Button size="sm" variant="ghost" onClick={act(() => request({ type: 'memoryReject', projectId: r.projectId, id: r.id, reason: 'Rejected by the user' }))}>
              Reject
            </Button>
          )}
          <Button
            size="sm"
            variant="danger"
            onClick={() => confirm(`Delete "${r.title}"? This cannot be undone.`) && act(() => request({ type: 'memoryDelete', projectId: r.projectId, id: r.id }))()}
          >
            Delete
          </Button>
        </div>
      )}
      {error && <div className="result-error small" role="alert">{error}</div>}
    </li>
  );
}

/** Settings → Memory (M9, #10): opt-in switch and the review screen for stored records. */
export function MemorySettings() {
  const { settings, updateSettings } = useBackground();
  const [projects, setProjects] = useState<string[]>([]);
  const [project, setProject] = useState('');
  const [records, setRecords] = useState<MemoryRecordView[]>([]);
  const [status, setStatus] = useState('');
  const [notice, setNotice] = useState('');
  const [adding, setAdding] = useState(false);
  /** The export waiting for the private-data confirmation (#44): one site, or all. */
  const [pendingExport, setPendingExport] = useState<{ projectId?: string } | null>(null);

  const loadProjects = () =>
    request({ type: 'memoryProjects' })
      .then((list) => {
        setProjects(list);
        setProject((p) => (list.includes(p) ? p : list[0] ?? ''));
      })
      .catch((e: unknown) => setStatus(errText(e)));
  const loadRecords = (p: string) => (p ? request({ type: 'memoryList', projectId: p }).then(setRecords).catch((e: unknown) => setStatus(errText(e))) : setRecords([]));
  useEffect(() => void loadProjects(), []);
  useEffect(() => void loadRecords(project), [project]);

  const refresh = () => {
    void loadProjects();
    void loadRecords(project);
  };
  const exportJson = (projectId?: string) =>
    void request({ type: 'memoryExport', ...(projectId && { projectId }) })
      .then((r) => download(r.name, r.json))
      .catch((e: unknown) => setStatus(errText(e)));

  if (!settings) return null;
  return (
    <Card title="Memory">
      <Toggle
        checked={settings.memory.enabled}
        onChange={(v) => void updateSettings({ memory: { enabled: v } })}
        label="Remember tasks per site"
        description="Off by default. When on, each completed task is saved on this device as an unverified note for the site it worked on, and only notes you verified for that site are given to the model in later tasks. Notes never leave this device otherwise, and turning this off keeps them until you delete them."
      />
      <div className="muted small" data-testid="local-storage-note">{LOCAL_STORAGE_NOTE}</div>
      <div className="row">
        <Button size="sm" onClick={() => setAdding(true)} disabled={adding}>
          New record…
        </Button>
      </div>
      {adding && (
        <NewRecordForm
          project={project}
          onCancel={() => setAdding(false)}
          onDone={(p) => {
            setAdding(false);
            setProject(p);
            void loadProjects();
            void loadRecords(p);
          }}
        />
      )}
      {projects.length ? (
        <>
          <div className="row">
            <Select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Memory project">
              {projects.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </Select>
            <Button size="sm" onClick={() => setPendingExport({ projectId: project })} disabled={pendingExport !== null}>
              Export site
            </Button>
            <Button size="sm" onClick={() => setPendingExport({})} disabled={pendingExport !== null}>
              Export all
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() =>
                confirm(`Permanently delete all memory for ${project}?`) &&
                void request({ type: 'memoryDeleteProject', projectId: project })
                  .then(refresh)
                  .catch((e: unknown) => setStatus(errText(e)))
              }
            >
              Delete site
            </Button>
          </div>
          {pendingExport && (
            <ExportWarning
              onConfirm={() => {
                const p = pendingExport.projectId;
                setPendingExport(null);
                exportJson(p);
              }}
              onCancel={() => setPendingExport(null)}
            />
          )}
          {records.length ? (
            <ul className="memory-list">
              {records.map((r) => (
                <RecordRow key={`${r.projectId}/${r.id}`} r={r} onChange={refresh} />
              ))}
            </ul>
          ) : (
            <div className="muted small">No records for this site.</div>
          )}
        </>
      ) : (
        <Empty title="No memory yet">Completed tasks appear here when memory is on. You can also write a record or import an exported file.</Empty>
      )}
      <ImportPanel
        onDone={(msg) => {
          setNotice(msg);
          refresh();
        }}
      />
      {notice && <div className="muted small" role="status">{notice}</div>}
      {status && <div className="result-error small" role="alert">{status}</div>}
    </Card>
  );
}
