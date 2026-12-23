/**
 * What a job source can do here, and what a page from it is allowed to become
 * (#365, #366). Finding jobs on a source and applying at the employer are
 * separate: nothing in this file applies anywhere.
 */
import { fold } from '../locale';
import { canonicalUrl, employerKey, requisitionKey, type JobListing, type Market } from '../listing';

export interface JobSource {
  id: string;
  name: string;
  markets: readonly Market[];
  /** Language and date conventions when the owner names none. */
  locale: string;
  /** Domains of the source, with an optional first path segment ("europa.eu/eures"). Subdomains belong to it. */
  hosts: readonly string[];
  priority: boolean;
  /**
   * Searching the site automatically. `manual`: the owner searches and brings
   * the listing. `permitted` needs a recorded permission review (#341).
   */
  discovery: 'manual' | 'permitted';
  /** Turning a listing the owner brings into a normalized one: tested with synthetic fixtures, or not. */
  import: 'tested' | 'untested';
  /** Why discovery is manual, or what to know about the source. */
  reason: string;
  /** The name is now another source. */
  aliasOf?: string;
}

/** What happens on the employer's own site, the same for every source. */
export const EMPLOYER_SITE = {
  verify: 'Employer, role and address are checked again after every redirect.',
  prepare: 'Fields are filled from approved answers after review.',
  submit: 'One approved application at a time.',
} as const;

export const NO_REVIEW = 'No permission for automated search is on record. Search yourself and bring the listing.';

export function hostMatches(host: string, path: string, pattern: string): boolean {
  const [domain, first] = pattern.split('/');
  const inDomain = host === domain || host.endsWith(`.${domain}`);
  return inDomain && (!first || path === `/${first}` || path.startsWith(`/${first}/`));
}

export function sourceOf(url: string | undefined, sources: readonly JobSource[]): JobSource | undefined {
  const canonical = canonicalUrl(url);
  if (!canonical) return undefined;
  const u = new URL(canonical);
  return sources.find((s) => s.hosts.some((h) => hostMatches(u.hostname, u.pathname, h)));
}

/** A page the owner opened and wants to import from. */
export interface SourcePage {
  requestedUrl: string;
  /** Address after redirects. */
  url: string;
  status?: number;
  text: string;
  challenge?: boolean;
}

export type PageVerdict =
  | { ok: true; source: JobSource; alias?: string }
  | { ok: false; reason: 'unknown_origin' | 'left_source' | 'throttled' | 'challenge' | 'gone' | 'unavailable'; detail: string };

const CLOSED = /\b(?:(?:job|position|vacancy|posting|listing) (?:is |has )?(?:been )?(?:no longer (?:available|active|accepting applications)|expired|closed|filled)|no longer accepting applications|(?:stelle|anzeige|inserat)\b[^.\n]{0,40}\b(?:nicht mehr (?:verfugbar|online)|besetzt|abgelaufen)|offre (?:n'est plus disponible|expiree|pourvue)|(?:annuncio|offerta) (?:scadut[oa]|non piu disponibile))\b|لم تعد (?:متاحة|الوظيفة)|انتهت صلاحية/;

/** Whether a page may be imported, and what to do when it may not. Never retries and never works around a limit. */
export function assessPage(page: SourcePage, sources: readonly JobSource[]): PageVerdict {
  const deny = (reason: Extract<PageVerdict, { ok: false }>['reason'], detail: string): PageVerdict => ({ ok: false, reason, detail });
  const asked = sourceOf(page.requestedUrl, sources);
  const source = sourceOf(page.url, sources);
  if (page.challenge) return deny('challenge', 'The site asks for a human check. Complete it yourself.');
  if (page.status === 429) return deny('throttled', 'The site asks to slow down. Try again later.');
  if (!source) return asked
    ? deny('left_source', `${asked.name} led to ${canonicalUrl(page.url) ? new URL(page.url).hostname : 'an unreadable address'}. Check that it is the employer before going on.`)
    : deny('unknown_origin', 'This site is not a known source. Copy the listing instead.');
  if (page.status === 404 || page.status === 410 || CLOSED.test(fold(page.text))) return deny('gone', 'The listing is closed.');
  if (page.status !== undefined && (page.status < 200 || page.status >= 400)) return deny('unavailable', `${source.name} answered with ${page.status}.`);
  // An old name, or a redirect to another known source, is recorded under the source that really served the page.
  if (source.aliasOf) return { ok: true, source: sources.find((s) => s.id === source.aliasOf) ?? source, alias: source.name };
  return { ok: true, source, ...(asked && asked.id !== source.id && { alias: asked.name }) };
}

export type EmployerVerdict = { ok: true; origin: string } | { ok: false; reason: 'unsafe_address' | 'unapproved_origin' | 'wrong_employer' | 'wrong_job'; detail: string };

/** After a source leads to an application system: is it still this employer and this job? */
export function verifyEmployerPage(page: { url: string; title: string; text: string }, listing: Pick<JobListing, 'employer' | 'title' | 'requisitionId'>, approvedOrigins: readonly string[]): EmployerVerdict {
  if (!canonicalUrl(page.url) || !page.url.startsWith('https:')) return { ok: false, reason: 'unsafe_address', detail: 'The address is not a safe web address.' };
  const { origin } = new URL(page.url);
  if (!approvedOrigins.includes(origin)) return { ok: false, reason: 'unapproved_origin', detail: `Approve ${origin} for this job first.` };
  const text = `${page.title}\n${page.text}`;
  const names = (s: string | undefined) => !!s && !!employerKey(s) && ` ${employerKey(text)} `.includes(` ${employerKey(s)} `);
  if (!names(listing.employer)) return { ok: false, reason: 'wrong_employer', detail: `The page does not name ${listing.employer || 'the employer'}.` };
  const requisition = requisitionKey(listing.requisitionId);
  if (!names(listing.title) && !(requisition && requisitionKey(text).includes(requisition))) return { ok: false, reason: 'wrong_job', detail: `The page does not name “${listing.title}”.` };
  return { ok: true, origin };
}

export interface CoverageCounts {
  /** Searched automatically with a recorded permission. */
  supported: number;
  /** Owner searches; import tested with synthetic fixtures. */
  manual: number;
  /** Closed or renamed. */
  blocked: number;
  /** Listed only: no fixture yet. */
  untested: number;
}

export function coverage(sources: readonly JobSource[], market?: Market): CoverageCounts {
  const out: CoverageCounts = { supported: 0, manual: 0, blocked: 0, untested: 0 };
  for (const s of sources.filter((x) => !market || x.markets.includes(market))) {
    out[s.aliasOf ? 'blocked' : s.import === 'untested' ? 'untested' : s.discovery === 'permitted' ? 'supported' : 'manual']++;
  }
  return out;
}
