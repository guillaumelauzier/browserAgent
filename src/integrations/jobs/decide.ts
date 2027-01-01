/**
 * May this action run on this job source? Deterministic and fail-closed.
 * "Allowed" is necessary, not sufficient: the domain policy, manual-only sites
 * and approvals (src/security) still apply to whatever a later adapter does.
 */
import { isManualOnlyDomain } from '../../security/policy/SecurityPolicy';
import { findJobSource, JOB_PROVIDERS, JOB_SOURCE_GRANTS, MANUAL_ACTIONS, SOURCE_ACTIONS, type JobAction, type JobMarket, type JobProviderId, type JobSite, type JobSourceGrant } from './registry';

/** A review older than this no longer counts: the source may have changed its terms. */
export const REVIEW_VALID_DAYS = 180;
const DAY_MS = 86_400_000;

export interface JobActionRequest {
  market: JobMarket;
  provider: JobProviderId;
  locale: string;
  action: JobAction;
  /** The page or endpoint the action would use. Not needed for the manual paths. */
  url?: string;
  /** Where the page load ended, when it is known. */
  landedUrl?: string;
  /** Employer named by the listing, and the one named by the page reached. Compared before drafting or submitting. */
  expectedEmployer?: string;
  landedEmployer?: string;
}

export type JobRefusal =
  | 'unknown_source' | 'unsupported_domain' | 'blocked' | 'left_source' | 'different_employer'
  | 'not_reviewed' | 'revoked' | 'review_expired';

export type JobDecision = { allowed: true; reason: string } | { allowed: false; code: JobRefusal; reason: string; manualPath: string };

export const MANUAL_PATH: Record<JobAction, string> = {
  paste_vacancy: 'Copy the vacancy text yourself and paste it.',
  import_file: 'Choose a CSV file of vacancies that you prepared.',
  discover: 'Search the site yourself, then paste a vacancy or import a CSV file.',
  import_listing: 'Open the vacancy yourself, copy its text and paste it.',
  draft_form: 'Open the application form yourself and fill it in.',
  submit_application: 'Check and submit the application yourself on the site.',
};

export function onJobSite(url: string | undefined, site: JobSite): boolean {
  try {
    const u = new URL(url ?? '');
    // The exact origin: no lookalike, subdomain, other port, http or embedded credentials.
    return u.origin === site.origin && !u.username && !u.password && (!site.pathPrefix || u.pathname.startsWith(site.pathPrefix));
  } catch {
    return false;
  }
}

const employerKey = (s: string | undefined) => (s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/** Whole YYYY-MM-DD date in the past and still valid. A malformed or future date does not count. */
function reviewIsCurrent(day: string, now: number): boolean {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day) : NaN;
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === day && at <= now && now - at <= REVIEW_VALID_DAYS * DAY_MS;
}

export function decideJobAction(req: JobActionRequest, now: number, grants: readonly JobSourceGrant[] = JOB_SOURCE_GRANTS): JobDecision {
  const refuse = (code: JobRefusal, reason: string): JobDecision => ({ allowed: false, code, reason, manualPath: MANUAL_PATH[req.action] ?? MANUAL_PATH.import_listing });

  const source = findJobSource(req.market, req.provider);
  if (!source) return refuse('unknown_source', 'This source is not registered for this market.');
  const { name, blocked } = JOB_PROVIDERS[source.provider];
  if ((MANUAL_ACTIONS as readonly string[]).includes(req.action)) return { allowed: true, reason: 'You supply the text or file; the extension does not contact the site.' };
  if (!(SOURCE_ACTIONS as readonly string[]).includes(req.action)) return refuse('not_reviewed', 'This is not a registered job action, so nobody has reviewed it.');

  // Before any grant is read, so that no grant or CRM exception can reach LinkedIn.
  if (blocked || isManualOnlyDomain(req.url) || isManualOnlyDomain(req.landedUrl)) return refuse('blocked', `${blocked ? name : 'LinkedIn'} is manual-only: the extension does not automate any job action there.`);

  const site = source.sites.find((s) => s.locale === req.locale && onJobSite(req.url, s));
  if (!site) return refuse('unsupported_domain', `This address is not a registered ${name} site for this market and locale.`);

  const applies = req.action === 'draft_form' || req.action === 'submit_application';
  const expected = employerKey(req.expectedEmployer);
  const landed = employerKey(req.landedEmployer);
  if ((expected && landed && expected !== landed) || (applies && (!expected || !landed))) {
    return refuse('different_employer', 'The page reached is not confirmed to belong to the employer named in the vacancy. Check the employer before going further.');
  }
  // An employer's own application system is another site, with its own terms.
  if (req.landedUrl !== undefined && !onJobSite(req.landedUrl, site)) return refuse('left_source', `The page left ${name}. Permission for ${name} does not cover the site it led to.`);

  const matching = grants.filter((g) => g.market === req.market && g.provider === req.provider && g.locale === req.locale && g.origin === site.origin && g.action === req.action);
  // One withdrawal outweighs any other entry.
  if (matching.some((g) => g.revokedOn !== undefined)) return refuse('revoked', `The authorization for this action on ${name} was withdrawn.`);
  const reviewed = matching.filter((g) => {
    if (g.reviewer !== 'owner' && g.reviewer !== 'legal') return false;
    try {
      const evidence = new URL(g.evidenceUrl);
      return evidence.protocol === 'https:' && !evidence.username && !evidence.password;
    } catch {
      return false;
    }
  });
  if (!reviewed.length) return refuse('not_reviewed', `The owner has not reviewed ${name}'s terms for this action.`);
  if (!reviewed.some((g) => reviewIsCurrent(g.reviewedOn, now))) return refuse('review_expired', `The review of ${name}'s terms is out of date.`);
  return { allowed: true, reason: `Reviewed for this action on ${name}. Approvals still apply.` };
}
