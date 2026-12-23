import { useCallback, useEffect, useRef, useState } from 'react';
import type { CandidateView } from '../../candidate/service';
import type { CandidateProfile } from '../../candidate/types';
import { request } from '../api/client';
import { DraftCard, SavedDrafts } from '../components/candidate/DraftsCard';
import { FactsCard } from '../components/candidate/FactsCard';
import { FilesCard, ImportCard } from '../components/candidate/FilesCard';
import { errText, saveFile, type Run } from '../components/candidate/labels';
import { ConfirmedExportButton, LOCAL_STORAGE_NOTE } from '../components/ExportWarning';
import { Button, Card, Input, Select } from '../components/primitives';

/** Applications (#342): the owner's candidate profile and the drafts made from it. Nothing here is sent anywhere. */
export function ApplicationsPage() {
  const [profiles, setProfiles] = useState<CandidateProfile[]>([]);
  const [profileId, setProfileId] = useState('');
  const [view, setView] = useState<CandidateView | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  /** The profile on screen: a slow answer for another one is dropped, never shown under this name. */
  const wanted = useRef('');

  const show = useCallback(async (id: string) => {
    wanted.current = id;
    setProfileId(id);
    setView((v) => (v?.profile.id === id ? v : null));
    if (!id) return;
    const v = await request({ type: 'candidateProfileGet', profileId: id });
    if (wanted.current === id) setView(v);
  }, []);
  const reload = useCallback(
    async (prefer: string) => {
      const list = await request({ type: 'candidateProfiles' });
      setProfiles(list);
      await show(list.some((p) => p.id === prefer) ? prefer : list[0]?.id ?? '');
    },
    [show],
  );
  useEffect(() => void reload('').catch((e: unknown) => setError(errText(e))), [reload]);

  const run: Run = async (fn) => {
    try {
      await fn();
      setError('');
      await reload(wanted.current);
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    }
  };
  const create = () =>
    void run(async () => {
      wanted.current = (await request({ type: 'candidateProfileCreate', name })).id;
      setName('');
    });

  return (
    <div className="stack">
      <Card title="Candidate profile">
        <div className="muted small">Kept apart from the CRM, tasks, logs and diagnostics. Nothing is sent to a model, a site or an employer.</div>
        <div className="muted small">{LOCAL_STORAGE_NOTE}</div>
        {profiles.length > 0 && (
          <Select value={profileId} onChange={(e) => void show(e.target.value).catch((err: unknown) => setError(errText(err)))} aria-label="Candidate profile">
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        )}
        {view && (
          <div className="row wrap">
            <ConfirmedExportButton onExport={() => void run(() => request({ type: 'candidateExport', profileId: view.profile.id }).then((r) => saveFile(r.name, r.json, 'application/json')))}>Export profile</ConfirmedExportButton>
            <Button
              size="sm"
              variant="danger"
              onClick={() => confirm(`Permanently delete the profile “${view.profile.name}” with its facts, file references and drafts?`) && void run(() => request({ type: 'candidateProfileDelete', profileId: view.profile.id }))}
            >
              Delete profile
            </Button>
          </div>
        )}
        <div className="row">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name of a new profile" aria-label="New profile name" />
          <Button onClick={create} disabled={!name.trim()}>
            Create
          </Button>
        </div>
        {error && <div className="result-error small" role="alert">{error}</div>}
      </Card>
      {view && (
        // Keyed by profile: a half-written fact or draft never carries over to another candidate.
        <div className="stack" key={view.profile.id}>
          <FactsCard view={view} run={run} />
          <FilesCard view={view} run={run} />
          <ImportCard view={view} run={run} />
          <DraftCard view={view} run={run} />
          <SavedDrafts view={view} run={run} />
        </div>
      )}
    </div>
  );
}
