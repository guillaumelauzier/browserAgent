import { useCallback, useEffect, useState } from 'react';
import type { PromptLibraryView, PromptPin, PromptScopeView, PromptVersion } from '../../../research/orchestration/promptLibrary';
import type { RegistryProject } from '../../../research/orchestration/registry';
import { request } from '../../api/client';
import { Badge, Button, Card, Field, Input, Select, TextArea } from '../primitives';
import { errText } from '../research/labels';

/** First 12 hex characters of a SHA-256 digest, enough to tell versions apart at a glance. */
export const shortDigest = (digest: string) => digest.slice(0, 12);

/**
 * Side-panel editor for the versioned coordinator master prompt (#30): the
 * global prompt and per-project overrides. Saving an edit always creates a
 * new immutable version; activating or rolling back only moves the active
 * pointer, so coordinator generations pinned to a version keep it. Templates
 * and versions stay in local extension storage (#44).
 */
export function PromptLibraryEditor({ onClose }: { onClose: () => void }) {
  const [projects, setProjects] = useState<RegistryProject[]>([]);
  const [scope, setScope] = useState<string>('global');
  const [view, setView] = useState<PromptLibraryView | null>(null);
  const [template, setTemplate] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const projectId = scope.startsWith('project:') ? scope.slice('project:'.length) : undefined;

  const reload = useCallback(() => {
    request({ type: 'orchPromptList', ...(projectId !== undefined && { projectId }) })
      .then((v) => {
        setView(v);
        setError(null);
      })
      .catch((e: unknown) => setError(errText(e)));
  }, [projectId]);

  useEffect(() => {
    request({ type: 'orchList' })
      .then(setProjects)
      .catch((e: unknown) => setError(errText(e)));
  }, []);
  useEffect(() => {
    setView(null);
    setTemplate(null);
    setViewing(null);
    setProblems([]);
    reload();
  }, [reload]);

  const current: PromptScopeView | undefined = view ? (projectId !== undefined ? view.project : view.global) : undefined;
  const active = current?.versions.find((v) => v.id === current.activeVersionId);
  // Start editing from the active version, else the newest, else the built-in default.
  const draft = template ?? active?.template ?? current?.versions.at(-1)?.template ?? view?.defaultTemplate ?? '';

  // Live template validation (no save): problems are shown as the owner types.
  useEffect(() => {
    if (template === null) return;
    const t = setTimeout(() => {
      request({ type: 'orchPromptValidate', template })
        .then(setProblems)
        .catch((e: unknown) => setProblems([errText(e)]));
    }, 250);
    return () => clearTimeout(t);
  }, [template]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const create = () =>
    run(async () => {
      const r = await request({ type: 'orchPromptCreate', scope, template: draft, ...(note.trim() && { note: note.trim() }) });
      if (!r.ok) {
        setProblems(r.problems);
        return;
      }
      setProblems([]);
      setNote('');
      setTemplate(null);
      reload();
    });
  const activate = (versionId: string) =>
    run(async () => {
      await request({ type: 'orchPromptActivate', scope, versionId });
      reload();
    });
  const rollback = () =>
    run(async () => {
      await request({ type: 'orchPromptRollback', scope });
      reload();
    });

  // Saving the newest version's text again would only add a duplicate.
  const unchanged = !!current?.versions.length && current.versions.at(-1)!.template === draft;
  const canRollBack = !!current && current.activationHistory.some((h) => h.versionId !== current.activeVersionId);
  const shown = current?.versions.find((v) => v.id === viewing);

  return (
    <Card title="Master prompts" actions={<Button size="sm" onClick={onClose}>Close</Button>}>
      <p className="muted small">
        The coordinator is briefed with the active version of a project's override, else of the global prompt. Every save is a new version; old versions are never changed. Stored only in this browser.
      </p>
      <Field label="Prompt scope">
        <Select aria-label="Prompt scope" value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="global">Global (all projects)</option>
          {projects.map((p) => (
            <option key={p.id} value={`project:${p.id}`}>
              Override: {p.name}
            </option>
          ))}
        </Select>
      </Field>
      {error && (
        <div className="error-text" role="alert">
          {error}
        </div>
      )}
      {current && view && (
        <>
          <h4>Versions ({current.versions.length})</h4>
          {current.versions.length === 0 ? (
            <p className="muted small">{projectId !== undefined ? 'No override: this project uses the global prompt.' : 'No versions yet: coordinators are briefed with the built-in default template.'}</p>
          ) : (
            <PromptVersionTable scope={current} pins={view.pins} busy={busy} viewing={viewing} onView={(id) => setViewing(viewing === id ? null : id)} onActivate={activate} />
          )}
          {current.versions.length > 0 && !current.activeVersionId && <p className="warning-text small">No version of this scope is active yet.</p>}
          <div className="row gap">
            <Button size="sm" onClick={rollback} disabled={busy || !canRollBack}>
              Roll back to previous
            </Button>
          </div>

          {shown && <VersionDetail version={shown} onEditFrom={() => setTemplate(shown.template)} />}

          {current.activationHistory.length > 0 && (
            <details className="small">
              <summary>Activation history ({current.activationHistory.length})</summary>
              <ol data-testid="prompt-activation-history">
                {current.activationHistory.map((h, i) => (
                  <li key={i}>
                    {new Date(h.at).toLocaleString()} · {h.reason === 'rollback' ? 'rolled back to' : 'activated'} {h.versionId}
                  </li>
                ))}
              </ol>
            </details>
          )}

          <h4>New version</h4>
          <Field label="Template" hint={`Placeholders: ${view.placeholders.map((p) => `{{${p.name}}}${p.required ? ' (required)' : ''}`).join(', ')}. Do not paste conversation or Drive links; they are filled in from the project.`}>
            <TextArea aria-label="Template" rows={12} value={draft} onChange={(e) => setTemplate(e.target.value)} />
          </Field>
          <Field label="Note">
            <Input aria-label="Version note" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
          </Field>
          {problems.length > 0 && (
            <ul className="error-text small" data-testid="prompt-problems">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
          <div className="row gap">
            <Button
              onClick={() => {
                setTemplate(null);
                setProblems([]);
              }}
              disabled={busy || template === null}
            >
              Discard edits
            </Button>
            <Button variant="primary" onClick={create} disabled={busy || unchanged || problems.length > 0}>
              Save as new version
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}

/** Versions of one scope, oldest first, with digest, creation time, active marker and pins. */
export function PromptVersionTable({
  scope,
  pins,
  busy = false,
  viewing,
  onView,
  onActivate,
}: {
  scope: PromptScopeView;
  pins: PromptPin[];
  busy?: boolean;
  viewing?: string | null;
  onView?: (id: string) => void;
  onActivate?: (id: string) => void;
}) {
  const active = scope.versions.find((v) => v.id === scope.activeVersionId);
  return (
    <table className="table small" data-testid="prompt-versions">
      <thead>
        <tr>
          <th>Version</th>
          <th>Digest</th>
          <th>Created</th>
          <th>Status</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {scope.versions.map((v) => {
          const isActive = v.id === scope.activeVersionId;
          const pinnedBy = pins.filter((p) => p.versionId === v.id);
          return (
            <tr key={v.id} data-testid="prompt-version-row" data-version-id={v.id}>
              <td>
                v{v.version}
                {v.note && <div className="muted">{v.note}</div>}
              </td>
              <td>
                <code title={v.digest}>{shortDigest(v.digest)}</code>
              </td>
              <td>{new Date(v.createdAt).toLocaleString()}</td>
              <td>
                {isActive && <Badge tone="success">Active</Badge>}
                {pinnedBy.map((p) => (
                  <Badge key={`${p.projectId}-${p.generation}`} title={`${p.projectName}, coordinator generation ${p.generation} (${p.state})`}>
                    Pinned: {p.projectName} gen {p.generation}
                  </Badge>
                ))}
              </td>
              <td className="row gap">
                {onView && (
                  <Button size="sm" onClick={() => onView(v.id)} aria-pressed={viewing === v.id}>
                    {viewing === v.id ? 'Hide' : 'View'}
                  </Button>
                )}
                {onActivate && !isActive && (
                  <Button size="sm" onClick={() => onActivate(v.id)} disabled={busy}>
                    {active && v.version < active.version ? 'Roll back to this' : 'Activate'}
                  </Button>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** A historical version, read-only. "Edit from this" copies it into the new-version editor; the version itself never changes. */
function VersionDetail({ version, onEditFrom }: { version: PromptVersion; onEditFrom: () => void }) {
  return (
    <div className="preview" data-testid="prompt-version-detail">
      <div className="small">
        v{version.version} · SHA-256 <code>{version.digest}</code>
        {version.parentId && <> · edited from {version.parentId}</>}
      </div>
      <TextArea aria-label={`Template of v${version.version}`} rows={8} value={version.template} readOnly />
      <Button size="sm" onClick={onEditFrom}>
        Edit from this version
      </Button>
    </div>
  );
}
