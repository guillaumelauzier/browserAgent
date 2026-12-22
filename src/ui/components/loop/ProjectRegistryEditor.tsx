import { useCallback, useEffect, useState } from 'react';
import {
  EXPORT_WARNING,
  draftFromProject,
  exportDraftJson,
  importDraftJson,
  newProjectDraft,
  newRow,
  type DraftPreview,
  type DraftRow,
  type ProjectDraft,
} from '../../../research/orchestration/configDraft';
import type { RegistryProject, ResearcherProvider } from '../../../research/orchestration/registry';

const LINK_PLACEHOLDER: Record<ResearcherProvider, string> = {
  perplexity: 'https://www.perplexity.ai/search/…',
  gemini: 'https://gemini.google.com/app/…',
};
import type { LoopProject } from '../../../research/loop/types';
import { request } from '../../api/client';
import { Badge, Button, Card, Field, Input, Select, TextArea } from '../primitives';
import { errText } from '../research/labels';
import { RegisterSharingSetting } from './RegisterSharingSetting';
import { RegistryBackupCard } from './RegistryBackupCard';

/**
 * Side-panel editor for expanded research projects (#29): a new project
 * starts with four Perplexity and four Gemini rows with empty links (one
 * coordinator plus eight researchers), and any number of
 * Perplexity and Gemini researchers with stable IDs, roles, priorities,
 * required flags and conversation links, plus Drive and register mappings.
 * Changes are previewed as a roster diff and saved in one compare-and-set
 * write; destructive changes need confirmation. Everything stays in local
 * extension storage (#44).
 */
export function ProjectRegistryEditor({ loops, onClose }: { loops: LoopProject[]; onClose: () => void }) {
  const [projects, setProjects] = useState<RegistryProject[]>([]);
  const [draft, setDraft] = useState<ProjectDraft | null>(null);
  const [preview, setPreview] = useState<DraftPreview | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [bulk, setBulk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    request({ type: 'orchList' })
      .then(setProjects)
      .catch((e: unknown) => setProblems([errText(e)]));
  }, []);
  useEffect(reload, [reload]);

  const edit = (d: ProjectDraft | null) => {
    setDraft(d);
    setPreview(null);
    setProblems([]);
    setConfirm(false);
    setBulk(null);
  };
  const change = (patch: Partial<ProjectDraft>) => {
    if (!draft) return;
    setDraft({ ...draft, ...patch });
    setPreview(null);
    setConfirm(false);
  };
  const changeRow = (i: number, patch: Partial<DraftRow>) => change({ rows: draft!.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const addRow = (provider: ResearcherProvider) => change({ rows: [...draft!.rows, newRow(provider, draft!.rows)] });
  const removeRow = (i: number) => change({ rows: draft!.rows.filter((_, j) => j !== i) });

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setProblems([errText(e)]);
    } finally {
      setBusy(false);
    }
  };

  const doPreview = () =>
    run(async () => {
      const r = await request({ type: 'orchPreview', draft: draft! });
      if (r.ok) {
        setPreview(r.preview);
        setProblems([]);
      } else {
        setPreview(null);
        setProblems(r.problems);
      }
    });

  const save = () =>
    run(async () => {
      const saved = await request({ type: 'orchSave', draft: draft!, confirmDestructive: confirm });
      reload();
      edit(draftFromProject(saved));
    });

  const migrate = (loopId: string) =>
    run(async () => {
      const p = await request({ type: 'orchMigrateLegacy', loopId });
      reload();
      edit(draftFromProject(p));
    });

  if (!draft) {
    return (
      <Card title="Researcher pools" actions={<Button size="sm" onClick={onClose}>Close</Button>}>
        <p className="muted small">Projects with any number of Perplexity and Gemini researchers. Stored only in this browser.</p>
        {problems.map((p) => (
          <div key={p} className="error-text">{p}</div>
        ))}
        <ul className="task-list">
          {projects.map((p) => (
            <li key={p.id} className="task-row">
              <button type="button" className="task-row-main" onClick={() => edit(draftFromProject(p))}>
                <span className="truncate">{p.name}</span>
                <span className="muted small">{p.researchers.length} researchers · coordinator generation {p.coordinator.active.generation}</span>
              </button>
              {p.archived && <Badge>Archived</Badge>}
            </li>
          ))}
        </ul>
        <div className="row gap">
          <Button size="sm" variant="primary" onClick={() => edit(newProjectDraft())}>
            New project
          </Button>
          {loops.length > 0 && (
            <Select aria-label="Import a research loop" value="" onChange={(e) => e.target.value && migrate(e.target.value)} disabled={busy}>
              <option value="">Import a research loop…</option>
              {loops.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.config.projectName}
                </option>
              ))}
            </Select>
          )}
        </div>
        <RegistryBackupCard onRestored={reload} />
      </Card>
    );
  }

  return (
    <Card title={draft.projectId ? `Edit ${draft.name || 'project'}` : 'New project'} actions={<Button size="sm" onClick={() => edit(null)}>Back</Button>}>
      <Field label="Project name">
        <Input value={draft.name} onChange={(e) => change({ name: e.target.value })} />
      </Field>
      <Field label="Description">
        <TextArea rows={2} value={draft.description} onChange={(e) => change({ description: e.target.value })} />
      </Field>
      <Field label="ChatGPT coordinator conversation" hint={draft.projectId ? 'Replacing the coordinator is a handover, not an edit.' : 'An existing conversation link (https://chatgpt.com/c/…).'}>
        <Input value={draft.coordinatorUrl} placeholder="https://chatgpt.com/c/…" disabled={!!draft.projectId} onChange={(e) => change({ coordinatorUrl: e.target.value })} />
      </Field>
      <Field label="Google Drive folder">
        <Input value={draft.driveFolder} onChange={(e) => change({ driveFolder: e.target.value })} />
      </Field>
      <div className="row gap">
        <Field label="Register spreadsheet ID">
          <Input value={draft.registerSpreadsheetId} onChange={(e) => change({ registerSpreadsheetId: e.target.value })} />
        </Field>
        <Field label="Register range">
          <Input value={draft.registerRange} placeholder="Register!A1:H" onChange={(e) => change({ registerRange: e.target.value })} />
        </Field>
      </div>
      {draft.projectId && <RegisterSharingSetting key={`${draft.projectId}:${draft.baseRevision}`} projectId={draft.projectId} />}
      {projects.filter((p) => p.id === draft.projectId && p.revision === draft.baseRevision).map((p) =>
        <RecoverySetting key={`${p.id}:${p.revision}`} project={p} />)}


      <h4>Researchers ({draft.rows.length})</h4>
      {!draft.projectId && (
        <p className="muted small" data-testid="roster-hint">
          A new project starts with four Perplexity and four Gemini researchers. Paste each one&apos;s existing conversation link, or remove or disable the rows you do not need; you can add more at any time.
        </p>
      )}
      <table className="table small">
        <thead>
          <tr>
            <th>ID</th>
            <th>Provider</th>
            <th>Label</th>
            <th>Conversation</th>
            <th>Role</th>
            <th>Priority</th>
            <th>On</th>
            <th>Required</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {draft.rows.map((r, i) => (
            <tr key={r.id ?? `new-${i}`} data-testid="researcher-row">
              <td className="muted">{r.id ?? 'new'}</td>
              <td>
                <Select aria-label="Provider" value={r.provider} disabled={!!r.id} onChange={(e) => changeRow(i, { provider: e.target.value as ResearcherProvider })}>
                  <option value="perplexity">Perplexity</option>
                  <option value="gemini">Gemini</option>
                </Select>
              </td>
              <td>
                <Input aria-label="Label" value={r.label} onChange={(e) => changeRow(i, { label: e.target.value })} />
              </td>
              <td>
                <Input aria-label="Conversation link" value={r.conversationUrl} placeholder={LINK_PLACEHOLDER[r.provider]} onChange={(e) => changeRow(i, { conversationUrl: e.target.value })} />
              </td>
              <td>
                <Input aria-label="Role" value={r.role} onChange={(e) => changeRow(i, { role: e.target.value })} />
              </td>
              <td>
                <Input aria-label="Priority" type="number" min={0} max={100} value={r.priority} onChange={(e) => changeRow(i, { priority: Number(e.target.value) })} />
              </td>
              <td>
                <input type="checkbox" aria-label="Enabled" checked={r.enabled} onChange={(e) => changeRow(i, { enabled: e.target.checked, ...(!e.target.checked && { required: false }) })} />
              </td>
              <td>
                <input type="checkbox" aria-label="Required" checked={r.required} disabled={!r.enabled} onChange={(e) => changeRow(i, { required: e.target.checked })} />
              </td>
              <td>
                <Button size="sm" onClick={() => removeRow(i)}>
                  Remove
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row gap">
        <Button size="sm" onClick={() => addRow('perplexity')}>
          Add Perplexity
        </Button>
        <Button size="sm" onClick={() => addRow('gemini')}>
          Add Gemini
        </Button>
        <Button size="sm" onClick={() => setBulk(exportDraftJson(draft).json)}>
          Export JSON
        </Button>
        <Button size="sm" onClick={() => setBulk('')}>
          Import JSON
        </Button>
      </div>

      {bulk !== null && (
        <div>
          <p className="warning-text small">{EXPORT_WARNING}</p>
          <TextArea rows={8} aria-label="Bulk JSON" value={bulk} onChange={(e) => setBulk(e.target.value)} />
          <Button
            size="sm"
            onClick={() => {
              const r = importDraftJson(bulk, draft);
              if (r.ok) {
                change(r.draft);
                setBulk(null);
              } else setProblems(r.problems);
            }}
          >
            Apply to draft
          </Button>
        </div>
      )}

      {problems.length > 0 && (
        <ul className="error-text small">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {preview && <PreviewView preview={preview} confirm={confirm} onConfirm={setConfirm} />}
      <div className="row gap">
        <Button onClick={() => edit(null)}>Cancel</Button>
        <Button onClick={doPreview} disabled={busy}>
          Preview
        </Button>
        <Button variant="primary" onClick={save} disabled={busy || !preview || (preview.destructive.length > 0 && !confirm)}>
          Save
        </Button>
      </div>
    </Card>
  );
}

export function PreviewView({ preview, confirm, onConfirm }: { preview: DraftPreview; confirm: boolean; onConfirm: (v: boolean) => void }) {
  const { diff, destructive } = preview;
  return (
    <div className="preview" data-testid="roster-preview">
      <div className="small">
        {preview.project.researchers.length} researchers · {diff.added.length} added · {diff.removed.length} removed · {diff.changed.length} changed
      </div>
      <ul className="small">
        {diff.added.map((a, i) => (
          <li key={`a${i}`}>+ {a.label} ({a.provider})</li>
        ))}
        {diff.removed.map((r) => (
          <li key={`r${r.id}`}>− {r.label} ({r.id})</li>
        ))}
        {diff.changed.map((c) => (
          <li key={`c${c.id}`}>
            ~ {c.label}: {c.fields.join(', ')}
          </li>
        ))}
      </ul>
      {destructive.length > 0 && (
        <label className="warning-text small">
          <input type="checkbox" checked={confirm} onChange={(e) => onConfirm(e.target.checked)} /> I confirm: {destructive.join(' ')}
        </label>
      )}
    </div>
  );
}

/** Only saved registry data may authorize a transfer. Private values stay on device. */
function RecoverySetting({ project }: { project: RegistryProject }) {
  const [view, setView] = useState<{ enabled: boolean; folders: Record<string, string> }>();
  const [folders, setFolders] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  useEffect(() => {
    request({ type: 'orchRecoveryGet', projectId: project.id }).then((v) => {
      setView(v);
      setFolders(v.folders);
    }).catch((e: unknown) => setError(errText(e)));
  }, [project.id]);
  const researchers = project.researchers.filter((r) => r.enabled);
  const save = async (enabled: boolean) => {
    setBusy(true);
    setError('');
    try {
      const v = await request({ type: 'orchRecoverySet', projectId: project.id, revision: project.revision,
        enabled, confirmed: enabled ? confirmed : true,
        folders: Object.fromEntries(researchers.map((r) => [r.id, (folders[r.id] ?? '').trim()])) });
      setView(v);
      setFolders(v.folders);
      setConfirmed(false);
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };
  return <div className="stack">
    <h4>Restricted Drive recovery ({view?.enabled ? 'enabled' : 'off'})</h4>
    <p className="muted small">Saved project only. An exact-mode assignment may upload a complete inline-only report or move its uniquely marked document directly from this project root into the authorized submission folder. Uses the connected Google account and existing limited publishing permission. No copies of external provider documents, overwrites, sharing changes or retries of uncertain writes.</p>
    {view && <>
      {researchers.map((r) => <Field key={r.id} label={`${r.label} submission folder ID`}>
        <Input value={folders[r.id] ?? ''} disabled={busy} onChange={(e) => {
          setFolders({ ...folders, [r.id]: e.target.value }); setConfirmed(false);
        }} />
      </Field>)}
      <label className="small"><input type="checkbox" checked={confirmed} disabled={busy} onChange={(e) => setConfirmed(e.target.checked)} /> I authorize recovery writes only to the listed folders for this saved project and connected Google account.</label>
      <div className="row gap">
        <Button size="sm" disabled={!confirmed || busy || !project.drive.folderId || project.archived} onClick={() => void save(true)}>Authorize recovery</Button>
        {view.enabled && <Button size="sm" disabled={busy} onClick={() => void save(false)}>Disable recovery</Button>}
      </div>
    </>}
    {error && <p className="error-text">{error}</p>}
  </div>;
}
