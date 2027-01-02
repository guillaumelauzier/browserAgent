/**
 * Source contract and imports (#365, #366). Every file is synthetic and in a
 * general format (JobPosting data, CSV, copied text): this does not show that a
 * provider's real pages are read, and nothing was opened or searched live.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decideJobAction } from '../../src/integrations/jobs/decide';
import { JOB_SOURCES as REGISTRY } from '../../src/integrations/jobs/registry';
import { groupListings } from '../../src/jobsearch/duplicates';
import type { JobListing, Market } from '../../src/jobsearch/listing';
import { assessPage, coverage, sourceOf, verifyEmployerPage, type SourcePage } from '../../src/jobsearch/sources/contract';
import { cantonsOf, filterListings } from '../../src/jobsearch/sources/filter';
import { importListings, MAX_IMPORT_LISTINGS } from '../../src/jobsearch/sources/importer';
import { JOB_SOURCES } from '../../src/jobsearch/sources';

const at = '2026-12-23';
const source = (id: string) => JOB_SOURCES.find((s) => s.id === id)!;
const load = (id: string, market: Market, file: string) => {
  const dir = market === 'canada' || market === 'uae' ? 'canada-uae' : 'europe';
  return importListings({ source: source(id), market, retrievedAt: at, content: readFileSync(join(import.meta.dirname, '../fixtures/jobs', dir, file), 'utf8') });
};
const first = (id: string, market: Market, file: string) => load(id, market, file).listings[0]!;

const PAIRS: [string, Market, string, object][] = [
  ['indeed', 'europe', 'indeed-europe.html', { title: 'Data Engineer', employer: 'Example Robotics GmbH', location: { raw: 'Berlin, BE', country: 'DE' }, deadline: { dates: ['2027-02-28'] }, salary: { min: 60000, max: 75000, currency: 'EUR', period: 'year' }, languages: [{ code: 'en', level: 'B2' }] }],
  ['linkedin', 'europe', 'linkedin-europe.txt', { remote: 'hybrid', requisitionId: 'REQ-12', canonicalUrl: 'https://careers.example.test/jobs/12', deadline: { status: 'none' } }],
  ['stepstone', 'europe', 'stepstone-europe.txt', { remote: 'onsite', salary: { min: 3200, max: 3800, currency: 'EUR', period: 'month' }, deadline: { dates: ['2027-03-15'] }, languages: [{ code: 'de', level: 'C1' }] }],
  ['eures', 'europe', 'eures-europe.csv', { sourceJobId: 'eu-1', languages: [{ code: 'it', level: 'B1' }], deadline: { dates: ['2027-04-01'] } }],
  ['wttj', 'europe', 'wttj-europe.html', { remote: 'remote', languages: [{ code: 'fr' }], salary: { min: 42000, currency: 'EUR', period: 'year' } }],
  ['jobs_ch', 'switzerland', 'jobs-ch-switzerland.txt', { remote: 'hybrid', salary: { min: 8500, currency: 'CHF', period: 'month', paymentsPerYear: 13 }, deadline: { dates: ['2027-02-28'] }, languages: [{ code: 'de', level: 'B2' }] }],
  ['jobup_ch', 'switzerland', 'jobup-switzerland.txt', { remote: 'hybrid', salary: { min: 85000, max: 95000, currency: 'CHF', period: 'year' }, deadline: { dates: ['2027-03-05'] } }],
  ['jobscout24', 'switzerland', 'jobscout24-switzerland.csv', { sourceJobId: 'js-9', salary: { min: 35, currency: 'CHF', period: 'hour' }, deadline: { dates: ['2027-03-31'] } }],
  ['job_room', 'switzerland', 'job-room-switzerland.txt', { salary: { min: 6200, currency: 'CHF', period: 'month' }, deadline: { dates: ['2027-04-12'] }, languages: [{ code: 'de', level: 'A2' }, { code: 'it', level: 'C1' }] }],
  ['indeed', 'switzerland', 'indeed-switzerland.json', { sourceJobId: 'ind-ch-4', salary: { min: 110000, max: 125000, currency: 'CHF', period: 'year' }, canonicalUrl: 'https://careers.example.test/jobs/12' }],
  ['indeed', 'canada', 'indeed-canada.html', { salary: { min: 70000, max: 82000, currency: 'CAD', period: 'year' }, sponsorship: 'unknown', relocation: 'unknown' }],
  ['linkedin', 'canada', 'linkedin-canada.txt', { salary: { min: 32, max: 36, currency: 'CAD', currencyBasis: 'market', period: 'hour' }, deadline: { dates: ['2027-03-05'] } }],
  ['jobbank', 'canada', 'job-bank-canada.txt', { salary: { min: 24.5, currency: 'CAD', period: 'hour' }, deadline: { dates: ['2027-02-10'] }, languages: [{ code: 'en' }, { code: 'fr' }] }],
  ['jobillico', 'canada', 'jobillico-canada.txt', { remote: 'hybrid', salary: { min: 58000, max: 64000, currency: 'CAD', period: 'year' }, deadline: { dates: ['2027-03-01'] } }],
  ['eluta', 'canada', 'eluta-canada.csv', { deadline: { status: 'unreadable', dates: [] }, relocation: 'offered' }],
  ['bayt', 'uae', 'bayt-uae.txt', { title: 'محاسب', salary: { min: 8000, max: 10000, currency: 'AED', period: 'month' }, deadline: { dates: ['2027-02-28'] }, languages: [{ code: 'en' }, { code: 'ar' }] }],
  ['naukrigulf', 'uae', 'naukrigulf-uae.html', { salary: { min: 12000, max: 15000, currency: 'AED', period: 'month' }, sponsorship: 'offered', relocation: 'unknown' }],
  ['gulftalent', 'uae', 'gulftalent-uae.csv', { deadline: { dates: ['2027-04-03'] }, sponsorship: 'unknown' }],
  ['linkedin', 'uae', 'linkedin-uae.txt', { warnings: [{ code: 'payment_request' }, { code: 'payment_request' }], canonicalUrl: 'https://ats.example.test/sample-construction/55' }],
  ['indeed', 'uae', 'indeed-uae.html', { employer: 'شركة المثال للتجارة', languages: [{ code: 'en' }, { code: 'ar' }] }],
];

describe('priority sources', () => {
  it.each(PAIRS)('%s in %s: %s', (id, market, file, expected) => {
    const l = first(id, market, file);
    expect(l).toMatchObject(expected);
    expect(l.provenance).toMatchObject({ sourceId: id, market, retrievedAt: at });
  });
  it.each([
    ['europe', 'https://fr.indeed.com/viewjob?jk=synthetic', 'fr-FR', '2027-04-03'],
    ['switzerland', 'https://ch.indeed.com/viewjob?jk=synthetic', 'de-CH', '2027-04-03'],
    ['canada', 'https://emplois.ca.indeed.com/viewjob?jk=synthetic', 'fr-CA', undefined],
    ['uae', 'https://ae.indeed.com/viewjob?jk=synthetic', 'en-AE', '2027-04-03'],
  ] as const)('uses the %s region when the same provider is selected', (market, url, locale, date) => {
    const content = 'Title: Synthetic Analyst\nEmployer: Example Analytics\nDeadline: 03/04/2027';
    const result = importListings({ source: source('indeed'), content, market, retrievedAt: at, url });
    expect(result.rejected).toEqual([]);
    expect(result.listings[0]?.provenance.locale).toBe(locale);
    expect(result.listings[0]?.deadline.dates).toEqual(date ? [date] : []);
    if (market !== 'canada') {
      const wrong = importListings({ source: source('indeed'), content, market: 'canada', retrievedAt: at, url });
      expect(wrong.listings).toEqual([]);
      expect(wrong.rejected[0]?.reason).toMatch(/another market/);
    }
  });

  it('checks the owner-supplied address independently of addresses inside a batch', () => {
    const result = importListings({ source: source('indeed'), market: 'canada', retrievedAt: at,
      url: 'https://www.ch.indeed.com/viewjob?jk=synthetic', content: [
        'Title: Engineer\nEmployer: Example Robotics\nSource URL: https://ca.indeed.com/viewjob?jk=one',
        'Title: Analyst\nEmployer: Example Robotics\nSource URL: https://ca.indeed.com/viewjob?jk=two',
      ].join('\n---\n') });
    expect(result.listings).toEqual([]);
    expect(result.rejected[0]?.reason).toMatch(/another market/);
  });

  it('accepts the former address of a board in the address field, and no other board', () => {
    const at = (url: string) => importListings({ source: JOB_SOURCES.find((x) => x.id === 'foundit-gulf')!, market: 'uae', locale: 'en-AE', content: 'Title: Editor\nCompany: Example Ltd', url, retrievedAt: '2027-01-02T00:00:00Z' });
    expect(at('https://www.monstergulf.com/job/1')).toMatchObject({ listings: [{ title: 'Editor' }], rejected: [] });
    expect(at('https://www.indeed.com/job/1').rejected[0]?.reason).toContain('does not belong to');
  });

  it.each([['foundit-gulf', 'uae', 'https://www.monstergulf.com/job/1'], ['indeed', 'canada', 'https://www.workopolis.com/job/1']] as const)('imports a listing with the former address of %s', (id, market, url) => {
    const out = importListings({ source: source(id), market, retrievedAt: at, content: `Title: Engineer\nEmployer: Example Robotics\nSource URL: ${url}` });
    expect(out.rejected).toEqual([]);
    expect(out.listings[0]).toMatchObject({ applyUrl: url, provenance: { sourceId: id } });
  });

  it('preserves the original application link separately from the posting address', () => {
    const board = 'https://www.jobs.ch/en/vacancies/synthetic-1?trk=board';
    const original = 'https://careers.example.test/apply/12?utm_source=board&role=12';
    const content = JSON.stringify({ '@type': 'JobPosting', hiringOrganization: { name: 'Example Robotics' },
      title: 'Engineer', url: board, applicationUrl: original });
    const out = importListings({ source: source('jobs_ch'), market: 'switzerland', retrievedAt: at, content });
    expect(out.listings[0]).toMatchObject({ provenance: { url: board }, applyUrl: original, canonicalUrl: 'https://careers.example.test/apply/12?role=12' });
    const other = importListings({ source: source('indeed'), market: 'switzerland', retrievedAt: at, content });
    expect(other.listings).toEqual([]);
    expect(other.rejected[0]?.reason).toMatch(/reports jobs\.ch as its source/i);
  });

  it('cover exactly the pairings of the registry', () => {
    const registered = REGISTRY.map((p) => `${p.provider}/${p.market}`).sort();
    expect(PAIRS.map(([id, m]) => `${id}/${m}`).sort()).toEqual(registered);
    expect(JOB_SOURCES.filter((s) => s.import === 'tested').flatMap((s) => s.markets.map((m) => `${s.id}/${m}`)).sort()).toEqual(registered);
  });
  it('recognize every address of the registry, and nothing is searched automatically', () => {
    for (const p of REGISTRY) for (const s of p.sites) {
      const url = `${s.origin}${s.pathPrefix ?? '/'}job/1`;
      expect(sourceOf(url, JOB_SOURCES)?.id, url).toBe(p.provider);
      expect(decideJobAction({ market: p.market, provider: p.provider, locale: s.locale, action: 'discover', url }, Date.parse(at)).allowed).toBe(false);
    }
  });
  it('counts per market', () => {
    expect(new Set(JOB_SOURCES.map((s) => s.id)).size).toBe(JOB_SOURCES.length);
    expect((['europe', 'switzerland', 'canada', 'uae'] as const).map((m) => coverage(JOB_SOURCES, m))).toEqual([
      { manual: 5, blocked: 0, untested: 16 }, { manual: 5, blocked: 0, untested: 5 }, { manual: 5, blocked: 1, untested: 3 }, { manual: 5, blocked: 1, untested: 5 },
    ]);
  });
});

describe('duplicates across sources', () => {
  it('keeps the origin of one job found on three boards in two markets', () => {
    const all = [first('linkedin', 'europe', 'linkedin-europe.txt'), first('jobs_ch', 'switzerland', 'jobs-ch-switzerland.txt'), first('indeed', 'switzerland', 'indeed-switzerland.json')];
    const { groups } = groupListings(all);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.listings.map((l) => `${l.provenance.sourceId}/${l.provenance.market}`).sort()).toEqual(['indeed/switzerland', 'jobs_ch/switzerland', 'linkedin/europe']);
  });
  it('joins the English and French version of one Canadian job', () => {
    const { listings } = load('jobbank', 'canada', 'job-bank-canada.txt');
    expect(listings.map((l) => l.title)).toEqual(['Early Childhood Educator', 'Éducatrice ou éducateur de la petite enfance']);
    expect(listings[1]).toMatchObject({ salary: { min: 24.5, currency: 'CAD', period: 'hour' }, deadline: { dates: ['2027-02-10'] } });
    expect(groupListings(listings).groups).toHaveLength(1);
  });
});

describe('import', () => {
  const run = (content: string, over: object = {}) => importListings({ source: source('jobs_ch'), market: 'switzerland', retrievedAt: at, content, ...over });
  it('reports what it could not read', () => {
    expect(load('eures', 'europe', 'eures-europe.csv')).toMatchObject({ listings: [{}], rejected: [{ at: 2, reason: 'Title or employer is missing.' }] });
    expect(run('').rejected[0]!.reason).toBe('There is nothing to import.');
    expect(run('{"@type":"JobPosting",').rejected[0]!.reason).toBe('The job data is damaged.');
    expect(run('<!doctype html><p>Just a page</p>').rejected[0]!.reason).toContain('Copy the text');
    expect(run('Hello there').listings).toEqual([]);
  });
  it('refuses another site’s address, the wrong market and a closed board', () => {
    expect(run('Stelle: A\nFirma: B', { url: 'https://jobs.ch.example.test/1' }).rejected[0]!.reason).toContain('does not belong');
    expect(run('Stelle: A\nFirma: B', { market: 'uae' }).rejected[0]!.reason).toContain('not set up');
    expect(run('Title: A\nCompany: B', { source: source('workopolis'), market: 'canada' }).rejected[0]!.reason).toContain('Use Indeed');
    expect(run('Stelle: A\nFirma: B', { url: 'https://www.jobs.ch/de/stellen/1/?utm_source=x' }).listings[0]!.canonicalUrl).toBe('https://jobs.ch/de/stellen/1');
  });
  it('limits one import and keeps page code out of the text', () => {
    const many = run(`title,company\n${Array.from({ length: MAX_IMPORT_LISTINGS + 5 }, (_, i) => `Job ${i},Example AG`).join('\n')}`);
    expect([many.listings.length, many.truncated]).toEqual([MAX_IMPORT_LISTINGS, true]);
    const l = run(JSON.stringify({ '@type': 'JobPosting', title: 'A &amp; B', hiringOrganization: 'Example AG', description: '<script>steal()</script><ul><li>Python required</li></ul>' })).listings[0]!;
    expect(l.title).toBe('A & B');
    expect(l.requirements.map((r) => r.text)).toEqual(['Python required']);
    expect(JSON.stringify(l)).not.toContain('steal');
  });
  it('reads Arabic labels with direction marks', () => {
    const l = importListings({ source: source('bayt'), market: 'uae', retrievedAt: at, content: '\u200fالمسمى الوظيفي: مهندس\n\u200fالشركة: شركة المثال\n\u200fالموقع: الشارقة' }).listings[0]!;
    expect([l.title, l.employer, l.location.raw]).toEqual(['مهندس', 'شركة المثال', 'الشارقة']);
  });
});

describe('pages', () => {
  const page = (over: Partial<SourcePage>): SourcePage => ({ requestedUrl: 'https://www.jobs.ch/de/stellen/1', url: 'https://www.jobs.ch/de/stellen/1', status: 200, text: 'Data Engineer', ...over });
  const verdict = (over: Partial<SourcePage>) => { const v = assessPage(page(over), JOB_SOURCES); return v.ok ? v.source.id : v.reason; };
  it.each([
    ['allowed', {}, 'jobs_ch'],
    ['redirect to an employer', { url: 'https://careers.example.test/12' }, 'left_source'],
    ['redirect to another board', { url: 'https://www.jobup.ch/en/jobs/synthetic' }, 'left_source'],
    ['arrives from an unknown origin', { requestedUrl: 'https://jobs.example.test/1' }, 'unknown_origin'],
    ['retired source that did not redirect', { requestedUrl: 'https://www.workopolis.com/job/1', url: 'https://www.workopolis.com/job/1' }, 'gone'],
    ['unknown site', { requestedUrl: 'https://jobs.example.test/1', url: 'https://jobs.example.test/1' }, 'unknown_origin'],
    ['look-alike domain', { requestedUrl: 'https://evil-jobs.ch/1', url: 'https://evil-jobs.ch/1' }, 'unknown_origin'],
    ['throttled', { status: 429 }, 'throttled'],
    ['human check', { challenge: true }, 'challenge'],
    ['removed', { status: 410 }, 'gone'],
    ['closed listing', { text: 'This job is no longer accepting applications.' }, 'gone'],
    ['closed listing in German', { text: 'Diese Stelle ist leider nicht mehr verfügbar.' }, 'gone'],
    ['server error', { status: 503 }, 'unavailable'],
  ])('%s', (_name, over, expected) => expect(verdict(over)).toBe(expected));
  it('records a former name under the board that serves the page', () => {
    expect(assessPage(page({ requestedUrl: 'https://www.workopolis.com/job/1', url: 'https://ca.indeed.com/viewjob?jk=1' }), JOB_SOURCES)).toMatchObject({ ok: true, source: { id: 'indeed' }, alias: 'Workopolis' });
    expect(assessPage(page({ requestedUrl: 'https://www.monstergulf.com/1', url: 'https://www.founditgulf.com/1' }), JOB_SOURCES)).toMatchObject({ ok: true, source: { id: 'foundit-gulf' }, alias: 'Monster Gulf' });
  });
  it('knows a shared domain only by its section', () => {
    expect([sourceOf('https://europa.eu/eures/portal', JOB_SOURCES)?.id, sourceOf('https://europa.eu/eures-fake', JOB_SOURCES)]).toEqual(['eures', undefined]);
  });
  it('checks origin, employer and job again after a redirect to an application system', () => {
    const job = { employer: 'Example Robotics GmbH', title: 'Data Engineer', requisitionId: 'REQ-12' };
    const ats = { url: 'https://ats.example.test/robotics/12', title: 'Example Robotics', text: 'Data Engineer' };
    const check = (over: object, origins = ['https://ats.example.test']) => { const v = verifyEmployerPage({ ...ats, ...over }, job, origins); return v.ok || v.reason; };
    expect([check({}), check({ text: 'Position REQ 12' }), check({}, []), check({ title: 'Sample Logistics' }), check({ text: 'Accountant' }), check({ url: 'http://ats.example.test/12' })]).toEqual([true, true, 'unapproved_origin', 'wrong_employer', 'wrong_job', 'unsafe_address']);
  });
});

describe('location filters', () => {
  it.each([['8005 Zürich ZH', ['ZH']], ['Genève', ['GE']], ['Lugano', ['TI']], ['Basel-Landschaft', ['BL']], ['Bern / Fribourg', ['BE', 'FR']], ['Berlin', []], ['Schweiz', []], [undefined, []]])('%s', (text, cantons) => {
    expect(cantonsOf(text)).toEqual(cantons);
  });
  it('keeps listings that do not say apart from those that match', () => {
    const l = (id: string, raw: string | undefined, remote: JobListing['remote']) => ({ id, location: { raw }, remote }) as JobListing;
    const r = filterListings([l('a', 'Zürich', 'hybrid'), l('b', 'Genf', 'hybrid'), l('c', 'Schweiz', 'hybrid'), l('d', 'Winterthur ZH', 'unknown')], { cantons: ['ZH'], remote: ['hybrid', 'remote'] });
    expect([r.matching.map((x) => x.id), r.unknown.map((x) => x.id)]).toEqual([['a'], ['c', 'd']]);
  });
});
