/**
 * Where a listing the owner brings may come from (#365, #366). Names, markets
 * and sites of the supported sources come from the registry (#341);
 * whether anything may run automatically is `decideJobAction`'s answer alone.
 */
import { JOB_PROVIDERS, JOB_SOURCES as REGISTERED, type JobProviderId } from '../../integrations/jobs/registry';
import type { Market } from '../listing';
import { hostMatches, type JobSource } from './contract';

/** What reading a listing needs beyond the registry. `hosts`: other country sites the owner may copy from. */
const READING: Record<JobProviderId, { locale: string; hosts?: string[] }> = {
  indeed: { locale: 'en-GB', hosts: ['indeed.com'] },
  linkedin: { locale: 'en-GB', hosts: ['linkedin.com'] },
  stepstone: { locale: 'de-DE', hosts: ['stepstone.at', 'stepstone.be', 'stepstone.nl'] },
  eures: { locale: 'en-GB', hosts: ['eures.europa.eu'] },
  wttj: { locale: 'fr-FR' },
  jobs_ch: { locale: 'de-CH' },
  jobup_ch: { locale: 'fr-CH' },
  jobscout24: { locale: 'de-CH' },
  job_room: { locale: 'de-CH' },
  jobbank: { locale: 'en-CA' },
  jobillico: { locale: 'fr-CA' },
  eluta: { locale: 'en-CA' },
  bayt: { locale: 'en-AE' },
  naukrigulf: { locale: 'en-AE' },
  gulftalent: { locale: 'en-AE' },
};

const registered = (Object.keys(READING) as JobProviderId[]).map((id): JobSource => {
  const pairs = REGISTERED.filter((p) => p.provider === id);
  const own = pairs.flatMap((p) => p.sites.map((s) => new URL(s.origin).hostname.replace(/^www\./, '') + (s.pathPrefix ?? '').replace(/\/$/, '')));
  return { id, name: JOB_PROVIDERS[id].name, markets: pairs.map((p) => p.market), locale: READING[id].locale, hosts: [...new Set([...own, ...(READING[id].hosts ?? [])])], import: 'tested' };
});

/** Not in the registry: known by name and domain only. Domains are from general knowledge and were not opened to check them. */
const listed = (id: string, name: string, locale: string, markets: Market[], hosts: string[], over: Partial<JobSource> = {}): JobSource => ({ id, name, markets, locale, hosts, import: 'untested', ...over });

export const JOB_SOURCES: readonly JobSource[] = [
  ...registered,
  listed('xing', 'XING', 'de-DE', ['europe'], ['xing.com']),
  listed('arbeitsagentur', 'Arbeitsagentur', 'de-DE', ['europe'], ['arbeitsagentur.de']),
  listed('france-travail', 'France Travail', 'fr-FR', ['europe'], ['francetravail.fr', 'pole-emploi.fr']),
  listed('hellowork', 'Hellowork', 'fr-FR', ['europe'], ['hellowork.com']),
  listed('reed', 'Reed', 'en-GB', ['europe'], ['reed.co.uk']),
  listed('totaljobs', 'Totaljobs', 'en-GB', ['europe'], ['totaljobs.com']),
  listed('cv-library', 'CV-Library', 'en-GB', ['europe'], ['cv-library.co.uk']),
  listed('infojobs-es', 'InfoJobs Spain', 'es-ES', ['europe'], ['infojobs.net']),
  listed('infojobs-it', 'InfoJobs Italy', 'it-IT', ['europe'], ['infojobs.it']),
  listed('nvb', 'Nationale Vacaturebank', 'nl-NL', ['europe'], ['nationalevacaturebank.nl']),
  listed('pracuj', 'Pracuj.pl', 'pl-PL', ['europe'], ['pracuj.pl']),
  listed('net-empregos', 'Net-Empregos', 'pt-PT', ['europe'], ['net-empregos.com']),
  listed('finn', 'FINN', 'nb-NO', ['europe'], ['finn.no']),
  listed('jobindex', 'Jobindex', 'da-DK', ['europe'], ['jobindex.dk']),
  listed('duunitori', 'Duunitori', 'fi-FI', ['europe'], ['duunitori.fi']),
  listed('jobteaser', 'JobTeaser', 'en-GB', ['europe', 'switzerland'], ['jobteaser.com']),
  listed('jobs-admin', 'jobs.admin.ch', 'de-CH', ['switzerland'], ['jobs.admin.ch']),
  listed('jobagent', 'Jobagent', 'de-CH', ['switzerland'], ['jobagent.ch']),
  listed('swissdevjobs', 'SwissDevJobs', 'en-CH', ['switzerland'], ['swissdevjobs.ch']),
  listed('arbeit-swiss', 'arbeit.swiss', 'de-CH', ['switzerland'], ['arbeit.swiss', 'travail.swiss', 'lavoro.swiss']),
  listed('workopolis', 'Workopolis', 'en-CA', ['canada'], ['workopolis.com'], { aliasOf: 'indeed', note: 'No longer an independent board: Indeed took it over. Use Indeed.' }),
  listed('ziprecruiter', 'ZipRecruiter', 'en-CA', ['canada'], ['ziprecruiter.com', 'ziprecruiter.ca']),
  listed('gc-jobs', 'GC Jobs', 'en-CA', ['canada'], ['emploisfp-psjobs.cfp-psc.gc.ca']),
  listed('glassdoor', 'Glassdoor', 'en-CA', ['canada', 'uae'], ['glassdoor.com', 'glassdoor.ca']),
  listed('dubizzle', 'Dubizzle Jobs', 'en-AE', ['uae'], ['dubizzle.com']),
  listed('foundit-gulf', 'Foundit Gulf', 'en-AE', ['uae'], ['founditgulf.com']),
  listed('monster-gulf', 'Monster Gulf', 'en-AE', ['uae'], ['monstergulf.com'], { aliasOf: 'foundit-gulf', note: 'Former name of Foundit in the Gulf. Use Foundit Gulf.' }),
  listed('michael-page', 'Michael Page', 'en-AE', ['uae'], ['michaelpage.ae']),
  listed('tanqeeb', 'Tanqeeb', 'en-AE', ['uae'], ['tanqeeb.com']),
];

/** Parsing conventions for copied material; these never confer site permissions. */
export function jobSourceLocales(source: JobSource, market: Market, url?: string): string[] {
  const sites = REGISTERED.find((pair) => pair.market === market && pair.provider === source.id)?.sites ?? [];
  const forAddress = url ? sites.filter((site) => matchesCopyAddress(url, site)) : [];
  return [...new Set([...(forAddress.length ? forAddress : sites).map((site) => site.locale), ...(sites.length ? [] : [source.locale])])];
}

/** A known origin in another market cannot be silently attributed to the selected one. */
export function sourceMarketMismatch(source: JobSource, market: Market, url: string): boolean {
  const pairs = REGISTERED.filter((pair) => pair.provider === source.id && pair.sites.some((site) => matchesCopyAddress(url, site)));
  return pairs.length > 0 && !pairs.some((pair) => pair.market === market);
}

/** Match copied addresses for attribution only. Site permissions always use exact origins. */
function matchesCopyAddress(url: string, site: { origin: string; pathPrefix?: string }): boolean {
  try {
    const address = new URL(url);
    const host = new URL(site.origin).hostname.replace(/^www\./, '');
    if (!['https:', 'http:'].includes(address.protocol) || address.username || address.password ||
        address.hostname.replace(/^www\./, '') !== host) return false;
    return hostMatches(host, address.pathname, host + (site.pathPrefix ?? '').replace(/\/$/, ''));
  } catch {
    return false;
  }
}
