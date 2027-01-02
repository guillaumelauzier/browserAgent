import { useCallback, useEffect, useRef, useState } from 'react';
import type { CandidateView } from '../../candidate/service';
import type { CandidateProfile, DraftInput } from '../../candidate/types';
import { JobInbox, type JobInboxEntry } from '../../jobsearch/inbox';
import { request } from '../api/client';
import { DraftCard, SavedDrafts } from '../components/candidate/DraftsCard';
import { FactsCard } from '../components/candidate/FactsCard';
import { FilesCard, ImportCard } from '../components/candidate/FilesCard';
import { FormFillCard, type JobToApply } from '../components/candidate/FormFillCard';
import { AnswersCard, JobsCard } from '../components/candidate/JobsCard';
import { errText, saveFile, type Run } from '../components/candidate/labels';
import { ApplicationsCard } from '../components/jobs/ApplicationsCard';
import { useApplications } from '../components/jobs/applications';
import { ConfirmedExportButton, LOCAL_STORAGE_NOTE } from '../components/ExportWarning';
import { Button, Card, Input, Select } from '../components/primitives';

const inbox = () => new JobInbox(chrome.storage.session);

/** Applications (#342, #362): the owner's candidate profile, the jobs compared with it and the drafts made from it. Only the form card touches a page, after the owner approved it (#363, #364). */
export function ApplicationsPage() {
  const [profiles, setProfiles] = useState<CandidateProfile[]>([]);
  const [profileId, setProfileId] = useState('');
  const [view, setView] = useState<CandidateView | null>(null);
  const [name, setName] = useState('');
  /** The jobs kept for the profile on screen. */
  const [kept, setKept] = useState<JobInboxEntry>();
  const [error, setError] = useState('');
  /** The job a new draft starts from. A new number starts a new draft form. */
  const [job, setJob] = useState<{ n: number; profileId: string; data: Partial<DraftInput> } | null>(null);
  /** The job whose form is being filled in, for one profile. */
  const [apply, setApply] = useState<{ n: number; profileId: string; job: JobToApply } | null>(null);
  const applications = useApplications();
  const draftJob = job && job.profileId === profileId ? job : null;
  /** The profile on screen: a slow answer for another one is dropped, never shown under this name. */
  const wanted = useRef('');

  const show = useCallback(async (id: string) => {
    wanted.current = id;
    setProfileId(id);
    setView((v) => (v?.profile.id === id ? v : null));
    if (!id) return;
    const [v, jobs] = await Promise.all([request({ type: 'candidateProfileGet', profileId: id }), inbox().get(id).catch(() => undefined)]);
    if (wanted.current !== id) return;
    setKept(jobs);
    setView(v);
  }, []);
  const reload = useCallback(
    async (prefer: string) => {
      const list = await request({ type: 'candidateProfiles' });
      setProfiles(list);
      await show(list.some((p) => p.id === prefer) ? prefer : list[0]?.id ?? '');
    },
    [show],
  );
  useEffect(() => void inbox().last().catch(() => undefined).then((id) => reload(id ?? '')).catch((e: unknown) => setError(errText(e))), [reload]);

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
        <div className="muted small">Kept apart from the CRM, tasks, logs and diagnostics. Nothing is sent to a model. A form on an employer’s site receives only the answers you approve for it.</div>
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
              onClick={() => confirm(`Permanently delete the profile “${view.profile.name}” with its facts, file references and drafts?`) && void run(() => request({ type: 'candidateProfileDelete', profileId: view.profile.id }).then(() => inbox().remove(view.profile.id)))}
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
          <JobsCard view={view} applied={applications.applied} kept={kept} onKeep={(e) => inbox().put(view.profile.id, e)} onDraft={(data) => setJob({ n: (job?.n ?? 0) + 1, profileId: view.profile.id, data })} onApply={(j) => setApply({ n: (apply?.n ?? 0) + 1, profileId: view.profile.id, job: j })} />
          {apply?.profileId === view.profile.id && <FormFillCard key={apply.n} view={view} job={apply.job} onChanged={applications.reload} onClose={() => setApply(null)} />}
          <DraftCard key={draftJob?.n ?? 0} view={view} run={run} job={draftJob?.data} />
          <AnswersCard view={view} />
          <SavedDrafts view={view} run={run} onEdit={(data) => setJob({ n: (job?.n ?? 0) + 1, profileId: view.profile.id, data })} />
        </div>
      )}
      <ApplicationsCard applications={applications} />
    </div>
  );
}
