import { useMemo, useState } from 'react';
import { localDay } from '../../../candidate/facts';
import type { CandidateView } from '../../../candidate/service';
import { DRAFT_LANGUAGES, type DraftInput, type DraftLanguage } from '../../../candidate/types';
import { findJobSource, MARKET_LABEL } from '../../../integrations/jobs/registry';
import { manualHandoff } from '../../../jobsearch/application/draft';
import { jobKeys, mergeImportedListings, type DuplicateDecision } from '../../../jobsearch/duplicates';
import { MARKETS, type JobListing, type Market } from '../../../jobsearch/listing';
import type { JobMatch, JobPreferences, RequirementStatus } from '../../../jobsearch/match';
import { buildShortlist, type RankedJob } from '../../../jobsearch/shortlist';
import { JOB_SOURCES, jobSourceLocales } from '../../../jobsearch/sources';
import { importListings, MAX_IMPORT_CHARS, MAX_IMPORT_LISTINGS } from '../../../jobsearch/sources/importer';
import { Badge, Button, Card, Field, Input, Select, TextArea, Toggle } from '../primitives';
import { formAnswers, matchFacts, type AnswerProblem } from './jobFacts';
import type { JobToApply } from './FormFillCard';
import { factLabel, LANGUAGE_LABEL, PROBLEM_TEXT } from './labels';

export type JobForDraft = Pick<DraftInput, 'role' | 'employer' | 'listing'>;

const FIT: Record<JobMatch['fit'], { text: string; tone: 'success' | 'warning' | 'neutral' }> = {
  strong: { text: 'Good match', tone: 'success' },
  possible: { text: 'Possible match', tone: 'neutral' },
  gaps: { text: 'Gaps', tone: 'warning' },
  uncertain: { text: 'Unclear', tone: 'neutral' },
};
const STATUS: Record<RequirementStatus, string> = { met: 'Supported', no_evidence: 'Nothing in your facts', uncertain: 'Check' };
const sourcesFor = (market: Market) => JOB_SOURCES.filter((s) => !s.aliasOf && s.markets.includes(market));
const at = (l: JobListing) => [l.title, l.employer, l.location.raw].filter(Boolean).join(' · ');

function forDraft(l: JobListing): JobForDraft {
  return { role: l.title, employer: l.employer, listing: [...l.requirements.map((r) => r.text), ...l.skills].map((t) => `- ${t}`).join('\n') };
}

function Job({ job, fact, onDraft, onApply }: { job: RankedJob; fact: (id: string) => string; onDraft: (j: JobForDraft) => void; onApply: (j: JobToApply) => void }) {
  const l = job.group.primary;
  const fit = FIT[job.match.fit];
  const closes = [...new Set(job.group.listings.flatMap((x) => x.deadline.dates))].sort()[0];
  const manualReason = job.warnings.some((w) => ['payment_request', 'unsafe_link', 'hidden_instructions', 'identity_conflict'].includes(w.code))
    ? 'This listing has a safety warning. Check the employer and complete any application yourself.' : undefined;
  return (
    <details data-testid="job">
      <summary>
        {at(l)} <Badge tone={fit.tone}>{fit.text}</Badge>
      </summary>
      <div className="stack small">
        {job.review.map((r) => (
          <div key={r} className="result-error">{r}</div>
        ))}
        {job.match.requirements.length > 0 && (
          <ul data-testid="job-requirements">
            {job.match.requirements.map((r, i) => (
              <li key={i}>
                {r.text} <strong>{STATUS[r.status]}</strong>
                {r.kind === 'preferred' && ' (preferred)'}
                <span className="muted">
                  {r.note && ` ${r.note}`}
                  {r.evidence.length > 0 && ` From: ${[...new Set(r.evidence)].map(fact).join('; ')}`}
                </span>
              </li>
            ))}
          </ul>
        )}
        {l.sponsorship !== 'offered' && <div className="muted">{l.sponsorship === 'not_offered' ? 'The listing offers no visa sponsorship. Check your own eligibility.' : 'The listing does not mention visa sponsorship or work permits.'}</div>}
        {job.group.conflicts.map((c) => (
          <div key={c.field} className="muted">The sources disagree on {c.field}: {c.values.join(' / ')}</div>
        ))}
        <p className="muted">{job.group.provenance.map((p) => `${MARKET_LABEL[p.market]} · ${JOB_SOURCES.find((source) => source.id === p.sourceId)?.name ?? p.sourceId} · ${p.locale}`).join(' / ')}</p>
        {l.applyUrl && <p>Application address published by the listing <span className="muted" style={{ overflowWrap: 'anywhere' }}>{l.applyUrl}</span></p>}
        {job.group.listings.some((listing) => listing.provenance.url || (listing.applyUrl && listing.applyUrl !== l.applyUrl)) && (
          <details>
            <summary>Listing addresses and application links</summary>
            <ul>{job.group.listings.map(({ provenance: p, applyUrl }, i) => <li key={i} style={{ overflowWrap: 'anywhere' }}>
              {JOB_SOURCES.find((source) => source.id === p.sourceId)?.name ?? p.sourceId}
              {p.url && ` · Listing ${p.url}`}
              {applyUrl && ` · Application ${applyUrl}`}
            </li>)}</ul>
          </details>
        )}
        {l.salary && <p>Published compensation <span className="muted">{l.salary.raw}</span></p>}
        {job.match.preferences.length > 0 && <ul aria-label="Search preferences">{job.match.preferences.map((preference) =>
          <li key={preference.preference}>{preference.preference} · {preference.status.replace('_', ' ')} · {preference.note}</li>)}</ul>}
        {l.deadline.dates[0] && <div className="muted">Apply by {l.deadline.dates.join(' or ')}</div>}
        <div className="row wrap">
          <Button size="sm" onClick={() => onDraft(forDraft(l))}>Use for a draft</Button>
          <Button size="sm" onClick={() => onApply({ title: l.title, employer: l.employer, ...(l.requisitionId && { requisitionId: l.requisitionId }), jobKeys: jobKeys(job.group), sourceScope: { market: l.provenance.market, sourceId: l.provenance.sourceId, locale: l.provenance.locale }, ...(closes && { deadline: closes }), ...(l.applyUrl && { advertisedUrl: l.applyUrl }), ...(manualReason && { manualReason }) })}>Fill in its form</Button>
        </div>
      </div>
    </details>
  );
}

/** Jobs the owner brings, compared with verified facts (#362, #365, #366). Kept in this page only. */
export function JobsCard({ view, applied, onDraft, onApply }: { view: CandidateView; applied?: readonly string[]; onDraft: (j: JobForDraft) => void; onApply: (j: JobToApply) => void }) {
  const [market, setMarket] = useState<Market>('europe');
  const [sourceId, setSourceId] = useState(sourcesFor('europe')[0]!.id);
  const [text, setText] = useState('');
  const [listingUrl, setListingUrl] = useState('');
  const [locale, setLocale] = useState('');
  const [location, setLocation] = useState('');
  const [remote, setRemote] = useState<NonNullable<JobPreferences['remote']>[number] | ''>('');
  const [filterLocationAndWork, setFilterLocationAndWork] = useState(false);
  const [publishedLanguage, setPublishedLanguage] = useState('');
  const [requireSponsorship, setRequireSponsorship] = useState(false);
  const [excludedEmployer, setExcludedEmployer] = useState('');
  const [salary, setSalary] = useState('');
  const [currency, setCurrency] = useState('EUR');
  const [listings, setListings] = useState<JobListing[]>([]);
  const [decisions, setDecisions] = useState<DuplicateDecision[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const today = localDay(Date.now());
  const facts = useMemo(() => matchFacts(view), [view]);
  const source = sourcesFor(market).find((s) => s.id === sourceId) ?? sourcesFor(market)[0]!;
  const locales = jobSourceLocales(source, market);
  const registered = findJobSource(market, source.id as Parameters<typeof findJobSource>[1]);
  const preferences = useMemo<JobPreferences>(() => ({
    ...(location.trim() && { locations: [location.trim()] }),
    ...(remote && { remote: [remote] }),
    ...(excludedEmployer.trim() && { excludeEmployers: [excludedEmployer.trim()] }),
    ...(Number.isFinite(Number(salary)) && Number(salary) > 0 && { minSalary: { amount: Number(salary), currency, period: 'year' } }),
  }), [location, remote, excludedEmployer, salary, currency]);
  const result = useMemo(() => buildShortlist({
    listings, facts, preferences, today, duplicates: decisions, ...(applied && { applied }),
    ...((filterLocationAndWork || publishedLanguage || requireSponsorship) && {
      filters: {
        ...(filterLocationAndWork && { location: preferences.locations?.[0], remote: preferences.remote }),
        ...(publishedLanguage && { language: publishedLanguage }),
        requireSponsorship,
      },
    }),
  }), [listings, facts, preferences, today, decisions, applied, filterLocationAndWork, publishedLanguage, requireSponsorship]);
  const fact = (id: string) => factLabel(view.facts.find((f) => f.id === id));
  const title = (id: string) => {
    const l = listings.find((x) => x.id === id);
    return l ? at(l) : id;
  };

  const read = (content: string) => {
    const r = importListings({ source, market, content, retrievedAt: today, ...(locale && { locale }), ...(listingUrl.trim() && { url: listingUrl.trim() }) });
    setNotes([...r.rejected.map((x) => (r.listings.length || r.rejected.length > 1 ? `Entry ${x.at}: ${x.reason}` : x.reason)), ...(r.truncated ? [`Only the first ${MAX_IMPORT_LISTINGS} jobs were read.`] : [])]);
    if (!r.listings.length) return;
    setListings((old) => mergeImportedListings(old, r.listings));
    setText('');
    setListingUrl('');
  };
  const readFile = async (f: File) => {
    if (f.size > MAX_IMPORT_CHARS * 4) return setNotes(['The file is too large.']);
    read(await f.text());
  };

  return (
    <Card title="Jobs">
      <div className="muted small">Bring a vacancy or file you are allowed to use. BrowserAgent compares the listings with verified facts on this device. Your shortlist lasts until this page closes.</div>
      <Field label="Market">
        <Select
          value={market}
          onChange={(e) => {
            const next = e.target.value as Market;
            setMarket(next);
            setLocale('');
            setListingUrl('');
            setCurrency(({ europe: 'EUR', switzerland: 'CHF', canada: 'CAD', uae: 'AED' } as const)[next]);
            if (!sourcesFor(next).some((s) => s.id === sourceId)) setSourceId(sourcesFor(next)[0]!.id);
          }}
        >
          {MARKETS.map((m) => (
            <option key={m} value={m}>{MARKET_LABEL[m]}</option>
          ))}
        </Select>
      </Field>
      <Field label="Found on">
        <Select value={source.id} onChange={(e) => { setSourceId(e.target.value); setLocale(''); setListingUrl(''); }}>
          {sourcesFor(market).map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </Select>
      </Field>
      <p className="small muted">
        {registered?.provider === 'linkedin' ? 'Search and apply on LinkedIn yourself. Bring a copied vacancy or a file you may use.'
          : registered ? 'Search this source yourself. Review any employer application handoff separately.'
            : 'This source has no tested site integration. Bring a permitted copy of the vacancy.'}
      </p>
      <Field label="Listing language and region">
        <Select aria-label="Listing language and region" value={locale} onChange={(e) => setLocale(e.target.value)}>
          <option value="">From the source address or market</option>
          {locales.map((item) => <option key={item} value={item}>{item}</option>)}
        </Select>
      </Field>
      <Field label="Source listing address (optional)">
        <Input value={listingUrl} onChange={(e) => setListingUrl(e.target.value)} />
      </Field>
      <Field label="Job text">
        <TextArea rows={4} value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
      <div className="muted small">Start with lines such as “Title: …” and “Employer: …”, then the description. Separate several jobs with a line of dashes.</div>
      <Button disabled={!text.trim()} onClick={() => read(text)}>Compare with my facts</Button>
      <Field label="Or a file (CSV, or the saved source of a job page)">
        <input
          type="file"
          accept=".csv,.tsv,.txt,.json,.html,.htm"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void readFile(f).catch(() => setNotes(['The file could not be read.']));
            e.target.value = '';
          }}
        />
      </Field>
      <details>
        <summary>Ranking preferences</summary>
        <Field label="Preferred location"><Input value={location} onChange={(e) => setLocation(e.target.value)} /></Field>
        <Field label="Work arrangement"><Select value={remote} onChange={(e) => setRemote(e.target.value as typeof remote)}>
          <option value="">Any</option><option value="remote">Remote</option><option value="hybrid">Hybrid</option><option value="onsite">On site</option>
        </Select></Field>
        <Toggle label="Filter by location and work arrangement" checked={filterLocationAndWork} onChange={setFilterLocationAndWork} />
        <Field label="Language named in the listing"><Select value={publishedLanguage} onChange={(e) => setPublishedLanguage(e.target.value)}>
          <option value="">Any</option>
          {DRAFT_LANGUAGES.filter((code) => code !== 'es').map((code) => <option key={code} value={code}>{LANGUAGE_LABEL[code]}</option>)}
        </Select></Field>
        <Toggle label="Require advertised visa sponsorship" checked={requireSponsorship} onChange={setRequireSponsorship} />
        <Field label="Company to leave out"><Input value={excludedEmployer} onChange={(e) => setExcludedEmployer(e.target.value)} /></Field>
        <Field label="Minimum annual compensation"><Input type="number" min={0} value={salary} onChange={(e) => setSalary(e.target.value)} /></Field>
        <Field label="Compensation currency"><Select value={currency} onChange={(e) => setCurrency(e.target.value)}>
          {['EUR', 'GBP', 'CHF', 'CAD', 'AED', 'USD'].map((code) => <option key={code}>{code}</option>)}
        </Select></Field>
      </details>
      {notes.length > 0 && (
        <div className="result-error small" role="alert">
          {notes.slice(0, 5).map((n, i) => <div key={i}>{n}</div>)}
          {notes.length > 5 && <div>and {notes.length - 5} more</div>}
        </div>
      )}
      {result.jobs.length > 0 && (
        <div className="stack" data-testid="job-shortlist">
          <strong>Best match first</strong>
          {result.jobs.map((j) => <Job key={j.group.id} job={j} fact={fact} onDraft={onDraft} onApply={onApply} />)}
        </div>
      )}
      {result.review.length > 0 && (
        <div className="stack" data-testid="job-review">
          <strong>Check these first</strong>
          {result.review.map((j) => <Job key={j.group.id} job={j} fact={fact} onDraft={onDraft} onApply={onApply} />)}
        </div>
      )}
      {result.possibleDuplicates.map((p) => (
        <div key={`${p.a} ${p.b}`} className="stack small" data-testid="job-duplicate">
          <div>Same job? “{title(p.a)}” and “{title(p.b)}”</div>
          <div className="row">
            <Button size="sm" onClick={() => setDecisions([...decisions, { a: p.a, b: p.b, same: true }])}>Same job</Button>
            <Button size="sm" onClick={() => setDecisions([...decisions, { a: p.a, b: p.b, same: false }])}>Different jobs</Button>
          </div>
        </div>
      ))}
      {result.suppressed.length > 0 && (
        <ul className="muted small" aria-label="Left out">
          {result.suppressed.map((s) => <li key={s.group.id}>{at(s.group.primary)}: {s.detail}</li>)}
        </ul>
      )}
      {listings.length > 0 && (
        <Button size="sm" variant="ghost" onClick={() => { setListings([]); setDecisions([]); setNotes([]); }}>Clear jobs</Button>
      )}
    </Card>
  );
}

const ANSWER_PROBLEM: Record<AnswerProblem, string> = {
  ...PROBLEM_TEXT,
  not_permitted: 'Not permitted for forms',
  no_wording: 'No wording in this language',
  owner_answers: 'You answer this yourself on each form',
  no_label: 'Write it as “Label: answer”, for example “City: Zurich”',
};

/** What the owner approved for application forms (#363), to copy by hand. */
export function AnswersCard({ view }: { view: CandidateView }) {
  const [language, setLanguage] = useState<DraftLanguage>('en');
  const answers = formAnswers(view, language, localDay(Date.now()));
  const rows = manualHandoff(answers.facts, answers.documents);
  return (
    <Card title="Answers for application forms">
      <div className="muted small">Verified facts permitted for application forms, and your approved files. Copy them yourself, or choose “Fill in its form” on a job.</div>
      <Field label="Form language">
        <Select value={language} onChange={(e) => setLanguage(e.target.value as DraftLanguage)}>
          {DRAFT_LANGUAGES.map((l) => (
            <option key={l} value={l}>{LANGUAGE_LABEL[l]}</option>
          ))}
        </Select>
      </Field>
      {rows.length > 0 ? (
        <ul className="small" data-testid="form-answers">
          {rows.map((r, i) => (
            <li key={i}>{r.label}: <strong>{r.value}</strong> <span className="muted">{r.source}</span></li>
          ))}
        </ul>
      ) : (
        <div className="small">Nothing yet. Allow “Application form” on a fact and verify it.</div>
      )}
      {answers.open.length > 0 && (
        <ul className="muted small" data-testid="form-open">
          {answers.open.map((o) => (
            <li key={o.factId}>{factLabel(view.facts.find((f) => f.id === o.factId))}: {ANSWER_PROBLEM[o.problem]}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}
