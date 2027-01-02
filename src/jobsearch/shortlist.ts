/**
 * From imported listings to a shortlist and a review queue (#362). Local and
 * deterministic. It never opens a page, submits anything or contacts anyone.
 */
import { groupListings, jobKeys, type DuplicateDecision, type JobGroup, type PossibleDuplicate } from './duplicates';
import type { ListingWarning } from './listing';
import { exclusion, matchJob, prepareProfile, type MatchFact, type JobMatch, type JobPreferences } from './match';
import type { JobListing } from './listing';
import { filterGroup, type ListingFilter } from './sources/filter';

export interface ShortlistInput {
  listings: readonly JobListing[];
  facts: readonly MatchFact[];
  preferences: JobPreferences;
  filters?: ListingFilter;
  /** `YYYY-MM-DD` in the owner's time zone. */
  today: string;
  /** Job keys (`jobKeys`) of applications already sent or still uncertain. */
  applied?: readonly string[];
  duplicates?: readonly DuplicateDecision[];
}

export interface RankedJob {
  group: JobGroup;
  match: JobMatch;
  warnings: ListingWarning[];
  /** Why it waits for the owner; empty on the shortlist. */
  review: string[];
}

export interface Shortlist {
  jobs: RankedJob[];
  review: RankedJob[];
  /** Left out, always with the reason. */
  suppressed: { group: JobGroup; reason: 'expired' | 'already_applied' | 'excluded'; detail: string }[];
  possibleDuplicates: PossibleDuplicate[];
}

const REVIEW_TEXT: Partial<Record<ListingWarning['code'], string>> = {
  payment_request: 'Asks the applicant for money or a fee. Treat as suspicious.',
  hidden_instructions: 'Contains text addressed to a program. It was ignored.',
  no_employer: 'Names no employer.',
  no_title: 'Has no title.',
  unsafe_link: 'The application link cannot be used.',
  deadline_conflict: 'Names several deadlines.',
  deadline_unreadable: 'Its deadline cannot be read with certainty.',
  identity_conflict: 'This source entry has conflicting application details. Verify it before using the listing.',
};

export function buildShortlist(input: ShortlistInput): Shortlist {
  const { groups, possible } = groupListings(input.listings, input.duplicates);
  const terms = prepareProfile(input.facts);
  const applied = new Set(input.applied);
  const waiting = new Set(possible.flatMap((p) => [p.a, p.b]));
  const out: Shortlist = { jobs: [], review: [], suppressed: [], possibleDuplicates: possible };
  for (const group of groups) {
    const dates = [...new Set(group.listings.flatMap((l) => l.deadline.dates))].sort();
    const latest = dates[dates.length - 1];
    if (jobKeys(group).some((k) => applied.has(k))) {
      out.suppressed.push({ group, reason: 'already_applied', detail: 'You already applied, or an application is still unconfirmed.' });
      continue;
    }
    // Expired only when every published date has passed.
    if (latest && latest < input.today && group.listings.every((l) => l.deadline.dates.length > 0)) {
      out.suppressed.push({ group, reason: 'expired', detail: `Closed on ${latest}.` });
      continue;
    }
    const filtered = input.filters ? filterGroup(group.listings, input.filters) : undefined;
    const excluded = group.listings.map((l) => exclusion(l, input.preferences)).find(Boolean) ?? filtered?.excluded;
    if (excluded) {
      out.suppressed.push({ group, reason: 'excluded', detail: excluded });
      continue;
    }
    const warnings = group.listings.flatMap((l) => l.warnings);
    const match = matchJob(group, terms, input.preferences);
    const review = [...new Set([
      ...warnings.flatMap((w) => REVIEW_TEXT[w.code] ?? []),
      ...(dates[0] && dates[0] < input.today ? [`One source says it closed on ${dates[0]}.`] : []),
      ...(waiting.has(group.id) ? ['May be the same job as another entry.'] : []),
      ...(filtered?.review ?? []),
      ...(match.fit === 'uncertain' ? ['Too little information to judge the fit.'] : []),
    ])];
    (review.length ? out.review : out.jobs).push({ group, match, warnings, review });
  }
  const order = (a: RankedJob, b: RankedJob) =>
    b.match.score - a.match.score || (a.group.primary.deadline.dates[0] ?? '9').localeCompare(b.group.primary.deadline.dates[0] ?? '9') || a.group.id.localeCompare(b.group.id);
  out.jobs.sort(order);
  out.review.sort(order);
  return out;
}
