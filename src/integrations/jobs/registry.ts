/**
 * Job-source registry (#341): what is known, and allowed, for each supported
 * market/source pair. It is data only. No adapter exists and nothing here
 * opens a page or makes a request.
 *
 * Nothing is permitted by default: an automated action needs a matching entry
 * in JOB_SOURCE_GRANTS, which is empty until the owner has reviewed the
 * source's own terms (docs/PROVIDER-COMPATIBILITY.md#job-sources).
 */

export type JobMarket = 'europe' | 'canada' | 'switzerland' | 'uae';

export type JobProviderId =
  | 'indeed' | 'linkedin' | 'stepstone' | 'eures' | 'wttj' | 'jobbank' | 'jobillico' | 'eluta'
  | 'jobs_ch' | 'jobup_ch' | 'jobscout24' | 'job_room' | 'bayt' | 'naukrigulf' | 'gulftalent';

/** Owner-driven paths: they parse what the owner supplies and never touch the source. */
export const MANUAL_ACTIONS = ['paste_vacancy', 'import_file'] as const;
/** Actions that would touch the source's site or API. Each one needs its own grant. */
export const SOURCE_ACTIONS = ['discover', 'import_listing', 'draft_form', 'submit_application'] as const;
export type ManualAction = (typeof MANUAL_ACTIONS)[number];
export type SourceAction = (typeof SOURCE_ACTIONS)[number];
export type JobAction = ManualAction | SourceAction;

/** A page the source publishes about its own rules or API. */
export interface PolicyEvidence {
  kind: 'terms' | 'developer';
  url: string;
  /** Date (YYYY-MM-DD) the address was found in search results. This is not a reading of the page. */
  locatedOn: string;
  /** Date the page itself was read. Unset: its content is unresolved. */
  readOn?: string;
}

export interface JobProvider {
  name: string;
  /** Never automated, whatever a grant says. */
  blocked?: boolean;
  /** Empty when no official page was found. */
  evidence: readonly PolicyEvidence[];
  /** `unresolved` until read from an official page. */
  authentication: string;
  limits: string;
  externalAts: string;
}

/** One regional site of a source. Only these exact origins count as the source. */
export interface JobSite {
  locale: string;
  origin: string;
  /** Set when the origin also hosts unrelated content. */
  pathPrefix?: string;
}

export interface JobSourcePair {
  market: JobMarket;
  provider: JobProviderId;
  sites: readonly JobSite[];
  /** Date of the owner or legal review; null until one happened. An agent's reading is not a review. */
  reviewedOn: string | null;
  reviewer: 'pending_owner_review' | 'owner' | 'legal';
}

/**
 * Permission for ONE action on ONE site. A grant for a listing feed says
 * nothing about drafting or submitting an application.
 */
export interface JobSourceGrant {
  market: JobMarket;
  provider: JobProviderId;
  locale: string;
  origin: string;
  action: SourceAction;
  evidenceUrl: string;
  /** Date the evidence was read and reviewed (YYYY-MM-DD). It expires after REVIEW_VALID_DAYS. */
  reviewedOn: string;
  reviewer: 'pending_owner_review' | 'owner' | 'legal';
  /** Set when the source or the owner withdrew the authorization. */
  revokedOn?: string;
}

/** No source has been reviewed by the owner yet, so nothing automated is enabled. */
export const JOB_SOURCE_GRANTS: readonly JobSourceGrant[] = [];

export const MARKET_LABEL: Record<JobMarket, string> = { europe: 'Europe', canada: 'Canada', switzerland: 'Switzerland', uae: 'UAE' };

const LOCATED = '2026-12-23';
const terms = (url: string): PolicyEvidence => ({ kind: 'terms', url, locatedOn: LOCATED });
const developer = (url: string): PolicyEvidence => ({ kind: 'developer', url, locatedOn: LOCATED });
const unresolved = { authentication: 'unresolved', limits: 'unresolved', externalAts: 'unresolved' };

/** Shared by every market a source serves. */
export const JOB_PROVIDERS: Record<JobProviderId, JobProvider> = {
  indeed: { name: 'Indeed', evidence: [terms('https://www.indeed.com/legal'), developer('https://docs.indeed.com/legal-terms/developer-agreement'), developer('https://docs.indeed.com/legal-terms/indeed-apply')], ...unresolved },
  linkedin: { name: 'LinkedIn Jobs', blocked: true, evidence: [terms('https://www.linkedin.com/legal/user-agreement')], ...unresolved },
  stepstone: { name: 'StepStone', evidence: [terms('https://www.stepstone.de/Ueber-StepStone/legal-notes/general-terms-use/')], ...unresolved },
  eures: { name: 'EURES', evidence: [terms('https://eures.ec.europa.eu/data-protection-statements/data-protection-statement-and-specific-terms-and-conditions-use-eures-portal-services_en')], ...unresolved },
  wttj: { name: 'Welcome to the Jungle', evidence: [terms('https://www.welcometothejungle.com/en/pages/terms'), developer('https://developers.welcomekit.co/')], ...unresolved },
  jobbank: { name: 'Job Bank', evidence: [terms('https://www.jobbank.gc.ca/reg/indregistertermsofuse'), terms('https://www.guichetemplois.gc.ca/conditionsutilisationchercheur')], ...unresolved },
  jobillico: { name: 'Jobillico', evidence: [terms('https://www.jobillico.com/terms-condition')], ...unresolved },
  eluta: { name: 'Eluta', evidence: [], ...unresolved },
  jobs_ch: { name: 'jobs.ch', evidence: [terms('https://www.jobs.ch/en/terms/')], ...unresolved },
  jobup_ch: { name: 'jobup.ch', evidence: [terms('https://jobup.ch/en/terms/')], ...unresolved },
  jobscout24: { name: 'JobScout24', evidence: [terms('https://www.jobscout24.ch/en/legal-notes/')], ...unresolved },
  job_room: { name: 'Job-Room', evidence: [terms('https://www.arbeit.swiss/en/legal-information')], ...unresolved },
  bayt: { name: 'Bayt', evidence: [terms('https://www.bayt.com/en/pages/terms/')], ...unresolved },
  naukrigulf: { name: 'Naukrigulf', evidence: [terms('https://www.naukrigulf.com/ni/nilinks/nkr_links.php?open=tos')], ...unresolved },
  gulftalent: { name: 'GulfTalent', evidence: [terms('https://www.gulftalent.com/terms')], ...unresolved },
};

const sites = (origin: string, ...locales: string[]): JobSite[] => locales.map((locale) => ({ locale, origin }));
const pair = (market: JobMarket, provider: JobProviderId, ...s: JobSite[]): JobSourcePair => ({ market, provider, sites: s, reviewedOn: null, reviewer: 'pending_owner_review' });
const LINKEDIN = 'https://www.linkedin.com';

export const JOB_SOURCES: readonly JobSourcePair[] = [
  pair('europe', 'indeed', ...sites('https://de.indeed.com', 'de-DE'), ...sites('https://fr.indeed.com', 'fr-FR'), ...sites('https://ie.indeed.com', 'en-IE')),
  pair('europe', 'linkedin', ...sites(LINKEDIN, 'en', 'de-DE', 'fr-FR')),
  pair('europe', 'stepstone', ...sites('https://www.stepstone.de', 'de-DE')),
  // europa.eu hosts every EU institution: only the EURES portal path is the source.
  pair('europe', 'eures', { locale: 'en', origin: 'https://europa.eu', pathPrefix: '/eures/' }),
  pair('europe', 'wttj', ...sites('https://www.welcometothejungle.com', 'en', 'fr-FR')),
  pair('canada', 'indeed', ...sites('https://ca.indeed.com', 'en-CA'), ...sites('https://emplois.ca.indeed.com', 'fr-CA')),
  pair('canada', 'linkedin', ...sites(LINKEDIN, 'en-CA', 'fr-CA')),
  pair('canada', 'jobbank', ...sites('https://www.jobbank.gc.ca', 'en-CA'), ...sites('https://www.guichetemplois.gc.ca', 'fr-CA')),
  pair('canada', 'jobillico', ...sites('https://www.jobillico.com', 'en-CA', 'fr-CA')),
  pair('canada', 'eluta', ...sites('https://www.eluta.ca', 'en-CA')),
  pair('switzerland', 'jobs_ch', ...sites('https://www.jobs.ch', 'de-CH', 'fr-CH', 'en-CH')),
  pair('switzerland', 'jobup_ch', ...sites('https://www.jobup.ch', 'fr-CH', 'en-CH')),
  pair('switzerland', 'jobscout24', ...sites('https://www.jobscout24.ch', 'de-CH', 'fr-CH', 'en-CH')),
  pair('switzerland', 'job_room', ...sites('https://www.job-room.ch', 'de-CH', 'fr-CH', 'it-CH', 'en-CH')),
  pair('switzerland', 'indeed', ...sites('https://ch.indeed.com', 'de-CH', 'en-CH')),
  pair('uae', 'bayt', ...sites('https://www.bayt.com', 'en-AE', 'ar-AE')),
  pair('uae', 'naukrigulf', ...sites('https://www.naukrigulf.com', 'en-AE')),
  pair('uae', 'gulftalent', ...sites('https://www.gulftalent.com', 'en-AE')),
  pair('uae', 'linkedin', ...sites(LINKEDIN, 'en-AE')),
  pair('uae', 'indeed', ...sites('https://ae.indeed.com', 'en-AE')),
];

export const findJobSource = (market: JobMarket, provider: JobProviderId): JobSourcePair | undefined => JOB_SOURCES.find((p) => p.market === market && p.provider === provider);
