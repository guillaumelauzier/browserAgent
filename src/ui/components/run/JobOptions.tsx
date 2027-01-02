import { useEffect, useState } from 'react';
import type { JobShortlistSettings } from '../../../capabilities/jobShortlist';
import { request } from '../../api/client';
import { LANGUAGE_LABEL } from '../candidate/labels';
import { Field, Input, Select } from '../primitives';

export interface JobForm { profileId: string; drafts: string; kind: JobShortlistSettings['kind']; language: JobShortlistSettings['language'] }
export const NO_JOB: JobForm = { profileId: '', drafts: '3', kind: 'cover_letter', language: 'en' };
export const jobFormOf = (settings: unknown): JobForm => {
  const s = (settings ?? {}) as Partial<JobShortlistSettings>;
  return { profileId: s.profileId ?? '', drafts: String(s.drafts ?? 3), kind: s.kind ?? 'cover_letter', language: s.language ?? 'en' };
};
/** Settings of the run; the background checks them. */
export const jobSettings = (f: JobForm): unknown => ({ profileId: f.profileId, drafts: f.drafts.trim() ? Number(f.drafts) : NaN, kind: f.kind, language: f.language });

/** What a job shortlist works on (#370). */
export function JobOptions({ value, onChange }: { value: JobForm; onChange: (patch: Partial<JobForm>) => void }) {
  const [profiles, setProfiles] = useState<{ id: string; name: string }[]>();
  useEffect(() => void request({ type: 'candidateProfiles' }).then(setProfiles, () => setProfiles([])), []);
  return (
    <>
      <Field label="Candidate profile" hint={profiles?.length === 0 ? 'There is none. Create one on the Applications page.' : undefined}>
        <Select value={profiles?.some((p) => p.id === value.profileId) ? value.profileId : ''} onChange={(e) => onChange({ profileId: e.target.value })}>
          <option value="">Choose a profile</option>
          {profiles?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
      </Field>
      <div className="grid-2">
        <Field label="Drafts for the best jobs, at most"><Input type="number" min={0} max={10} value={value.drafts} onChange={(e) => onChange({ drafts: e.target.value })} /></Field>
        <Field label="Kind of draft"><Select value={value.kind} onChange={(e) => onChange({ kind: e.target.value as JobForm['kind'] })}>
          <option value="cover_letter">Cover letter</option><option value="cv">CV</option>
        </Select></Field>
      </div>
      <Field label="Draft language"><Select value={value.language} onChange={(e) => onChange({ language: e.target.value as JobForm['language'] })}>
        {Object.entries(LANGUAGE_LABEL).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
      </Select></Field>
    </>
  );
}
