/**
 * The candidate profile (#342) connected to job matching (#362) and form
 * answers (#363), through the real service and store. Synthetic people,
 * employers and links only; expected results are written out by hand.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CandidateService, type CandidateView } from '../../src/candidate/service';
import { CandidateStore, openCandidateDatabase } from '../../src/candidate/store';
import type { FactInput } from '../../src/candidate/types';
import { planStep, type FormPage } from '../../src/jobsearch/application/draft';
import type { FormField } from '../../src/jobsearch/application/fields';
import { buildShortlist } from '../../src/jobsearch/shortlist';
import { JOB_SOURCES } from '../../src/jobsearch/sources';
import { importListings } from '../../src/jobsearch/sources/importer';
import { formAnswers, matchFacts } from '../../src/ui/components/candidate/jobFacts';
import { AnswersCard, JobsCard, type JobForDraft } from '../../src/ui/components/candidate/JobsCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const TODAY = '2026-12-23';
const HASH = 'a'.repeat(64);
let n = 0;
let service: CandidateService;
let profileId: string;
beforeEach(async () => {
  const db = await openCandidateDatabase(`candidate-jobs-${++n}`);
  service = new CandidateService({ store: new CandidateStore(async () => db) });
  profileId = (await service.createProfile('Alex Synthetic')).id;
});

const input = (kind: FactInput['kind'], texts: string | FactInput['texts'], over: Partial<FactInput> = {}): FactInput => ({ kind, texts: typeof texts === 'string' ? { en: texts } : texts, effectiveDate: '2020-01-01', uses: ['application_form'], source: { kind: 'owner', note: 'My records' }, ...over });
async function add(kind: FactInput['kind'], texts: string | FactInput['texts'], over: Partial<FactInput> = {}, verify = true): Promise<string> {
  const f = await service.saveFact(profileId, input(kind, texts, over));
  if (verify) await service.verifyFact(profileId, f.id, f.revision);
  return f.id;
}
const view = (): Promise<CandidateView> => service.view(profileId);
const read = (content: string) => importListings({ source: JOB_SOURCES.find((s) => s.id === 'indeed')!, market: 'europe', content, retrievedAt: TODAY }).listings;
async function requirements(...lines: string[]) {
  const s = buildShortlist({ listings: read(`Title: Engineer\nEmployer: Example Ltd\nRequirements\n${lines.map((l) => `- ${l}`).join('\n')}`), facts: matchFacts(await view()), preferences: {}, today: TODAY });
  return [...s.jobs, ...s.review][0]!.match.requirements;
}
const statuses = async (...lines: string[]) => (await requirements(...lines)).map((r) => r.status);

describe('facts as evidence for a job', () => {
  it('a verified skill supports a requirement; the same skill unverified does not', async () => {
    const id = await add('skill', 'Python, 5 years', {}, false);
    expect(await statuses('Python')).toEqual(['uncertain']);
    await service.verifyFact(profileId, id, 1);
    expect(await requirements('Python')).toMatchObject([{ status: 'met', evidence: [id] }]);
    expect(await statuses('3 years of Python', '8 years of Python')).toEqual(['met', 'no_evidence']);
  });
  it('withholds mixed durations, negated facts and alternative language levels from a definite match', async () => {
    await add('skill', 'Python, Kubernetes 8 years');
    await add('skill', 'No Rust');
    await add('language', 'German B2');
    expect(await statuses('5 years Python', 'Rust', 'English C1 or German B2')).toEqual(['uncertain', 'no_evidence', 'uncertain']);
  });
  it('a correction takes the evidence away until it is verified again', async () => {
    const id = await add('skill', 'Python');
    await service.saveFact(profileId, input('skill', 'Python and SQL'), { id, revision: 1 });
    expect(await statuses('Python')).not.toContain('met');
  });
  it('a sentence that only mentions the word asks for a look', async () => {
    const id = await add('employment', 'Taught the Kubernetes course at Example College for two terms');
    expect(await requirements('Kubernetes in production', 'Terraform')).toMatchObject([
      { status: 'uncertain', evidence: [id], note: 'Your facts mention “kubernetes”. Check whether that covers it.' },
      { status: 'no_evidence', evidence: [] },
    ]);
  });
  it('reads language levels, also for a listing in another language', async () => {
    await add('language', 'German B2, French C1');
    await add('language', 'English, native');
    expect(await statuses('Deutsch C1', 'Deutsch B1', 'Français B2', 'Englisch C2', 'Italian')).toEqual(['no_evidence', 'met', 'met', 'met', 'no_evidence']);
  });
  it('never uses eligibility, pay, place or contact facts, and leaves eligibility to the owner', async () => {
    await add('work_eligibility', 'Work permit for Exampleland');
    await add('compensation', 'Python');
    await add('location', 'Python');
    await add('contact', 'Python');
    expect(matchFacts(await view())).toEqual([]);
    expect(await statuses('Work permit required', 'Python')).toEqual(['uncertain', 'no_evidence']);
  });
});

describe('answers for application forms', () => {
  it('takes only verified, permitted answers in the language of the form', async () => {
    const email = await add('contact', 'alex@example.test');
    const city = await add('contact', { en: 'City: Zurich', de: 'Ort: Zürich' });
    const hidden = await add('contact', 'Phone: +41 00 000 00 00', { uses: ['cv'] });
    const open = await add('contact', 'Phone: +41 00 000 00 01', {}, false);
    const later = await add('contact', 'Street: Example Road 1', { effectiveDate: '2099-01-01' });
    const prose = await add('skill', 'Copy editing');
    const permit = await add('work_eligibility', 'Work permit: yes');
    const pay = await add('contact', 'Salary: 100000');
    const en = formAnswers(await view(), 'en', TODAY);
    expect(en.facts.map((f) => [f.id, f.key, f.value])).toEqual(expect.arrayContaining([[email, 'email', 'alex@example.test'], [city, 'city', 'Zurich']]));
    expect(en.facts).toHaveLength(2);
    expect(Object.fromEntries(en.open.map((o) => [o.factId, o.problem]))).toEqual({ [open]: 'unverified', [later]: 'not_yet_effective', [prose]: 'no_label', [permit]: 'owner_answers', [pay]: 'owner_answers' });
    expect(JSON.stringify(en)).not.toContain(hidden);
    const de = formAnswers(await view(), 'de', TODAY);
    expect(de.facts.map((f) => f.value)).toEqual(['Zürich']);
    expect(de.open).toContainEqual({ factId: email, problem: 'no_wording' });
  });
  it('fills a form plan from the profile, and a changed file is no longer offered', async () => {
    await add('contact', 'Email: alex@example.test');
    await add('contact', 'Preferred editor: Example Edit');
    const cv = await service.saveAttachment(profileId, 'cv', { name: 'alex-cv.pdf', size: 3, sha256: HASH });
    const field = (label: string, kind: FormField['kind'] = 'text'): FormField => ({ ref: label, key: label, kind, label, value: '', required: true });
    const page: FormPage = { url: 'https://careers.example.test/apply', title: 'Example Ltd', text: 'Engineer', fields: [field('E-Mail'), field('Preferred editor'), field('Salary expectation'), field('Resume', 'file')], buttons: [] };
    const target = { employer: 'Example Ltd', title: 'Engineer', origins: ['https://careers.example.test'], applicantEmail: 'alex@example.test', mode: 'assisted' as const };
    const plan = async () => {
      const a = formAnswers(await view(), 'en', TODAY);
      return planStep(page, target, a.facts, a.documents).entries.map((e) => [e.action, e.after]);
    };
    expect(await plan()).toEqual([['fill', 'alex@example.test'], ['fill', 'Example Edit'], ['owner', undefined], ['owner', 'alex-cv.pdf']]);
    await service.checkAttachment(profileId, cv.id, 'b'.repeat(64));
    expect((await plan())[3]).toEqual(['owner', undefined]);
  });
});

describe('Applications page cards', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name)!;
  const click = (name: string) => act(async () => button(name).click());
  const paste = async (text: string) => {
    const area = host.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text);
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Compare with my facts');
  };
  const at = (id: string) => host.querySelector(`[data-testid="${id}"]`)?.textContent ?? '';

  it('ranks jobs by the facts, names the evidence and hands one to a draft', async () => {
    await add('skill', 'Python');
    const onDraft = vi.fn<(j: JobForDraft) => void>();
    const v = await view();
    await act(async () => root.render(<JobsCard view={v} onDraft={onDraft} onApply={() => undefined} />));
    await paste('Title: Gardener\nEmployer: Sample Parks\nRequirements\n- Pruning\n---\nTitle: Data Engineer\nEmployer: Example Ltd\nRequirements\n- Python');
    const jobs = [...host.querySelectorAll('[data-testid="job-shortlist"] summary')].map((s) => s.textContent);
    expect(jobs).toEqual(['Data Engineer · Example Ltd Good match', 'Gardener · Sample Parks Gaps']);
    expect(at('job-requirements')).toContain('Python Supported From: Python');
    await click('Use for a draft');
    expect(onDraft).toHaveBeenCalledWith({ role: 'Data Engineer', employer: 'Example Ltd', listing: '- Python' });
  });
  it('sets a suspicious job apart, shows an expired one as left out and asks about a possible duplicate', async () => {
    const v = await view();
    await act(async () => root.render(<JobsCard view={v} onDraft={() => undefined} onApply={() => undefined} />));
    await paste('Title: Clerk\nEmployer: Example Ltd\nPlease pay a registration fee of 50 EUR.\n---\nTitle: Porter\nEmployer: Sample Inn\nDeadline: 2020-01-31\n---\nTitle: Senior Baker\nEmployer: Example Bakery\nRequirements\n- Bread\n---\nTitle: Senior Baker\nEmployer: Example Bakery\nLocation: Bern\nRequirements\n- Cake');
    expect(at('job-review')).toContain('Asks the applicant for money');
    expect(host.querySelector('[aria-label="Left out"]')!.textContent).toContain('Porter · Sample Inn: Closed on 2020-01-31.');
    expect(at('job-duplicate')).toContain('Same job?');
    await click('Different jobs');
    expect(at('job-duplicate')).toBe('');
    await click('Clear jobs');
    expect(at('job-review')).toBe('');
  });

  it('filters published language and sponsorship and keeps a conflicting source entry manual', async () => {
    await add('skill', 'Python');
    const v = await view();
    const onApply = vi.fn();
    await act(async () => root.render(<JobsCard view={v} onDraft={() => undefined} onApply={onApply} />));
    await paste([
      'Job ID: A1\nTitle: Engineer\nEmployer: Example Studio\nLanguage: English\nSponsorship: Yes\nRequirements:\n- Python',
      'Job ID: B1\nTitle: Analyst\nEmployer: Example Data\nLanguage: German\nSponsorship: No\nRequirements:\n- Python',
      'Job ID: C1\nTitle: Developer\nEmployer: Example Labs\nLanguage: English\nRequirements:\n- Python',
    ].join('\n---\n'));
    const label = (name: string) => [...host.querySelectorAll('label')].find((item) => item.textContent?.startsWith(name))!;
    const language = label('Language named in the listing').querySelector('select')!;
    await act(async () => {
      language.value = 'en';
      language.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => label('Require advertised visa sponsorship').querySelector('input')!.click());
    expect(at('job-shortlist')).toContain('Example Studio');
    expect(at('job-review')).toContain('Confirm the visa sponsorship');
    expect(host.querySelector('[aria-label="Left out"]')?.textContent).toContain('Example Data');

    await paste('Job ID: A1\nTitle: Engineer\nEmployer: Sample Studio\nLanguage: English\nSponsorship: Yes');
    const conflict = [...host.querySelectorAll('[data-testid="job-review"] details')].find((job) => job.textContent?.includes('Example Studio'))!;
    expect(conflict.textContent).toContain('conflicting application details');
    expect(host.textContent).not.toContain('Sample Studio');
    const apply = [...conflict.querySelectorAll('button')].find((item) => item.textContent === 'Fill in its form')!;
    await act(async () => apply.click());
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ employer: 'Example Studio', manualReason: expect.any(String) }));
  });
  it('says why nothing was read, and keeps the text', async () => {
    const v = await view();
    await act(async () => root.render(<JobsCard view={v} onDraft={() => undefined} onApply={() => undefined} />));
    await paste('Just some words');
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('Title or employer is missing.');
    expect(host.querySelector('textarea')!.value).toBe('Just some words');
  });
  it('lists the approved answers and what is still open', async () => {
    await add('contact', 'City: Zurich');
    await add('skill', 'Copy editing');
    const v = await view();
    await act(async () => root.render(<AnswersCard view={v} />));
    expect(at('form-answers')).toContain('City: Zurich');
    expect(at('form-open')).toContain('Copy editing: Write it as “Label: answer”');
  });
});
