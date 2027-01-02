/**
 * Job shortlist and drafts from the run panel (#370): compares the jobs the
 * owner brought with a candidate profile and saves drafts for the best ones on
 * this device. It opens no page, submits nothing and contacts nobody.
 *
 * The candidate profile is read only through the port, by its own service.
 * Nothing of it, and nothing of a job, goes into the run: only numbers.
 */
import { promptFingerprint } from '../research/loop/dispatch';
import { draftOf, type JobInbox, type JobInboxEntry } from '../jobsearch/inbox';
import type { MatchFact } from '../jobsearch/match';
import { buildShortlist } from '../jobsearch/shortlist';
import { AgentError } from '../shared/types/results';
import type { RecordCapability, RecordSource } from './types';

export const DRAFT_KINDS = ['cover_letter', 'cv'] as const;
export const LANGUAGES = ['en', 'fr', 'es', 'de', 'it', 'ar'] as const;
export const MAX_DRAFTS = 10;

export interface JobShortlistSettings {
  profileId: string;
  /** For the best jobs of the shortlist. 0: only compare. */
  drafts: number;
  kind: (typeof DRAFT_KINDS)[number];
  language: (typeof LANGUAGES)[number];
}

export interface JobShortlistPort {
  inbox: Pick<JobInbox, 'get' | 'openWith'>;
  profiles(): Promise<{ id: string; name: string }[]>;
  facts(profileId: string): Promise<MatchFact[]>;
  /** Saves a draft from verified facts, or says why there is none. */
  saveDraft(profileId: string, draft: Pick<JobShortlistSettings, 'kind' | 'language'> & { role: string; employer: string; listing: string }): Promise<'saved' | 'exists' | 'unsupported'>;
  /** Jobs the owner applied to, or may have. */
  applied(): Promise<readonly string[]>;
  /** `YYYY-MM-DD` in the owner's time zone. */
  today(): string;
}

const NO_PROFILE = 'Create a candidate profile on the Applications page first.';
const NO_JOBS = 'Bring at least one job on the Applications page first. The list is kept until the browser closes.';
const state = (message: string) => new AgentError('INVALID_STATE', message, false);

export function parseJobSettings(input: unknown): { ok: true; settings: JobShortlistSettings } | { ok: false; errors: string[] } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, errors: ['The settings are not valid.'] };
  const { profileId, drafts = 3, kind = 'cover_letter', language = 'en', ...rest } = input as Record<string, unknown>;
  const errors = Object.keys(rest).map((k) => `Unknown setting: ${k.slice(0, 40)}.`);
  if (typeof profileId !== 'string' || !profileId || profileId.length > 100) errors.push('Choose a candidate profile.');
  if (!Number.isInteger(drafts) || (drafts as number) < 0 || (drafts as number) > MAX_DRAFTS) errors.push(`Drafts: a whole number from 0 to ${MAX_DRAFTS}.`);
  if (!DRAFT_KINDS.includes(kind as never)) errors.push('Choose cover letters or CVs.');
  if (!LANGUAGES.includes(language as never)) errors.push('Choose a draft language.');
  return errors.length ? { ok: false, errors } : { ok: true, settings: { profileId, drafts, kind, language } as JobShortlistSettings };
}

export function jobShortlist(p: JobShortlistPort): RecordCapability<JobShortlistSettings> {
  const jobsOf = async (profileId: string): Promise<{ entry: JobInboxEntry; source: RecordSource }> => {
    const profile = (await p.profiles()).find((x) => x.id === profileId);
    if (!profile) throw state('The candidate profile is not there any more. Choose another one.');
    const entry = await p.inbox.get(profileId);
    if (!entry?.listings.length) throw state(NO_JOBS);
    const n = entry.listings.length;
    return { entry, source: { key: promptFingerprint(JSON.stringify([profileId, entry])), series: profileId, label: `${n} ${n === 1 ? 'job' : 'jobs'} you brought`, detail: `Candidate profile: ${profile.name}` } };
  };
  return {
    id: 'job_shortlist',
    description: 'Compares the jobs you brought on the Applications page with your verified facts, and saves drafts for the best ones on this device.',
    actions: ['observe'],
    availability: async () => {
      const profiles = await p.profiles();
      if (!profiles.length) return { ok: false, reason: 'not_configured', message: NO_PROFILE };
      const lists = await Promise.all(profiles.map((x) => p.inbox.get(x.id)));
      return lists.some((l) => l?.listings.length) ? { ok: true } : { ok: false, reason: 'not_configured', message: NO_JOBS };
    },
    parseSettings: parseJobSettings,
    itemMs: (s) => 2_000 + s.drafts * 500,
    plan: (s) => ({
      steps: [
        'Compares each job with your verified facts and the ranking preferences on the Applications page. No model is used.',
        'Leaves out jobs that are closed, excluded by you, or that you already applied to, with the reason on the Applications page.',
        s.drafts === 0 ? 'Makes no draft.' : `Saves at most ${s.drafts} ${s.kind === 'cv' ? 'CV' : 'cover letter'} ${s.drafts === 1 ? 'draft' : 'drafts'} for the best jobs, from verified facts only. A job with a warning gets none, and a draft you already have stays.`,
        'Opens no page, uses no tab, fills in no form and applies to nothing.',
      ],
      localDrafts: [...(s.drafts ? ['Drafts, in the candidate profile'] : []), 'Numbers of this run'],
      externalWrites: [],
    }),
    records: {
      open: 'applications',
      source: async (s) => (await jobsOf(s.profileId)).source,
      prepare: async (s, { signal, source }) => {
        const { entry, source: now } = await jobsOf(s.profileId);
        if (now.key !== source) throw new AgentError('APPROVAL_STALE', 'The jobs were changed after the review. Review the run again.', false);
        const [facts, applied] = await Promise.all([p.facts(s.profileId), p.applied()]);
        const list = buildShortlist({ ...entry, facts, applied, today: p.today() });
        const drafts = { saved: 0, exists: 0, unsupported: 0 };
        for (const job of list.jobs.slice(0, s.drafts)) {
          signal.throwIfAborted();
          drafts[await p.saveDraft(s.profileId, { kind: s.kind, language: s.language, ...draftOf(job.group.primary) })]++;
        }
        await p.inbox.openWith(s.profileId);
        return {
          counts: [
            { label: 'Jobs on the shortlist', count: list.jobs.length },
            { label: 'Jobs to check first', count: list.review.length },
            { label: 'Jobs left out', count: list.suppressed.length },
            { label: 'Possible duplicates to decide', count: list.possibleDuplicates.length },
            ...(s.drafts ? [
              { label: 'Drafts saved', count: drafts.saved },
              { label: 'Drafts you already had', count: drafts.exists },
              { label: 'Jobs without a draft, because no verified fact supports one', count: drafts.unsupported },
            ] : []),
          ],
        };
      },
    },
  };
}
