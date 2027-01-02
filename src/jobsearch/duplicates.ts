/**
 * Groups reposts of one job across boards (#362). Certain evidence merges:
 * the same board entry, the employer's requisition ID, or the same application
 * page. Similar titles alone never merge; they are offered to the owner.
 */
import { fold } from './locale';
import { canonicalUrl, employerKey, requisitionKey, type JobListing, type Provenance } from './listing';

export type MatchReason = 'same_source_id' | 'same_requisition' | 'same_url' | 'owner';

export interface JobGroup {
  id: string;
  /** The entry shown first: the one with most facts. */
  primary: JobListing;
  listings: JobListing[];
  /** Every source of the job; nothing is dropped when entries are merged. */
  provenance: Provenance[];
  reasons: MatchReason[];
  /** Facts the entries disagree on. */
  conflicts: { field: 'salary' | 'deadline' | 'location' | 'remote'; values: string[] }[];
}

/** Two groups that may be the same job, for the owner to decide. */
export interface PossibleDuplicate {
  a: string;
  b: string;
  evidence: string[];
}

export interface DuplicateDecision {
  /** Listing IDs, one from each group. */
  a: string;
  b: string;
  same: boolean;
}

/** A title without "(m/f/d)" and the like, which boards add and drop. */
const plainTitle = (title: string) => fold(title).replace(/\(?\b(?:m|w|f|d|h|x)(?:\s?\/\s?(?:m|w|f|d|h|x))+\b\)?/g, ' ').replace(/\s+/g, ' ').trim();
const words = (title: string) => new Set(plainTitle(title).split(/[^\p{L}\p{N}+#]+/u).filter((w) => w.length > 1));

function similarity(a: Set<string>, b: Set<string>): number {
  const shared = [...a].filter((w) => b.has(w)).length;
  return shared ? shared / (a.size + b.size - shared) : 0;
}

const sameSource = (a: JobListing, b: JobListing) => a.provenance.sourceId === b.provenance.sourceId && a.provenance.market === b.provenance.market;
const place = (l: JobListing) => fold(l.location.raw ?? '').split(/[,(/-]/)[0]!.trim();

/** Facts that say two entries are different jobs, whatever else they share. */
const identityOf = (listing: JobListing) => ({ employer: employerKey(listing.employer), requisition: requisitionKey(listing.requisitionId) });

function contradict(a: JobListing, b: JobListing, left = identityOf(a), right = identityOf(b)): boolean {
  if (left.employer !== right.employer) return true;
  if (left.requisition && right.requisition) return left.requisition !== right.requisition;
  return sameSource(a, b) && !!a.sourceJobId && !!b.sourceJobId && a.sourceJobId !== b.sourceJobId;
}

/** An updated source entry can replace a preview only while its application identity agrees. */
export function mergeImportedListings(previous: readonly JobListing[], incoming: readonly JobListing[]): JobListing[] {
  const entries = new Map(previous.map((listing) => [listing.id, listing]));
  for (const listing of incoming) {
    const before = entries.get(listing.id);
    if (!before) {
      entries.set(listing.id, listing);
      continue;
    }
    if (before.warnings.some((warning) => warning.code === 'identity_conflict')) continue;
    const expected = canonicalUrl(before.applyUrl);
    const offered = canonicalUrl(listing.applyUrl);
    const requisition = requisitionKey(before.requisitionId);
    const sameRequisition = requisition && requisition === requisitionKey(listing.requisitionId);
    const specific = specificJobUrl(expected);
    const uncorroboratedTitle = plainTitle(before.title) !== plainTitle(listing.title) && !sameRequisition && !(specific && specific === offered);
    if (contradict(before, listing) || uncorroboratedTitle || (expected && offered && expected !== offered)) {
      entries.set(listing.id, { ...before, warnings: [...before.warnings, { code: 'identity_conflict', evidence: 'The source entry was reused with different job identity or application details.' }] });
    } else {
      // A copy that names no address or requisition does not erase the known one: the next copy is compared with it.
      entries.set(listing.id, {
        ...listing,
        ...(!listing.applyUrl && before.applyUrl && { applyUrl: before.applyUrl, ...(before.canonicalUrl && { canonicalUrl: before.canonicalUrl }) }),
        ...(!listing.requisitionId && before.requisitionId && { requisitionId: before.requisitionId }),
      });
    }
  }
  return [...entries.values()];
}

function specificJobUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const url = new URL(value);
  // A shared careers or apply endpoint does not identify a specific vacancy.
  const path = url.pathname.replace(/\/+$/, '');
  return (!path || /(?:^|\/)(?:jobs|careers|vacancies|apply|search|openings)$/i.test(path)) && !url.search && !url.hash ? undefined : value;
}

const richness = (l: JobListing) => [l.requisitionId, l.salary?.currency, l.deadline.dates[0], l.applyUrl, l.location.raw, l.skills.length, l.requirements.length].filter(Boolean).length;

function conflictsOf(listings: readonly JobListing[]): JobGroup['conflicts'] {
  const values: Record<JobGroup['conflicts'][number]['field'], (l: JobListing) => string | undefined> = {
    salary: (l) => (l.salary?.min ?? l.salary?.max) === undefined ? undefined : [l.salary!.currency, l.salary!.min, l.salary!.max, l.salary!.period].join(' '),
    deadline: (l) => l.deadline.dates.join(', ') || undefined,
    location: (l) => place(l) || undefined,
    remote: (l) => (l.remote === 'unknown' ? undefined : l.remote),
  };
  return (Object.keys(values) as (keyof typeof values)[]).flatMap((field) => {
    const seen = [...new Set(listings.flatMap((l) => values[field](l) ?? []))];
    return seen.length > 1 ? [{ field, values: seen }] : [];
  });
}

export function groupListings(input: readonly JobListing[], decisions: readonly DuplicateDecision[] = []): { groups: JobGroup[]; possible: PossibleDuplicate[] } {
  const items = input.map((listing, i) => ({ listing, i }));
  const identity = new Map(input.map((listing) => [listing, identityOf(listing)]));
  const disagrees = (a: JobListing, b: JobListing) => contradict(a, b, identity.get(a), identity.get(b));
  const places = new Map(input.map((listing) => [listing, place(listing)]));
  const parent = items.map((x) => x.i);
  const members = items.map((x) => [x.i]);
  const reasons = items.map(() => new Set<MatchReason>());
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  const apart = new Set(decisions.filter((d) => !d.same).map((d) => [d.a, d.b].sort().join('\n')));
  const separated = (a: number, b: number) => apart.size > 0 && members[a]!.some((x) => members[b]!.some((y) => apart.has([input[x]!.id, input[y]!.id].sort().join('\n'))));

  const join = (i: number, j: number, reason: MatchReason) => {
    const [a, b] = [root(i), root(j)];
    if (a === b) return void reasons[a]!.add(reason);
    if (separated(a, b)) return;
    // Every pair must agree, so one shared page cannot chain two different jobs together.
    if (reason !== 'owner' && members[a]!.some((x) => members[b]!.some((y) => disagrees(input[x]!, input[y]!)))) return;
    parent[b] = a;
    members[a]!.push(...members[b]!);
    reasons[b]!.forEach((r) => reasons[a]!.add(r));
    reasons[a]!.add(reason);
  };
  const joinBy = (key: (l: JobListing) => string | undefined, reason: MatchReason, usable: (list: number[]) => boolean = () => true) => {
    const buckets = new Map<string, number[]>();
    for (const { listing, i } of items) {
      const k = key(listing);
      if (!k) continue;
      const bucket = buckets.get(k) ?? [];
      bucket.push(i);
      buckets.set(k, bucket);
    }
    for (const list of buckets.values()) if (list.length > 1 && usable(list)) list.slice(1).forEach((j) => join(list[0]!, j, reason));
  };

  joinBy((l) => l.sourceJobId && `${l.provenance.sourceId}|${l.provenance.market}|${l.sourceJobId}`, 'same_source_id');
  joinBy((l) => {
    const { employer, requisition } = identity.get(l)!;
    return employer && requisition ? `${employer}|${requisition}` : undefined;
  }, 'same_requisition');
  // A page several jobs of one board point to is a general careers page, not evidence.
  joinBy((l) => specificJobUrl(l.canonicalUrl), 'same_url', (list) => !list.some((x, n) => list.slice(n + 1).some((y) => disagrees(input[x]!, input[y]!))));
  const byId = new Map(items.map(({ listing, i }) => [listing.id, i]));
  for (const d of decisions) {
    const [a, b] = [byId.get(d.a), byId.get(d.b)];
    if (d.same && a !== undefined && b !== undefined) join(a, b, 'owner');
  }

  const roots = items.filter((x) => root(x.i) === x.i).map((x) => x.i);
  const groups = roots.map((r): JobGroup => {
    const listings = members[r]!.slice().sort((a, b) => a - b).map((i) => input[i]!);
    const primary = listings.reduce((best, l) => (richness(l) > richness(best) ? l : best));
    return { id: listings.map((l) => l.id).sort()[0]!, primary, listings, provenance: listings.map((l) => l.provenance), reasons: [...reasons[r]!].sort(), conflicts: conflictsOf(listings) };
  });

  const possible: PossibleDuplicate[] = [];
  const byEmployer = new Map<string, JobGroup[]>();
  for (const g of groups) {
    const k = identity.get(g.primary)!.employer;
    if (!k) continue;
    const group = byEmployer.get(k) ?? [];
    group.push(g);
    byEmployer.set(k, group);
  }
  for (const list of byEmployer.values()) {
    const titles = list.map((g) => words(g.primary.title));
    list.forEach((a, x) => list.slice(x + 1).forEach((b, n) => {
      const score = similarity(titles[x]!, titles[x + 1 + n]!);
      const [p, q] = [places.get(a.primary), places.get(b.primary)];
      if (score < 0.6 || (p && q && p !== q)) return;
      if (a.listings.some((l) => b.listings.some((m) => disagrees(l, m) || (apart.size > 0 && apart.has([l.id, m.id].sort().join('\n')))))) return;
      possible.push({ a: a.id, b: b.id, evidence: [`Same employer: ${a.primary.employer}`, `Titles share ${Math.round(score * 100)}% of their words: “${a.primary.title}” and “${b.primary.title}”`, p && q ? `Same place: ${a.primary.location.raw}` : 'At least one entry names no place'] });
    }));
  }
  return { groups, possible };
}

/** Keys that identify the job on any board; the submission ledger stores them to prevent a second application (#364). */
export function jobKeys(group: Pick<JobGroup, 'listings'>): string[] {
  return [...new Set(group.listings.flatMap((l) => [
    ...(l.requisitionId && employerKey(l.employer) ? [`req:${employerKey(l.employer)}|${requisitionKey(l.requisitionId)}`] : []),
    ...(specificJobUrl(l.canonicalUrl) ? [`url:${l.canonicalUrl}`] : []),
    `job:${l.id}`,
  ]))].sort();
}
