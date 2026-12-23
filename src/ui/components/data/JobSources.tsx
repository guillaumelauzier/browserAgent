import { useState } from 'react';
import { decideJobAction } from '../../../integrations/jobs/decide';
import { JOB_PROVIDERS, JOB_SOURCES, MARKET_LABEL, SOURCE_ACTIONS, type SourceAction } from '../../../integrations/jobs/registry';
import { parsePastedVacancy, parseVacancyFile, VACANCY_LIMITS, type VacancyDraft } from '../../../integrations/jobs/vacancy';
import { Badge, Button, Card, Field, Select, TextArea } from '../primitives';

const ACTION_LABEL: Record<SourceAction, string> = {
  discover: 'Find vacancies',
  import_listing: 'Import a vacancy from the site',
  draft_form: 'Fill in an application form',
  submit_application: 'Submit an application',
};

/**
 * What each job source allows (#341), and a check of a pasted vacancy or CSV
 * file. Read-only: nothing is saved, and the site is never contacted.
 */
export function JobSources() {
  const [index, setIndex] = useState(0);
  const [locale, setLocale] = useState(JOB_SOURCES[0]!.sites[0]!.locale);
  const [text, setText] = useState('');
  const [found, setFound] = useState<VacancyDraft[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const source = JOB_SOURCES[index]!;
  const provider = JOB_PROVIDERS[source.provider];
  const site = source.sites.find((s) => s.locale === locale) ?? source.sites[0]!;

  const clear = () => {
    setFound(null);
    setError(null);
  };
  const check = (read: () => VacancyDraft[]) => {
    clear();
    try {
      setFound(read());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const readFile = async (f: File) => {
    clear();
    // Checked before reading; UTF-8 needs at most 4 bytes per character.
    if (f.size > VACANCY_LIMITS.fileChars * 4) return setError('The file is too large.');
    const content = await f.text();
    check(() => parseVacancyFile(source.market, source.provider, content, { ownerApproved: true }));
  };

  return (
    <Card title="Job sources">
      <details>
        <summary className="small">What each job site allows, and how to bring in a vacancy</summary>
        <div className="stack">
          <Field label="Source">
            <Select
              aria-label="Source"
              value={index}
              onChange={(e) => {
                const next = Number(e.target.value);
                setIndex(next);
                setLocale(JOB_SOURCES[next]!.sites[0]!.locale);
                clear();
              }}
            >
              {JOB_SOURCES.map((s, i) => (
                <option key={`${s.market}:${s.provider}`} value={i}>
                  {MARKET_LABEL[s.market]} · {JOB_PROVIDERS[s.provider].name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Language and region" hint={site.origin}>
            <Select aria-label="Language and region" value={site.locale} onChange={(e) => setLocale(e.target.value)}>
              {source.sites.map((s) => (
                <option key={s.locale}>{s.locale}</option>
              ))}
            </Select>
          </Field>
          <ul className="task-list" aria-label="Actions on this source">
            {SOURCE_ACTIONS.map((action) => {
              const d = decideJobAction({ market: source.market, provider: source.provider, locale: site.locale, action, url: site.origin + (site.pathPrefix ?? '/'), expectedEmployer: 'any', landedEmployer: 'any' }, Date.now());
              return (
                <li key={action} className="stack small" data-action={action}>
                  <span>
                    {ACTION_LABEL[action]} <Badge tone={d.allowed ? 'success' : 'neutral'}>{d.allowed ? 'Reviewed' : 'By hand'}</Badge>
                  </span>
                  <span className="muted">{d.allowed ? d.reason : `${d.reason} ${d.manualPath}`}</span>
                </li>
              );
            })}
          </ul>
          <div className="small muted">
            Review: {source.reviewedOn ?? 'waiting for the owner'}. Sign-in: {provider.authentication}. Limits: {provider.limits}. Employer application sites: {provider.externalAts}.
          </div>
          <div className="small">
            {provider.evidence.length === 0 && 'No official terms page found yet.'}
            {provider.evidence.map((e) => (
              <div key={e.url}>
                <a href={e.url} target="_blank" rel="noopener noreferrer">
                  {e.kind === 'terms' ? 'Terms' : 'Developer page'}: {new URL(e.url).hostname}
                </a>{' '}
                <span className="muted">{e.readOn ? `read ${e.readOn}` : 'not read yet'}</span>
              </div>
            ))}
          </div>
          <Field label="Paste a vacancy" hint="Copy the text from the page yourself. This only checks it: nothing is saved or sent.">
            <TextArea
              rows={4}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                clear();
              }}
            />
          </Field>
          <div className="row end">
            <Button size="sm" disabled={!text.trim()} onClick={() => check(() => [parsePastedVacancy(source.market, source.provider, text)])}>
              Check text
            </Button>
          </div>
          <Field label="Or choose a vacancies file (CSV)" hint="Needs a title column. Optional: employer, location, url, description.">
            <input
              type="file"
              accept=".csv,.tsv,text/csv"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void readFile(f).catch(() => setError('The file could not be read.'));
                e.target.value = '';
              }}
            />
          </Field>
          {error && <div className="result-error small" role="alert">{error}</div>}
          {found && (
            <div className="small" role="status">
              {found.length === 1 ? '1 vacancy read' : `${found.length} vacancies read`}. Not saved.
              <ul>
                {found.slice(0, 5).map((v, i) => (
                  <li key={i}>
                    {[v.title, v.employer ?? 'employer not stated', v.location].filter(Boolean).join(' · ')}
                    {v.urlOnSource === false && ` · the link is not on ${provider.name}`}
                  </li>
                ))}
              </ul>
              {found.length > 5 && `and ${found.length - 5} more`}
            </div>
          )}
        </div>
      </details>
    </Card>
  );
}
