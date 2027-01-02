/** Job shortlist from the run panel (#370): real engine, candidate service, matching and inbox. Synthetic people and jobs only. */
import { beforeEach, describe, expect, it } from 'vitest';
import { jobShortlist, type JobShortlistPort } from '../../src/capabilities/jobShortlist';
import type { CapabilityRunView } from '../../src/capabilities/types';
import { CandidateService } from '../../src/candidate/service';
import { CandidateStore, openCandidateDatabase } from '../../src/candidate/store';
import { appliedJobKeys } from '../../src/jobsearch/application/submission';
import { JobInbox } from '../../src/jobsearch/inbox';
import { jobKeys, groupListings } from '../../src/jobsearch/duplicates';
import { JOB_SOURCES } from '../../src/jobsearch/sources';
import { importListings } from '../../src/jobsearch/sources/importer';
import { matchFacts } from '../../src/ui/components/candidate/jobFacts';
import { memoryArea, over, world, type World } from '../capabilityFixtures';

const TODAY = '2027-01-02';
const MARK = 'zqxmarker';
const job = (title: string, more = '') => `Title: ${title}\nEmployer: Example ${title} Ltd\nLocation: Zurich\n${more}Requirements\n- Python`;
const read = (...jobs: string[]) => importListings({ source: JOB_SOURCES.find((s) => s.id === 'indeed')!, market: 'europe', content: jobs.join('\n---\n'), retrievedAt: TODAY }).listings;

let n = 0;
let w: World;
let candidate: CandidateService;
let inbox: JobInbox;
let profileId: string;
let local: ReturnType<typeof memoryArea>;
let port: JobShortlistPort;

beforeEach(async () => {
  const db = await openCandidateDatabase(`capability-jobs-${++n}`);
  candidate = new CandidateService({ store: new CandidateStore(async () => db) });
  const session = memoryArea();
  local = memoryArea();
  inbox = new JobInbox({ ...session, remove: async (k) => void session.data.delete(k) });
  port = { inbox, profiles: () => candidate.profiles(), facts: async (id) => matchFacts(await candidate.view(id)), saveDraft: (id, d) => candidate.prepareDraft(id, d), applied: () => appliedJobKeys(local), today: () => TODAY };
  w = await world({ capabilities: [jobShortlist(port)] });
  profileId = (await candidate.createProfile(`Alex ${MARK}`)).id;
  const fact = await candidate.saveFact(profileId, { kind: 'skill', texts: { en: 'Python' }, effectiveDate: '2020-01-01', uses: ['cv', 'cover_letter'], source: { kind: 'owner', note: 'records' } });
  await candidate.verifyFact(profileId, fact.id, fact.revision);
});

const bring = (...jobs: string[]) => inbox.put(profileId, { listings: read(...jobs), preferences: {} });
const review = (settings: object = {}, on = w.runs) => w.review(['/'], 'alpha', { profileId, drafts: 2, ...settings }, on, 'job_shortlist');
const codeOf = (p: Promise<unknown>) => p.then(() => 'none', (e: { code?: string }) => e.code);
const count = (v: CapabilityRunView, label: string) => v.prepared!.counts.find((c) => c.label === label)?.count;
const drafts = async () => (await candidate.view(profileId)).drafts.map((d) => d.role).sort();
const run = async (settings?: object): Promise<CapabilityRunView> => {
  const { ref } = await review(settings);
  await w.runs.start(ref);
  return w.until(ref.planId, over);
};

describe('job shortlist from the run panel', () => {
  it('says what is missing, and refuses settings it does not know', async () => {
    const availability = async () => (await w.runs.overview()).capabilities.find((c) => c.id === 'job_shortlist')!.availability;
    expect(await availability()).toMatchObject({ ok: false, message: expect.stringContaining('Bring at least one job') });
    await bring(job('Alpha'));
    expect(await availability()).toEqual({ ok: true });
    for (const s of [{ profileId: '' }, { drafts: 11 }, { drafts: NaN }, { kind: 'email' }, { language: 'xx' }, { apply: true }]) expect(await codeOf(review(s))).toBe('INVALID_ACTION');
    expect(await codeOf(review({ profileId: 'another' }))).toBe('INVALID_STATE');
  });

  it('shortlists, saves drafts for the best jobs and leads to them, without a tab', async () => {
    await bring(job('Alpha'), job('Beta'), job('Gamma'), job('Closed', 'Deadline: 2026-12-01\n'));
    const r = await review();
    expect(r.source).toContain(`Alex ${MARK}`);
    expect(await drafts()).toEqual([]);
    await w.runs.start(r.ref);
    const v = await w.until(r.ref.planId, over);
    expect(v).toMatchObject({ status: 'finished', prepared: { open: 'applications', source: '4 jobs you brought' } });
    expect([count(v, 'Jobs on the shortlist'), count(v, 'Jobs left out'), count(v, 'Drafts saved')]).toEqual([3, 1, 2]);
    expect(await drafts()).toHaveLength(2);
    expect(await inbox.last()).toBe(profileId);
    expect(w.visits).toEqual([]);
    // Neither the person nor a job is kept with the run.
    const kept = JSON.stringify([v, [...w.area.data.values()], await w.recovery.load(v.planId)]);
    for (const secret of [MARK, 'Example Alpha', 'Python', 'Zurich']) expect(kept).not.toContain(secret);
  });

  it('makes the same draft once, and none for an applied job, a job with a warning or without a supporting fact', async () => {
    await bring(job('Alpha'), job('Beta'), job('Fee', 'Description: You must pay a registration fee of 50 EUR.\n'));
    const [applied] = groupListings(read(job('Beta'))).groups;
    await local.set({ jobApplications: { version: 1, records: [{ id: 'a', status: 'submitting', jobKeys: jobKeys(applied!) }] } });
    const first = await run({ drafts: 10 });
    expect([count(first, 'Drafts saved'), count(first, 'Jobs to check first'), count(first, 'Jobs left out')]).toEqual([1, 1, 1]);
    expect(await drafts()).toEqual(['Alpha']);
    // An application that is being sent now is not touched.
    expect(JSON.parse(local.data.get('jobApplications')!)).toMatchObject({ records: [{ status: 'submitting' }] });
    w.clock.now += 1;
    const again = await run({ drafts: 10 });
    expect([count(again, 'Drafts saved'), count(again, 'Drafts you already had')]).toEqual([0, 1]);
    expect(again.prepared!.counts.find((c) => c.label === 'Drafts saved')!.before).toBe(1);
    expect(await drafts()).toEqual(['Alpha']);
    const german = await run({ language: 'de' });
    expect(count(german, 'Jobs without a draft, because no verified fact supports one')).toBe(1);
  });

  it('does not start on a list that was changed after the review, and stops when it changes later', async () => {
    await bring(job('Alpha'));
    const one = await review();
    await bring(job('Alpha'), job('Beta'));
    expect(await codeOf(w.runs.start(one.ref))).toBe('APPROVAL_STALE');
    const two = await review();
    // The plan is checked right before the work: the list changes just then.
    const covers = w.service.covers.bind(w.service);
    w.service.covers = async (...a) => (await bring(job('Gamma')), covers(...a));
    await w.runs.start(two.ref);
    expect(await w.until(two.ref.planId, over)).toMatchObject({ status: 'stopped', message: expect.stringContaining('changed after the review') });
    expect(await drafts()).toEqual([]);
  });

  it('goes on after the worker stopped between two drafts, and repeats none', async () => {
    await bring(job('Alpha'), job('Beta'));
    const { ref } = await review();
    const save = port.saveDraft;
    let calls = 0;
    await new Promise<void>((second) => {
      port.saveDraft = (...a) => (++calls === 2 ? (second(), new Promise(() => undefined)) : save(...a));
      void w.runs.start(ref);
    });
    port.saveDraft = save;
    expect(await drafts()).toHaveLength(1);
    const next = w.create();
    await next.wake();
    const v = await w.until(ref.planId, over, next);
    expect([count(v, 'Drafts saved'), count(v, 'Drafts you already had')]).toEqual([1, 1]);
    expect(await drafts()).toEqual(['Alpha', 'Beta']);
  });
});
