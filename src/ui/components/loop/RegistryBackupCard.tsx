import { useRef, useState } from 'react';
import { MAX_BACKUP_BYTES, RESTORE_ERROR_TEXT, type RestoreErrorCode, type RestorePlanOk } from '../../../research/orchestration/backupRestore';
import { BACKUP_WARNING } from '../../../research/orchestration/privacy';
import { request } from '../../api/client';
import { ConfirmedExportButton } from '../ExportWarning';
import { Button, Field } from '../primitives';
import { download } from '../research/labels';

/** Fixed panel messages for failures outside the restore codes. Nothing from the file or the store is shown. */
const EXPORT_FAILED = 'The backup could not be created. Nothing was downloaded.';
const READ_FAILED = 'The file could not be read.';
const RESTORE_FAILED = 'The restore failed. Nothing was restored.';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Backup and restore of the researcher pools (#44 G6) and, since backup
 * version 2 (item 10), the master prompt library, unlinked loop
 * configurations, session-tab preferences and scheduling settings. Export is an
 * owner-confirmed local download with the private-backup warning. Restore
 * reads a picked file, shows what would change (counts by kind) and writes
 * only after Restore is pressed; Cancel writes nothing.
 *
 * Conflict policy: projects in the backup replace stored projects with the
 * same ID, other stored projects are kept, nothing is deleted, and a backup
 * that would leave two active projects sharing a conversation is refused.
 */
export function RegistryBackupCard({ onRestored }: { onRestored: () => void }) {
  const [json, setJson] = useState<string | null>(null);
  const [plan, setPlan] = useState<RestorePlanOk | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  const reset = () => {
    setJson(null);
    setPlan(null);
    if (picker.current) picker.current.value = '';
  };
  const failWith = (code: RestoreErrorCode) => {
    reset();
    setError(RESTORE_ERROR_TEXT[code]);
  };

  const exportBackup = async () => {
    setError(null);
    setNote(null);
    try {
      const file = await request({ type: 'orchBackupExport', confirmed: true });
      download(file.fileName, file.json, 'application/json');
      const extra = [file.promptVersionCount !== undefined && plural(file.promptVersionCount, 'master prompt version'), file.loopCount !== undefined && plural(file.loopCount, 'loop configuration')].filter(Boolean);
      setNote(`Backup of ${plural(file.projectCount, 'project')} saved as ${file.fileName}.${extra.length ? ` It also holds ${extra.join(', ')} and your research settings.` : ''}`);
    } catch {
      setError(EXPORT_FAILED);
    }
  };

  const choose = async (file: File | undefined) => {
    setError(null);
    setNote(null);
    setPlan(null);
    setJson(null);
    if (!file) return;
    // Checked before reading: a large file is never loaded into the panel.
    if (file.size > MAX_BACKUP_BYTES) return failWith('too_large');
    if (file.size === 0) return failWith('empty');
    setBusy(true);
    try {
      let text: string;
      try {
        text = await file.text();
      } catch {
        reset();
        setError(READ_FAILED);
        return;
      }
      const r = await request({ type: 'orchBackupPreview', json: text });
      if (!r.ok) return failWith(r.code);
      setJson(text);
      setPlan(r);
    } catch {
      reset();
      setError(RESTORE_FAILED);
    } finally {
      setBusy(false);
    }
  };

  const confirmRestore = async () => {
    if (!plan || json === null) return;
    setBusy(true);
    setError(null);
    try {
      const r = await request({ type: 'orchBackupRestore', json, confirmed: true, stateToken: plan.stateToken });
      if (!r.ok) return failWith(r.code);
      reset();
      const sec = r.counts.sections;
      setNote(
        `Restored ${plural(r.counts.inBackup, 'project')}: ${r.counts.added} added, ${r.counts.replaced} replaced, ${r.counts.kept} kept unchanged.` +
          (sec ? ` ${plural(sec.promptVersions.added, 'master prompt version')} and ${plural(sec.loops.added, 'loop configuration')} added.` : ''),
      );
      onRestored();
    } catch {
      reset();
      setError(RESTORE_FAILED);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="stack" aria-label="Backup and restore" data-testid="registry-backup">
      <h3 className="small">Backup and restore</h3>
      <p className="warning-text small" role="note" data-testid="backup-warning">
        {BACKUP_WARNING}
      </p>
      <p className="muted small">
        Back up before updating or rolling back the extension: the local database has no downgrade path. The backup holds your researcher pools, master prompts, loop configurations (without their history) and research settings. API keys, Google sign-in and other credentials are never in the backup. The file stays on this device unless you move it.
      </p>
      <div className="row gap">
        <ConfirmedExportButton onExport={() => void exportBackup()}>Export registry backup</ConfirmedExportButton>
      </div>
      <Field label="Restore from a backup file" hint="Shown for review first. Projects in the backup replace the projects with the same ID; other projects are kept; nothing is deleted.">
        <input ref={picker} type="file" accept="application/json,.json" aria-label="Registry backup file" disabled={busy} onChange={(e) => void choose(e.target.files?.[0])} />
      </Field>
      {error && (
        <div className="error-text" role="alert">
          {error}
        </div>
      )}
      {note && (
        <div className="small" role="status">
          {note}
        </div>
      )}
      {plan && (
        <div className="stack" role="alertdialog" aria-label="Confirm restore" data-testid="restore-preview">
          <div className="small">
            The backup has {plural(plan.counts.inBackup, 'project')} ({plural(plan.counts.researchers, 'researcher')}, {plural(plan.counts.archivedCoordinators, 'archived coordinator generation')}).
          </div>
          <ul className="small">
            <li>{plan.counts.added} added</li>
            <li>{plan.counts.replaced} replaced</li>
            <li>{plan.counts.kept} kept unchanged</li>
          </ul>
          {plan.counts.sections && (
            <ul className="small" data-testid="restore-sections">
              <li>
                Master prompts: {plural(plan.counts.sections.promptVersions.added, 'version')} added, {plan.counts.sections.promptVersions.alreadyPresent} already here; {plan.counts.sections.promptActivations.restored} active choice(s) restored, {plan.counts.sections.promptActivations.kept} kept as they are on this device
              </li>
              <li>
                Loop configurations: {plan.counts.sections.loops.added} added as new drafts (not started), {plan.counts.sections.loops.kept} kept unchanged
              </li>
              {plan.counts.sections.sessionTabPreferences && <li>Session-tab preferences replaced</li>}
              {plan.counts.sections.schedulerSettings && <li>Research scheduling settings replaced</li>}
            </ul>
          )}
          {plan.replacedNames.length > 0 && (
            <div className="warning-text small" data-testid="restore-replaced">
              These projects on this device will be overwritten by the backup copy: {plan.replacedNames.join(', ')}.
            </div>
          )}
          <div className="row">
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void confirmRestore()}>
              Restore
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={reset}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
