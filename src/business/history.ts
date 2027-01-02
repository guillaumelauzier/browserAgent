/**
 * Keeps the history of a company's own pages bounded (#367). Every refresh
 * records all values of a page again. Without this, the limit per field is
 * reached after a few refreshes of a page with many products.
 */
import { valuesAgree } from './compare';
import { MAX_AGE_MS } from './status';
import { BUSINESS_FIELDS, type BusinessField, type BusinessRecord, type Observation } from './types';
import { BUSINESS_LIMITS } from './validate';

const lists = (record: BusinessRecord) => BUSINESS_FIELDS.flatMap((field) => (record.fields[field] ? [[field, record.fields[field] as Observation[]] as const] : []));
const sameClaim = (field: BusinessField, a: Observation, b: Observation) =>
  a.sourceType === b.sourceType && a.url === b.url && a.method === b.method && a.confidence === b.confidence && valuesAgree(field, a.value as never, b.value as never);

/** After a page was read again at `now`: marks what the new reading replaces. `complete`: the page no longer says anything else. */
export function supersede(record: BusinessRecord, url: string, now: number, complete: boolean): void {
  for (const [field, list] of lists(record)) {
    const page = list.filter((o) => o.sourceType === 'company_website' && o.url === url && o.supersededAt === undefined);
    const fresh = page.filter((o) => o.observedAt === now);
    for (const o of page) if (o.observedAt < now && (complete || fresh.some((f) => sameClaim(field, o, f)))) o.supersededAt = now;
  }
}

/**
 * Joins readings that only repeat each other: the first date stays and the
 * newest reading stays as it is. A joined reading never covers more than the
 * age at which a claim expires, so history never looks older than it was.
 */
export function joinRepeats(record: BusinessRecord, keep: ReadonlySet<string>): void {
  for (const [field, list] of lists(record)) {
    const next: Observation[] = [];
    for (const o of [...list].sort((a, b) => a.observedAt - b.observedAt)) {
      const before = o.sourceType === 'company_website' && o.supersededAt !== undefined && !keep.has(o.id)
        ? next.find((a) => a.supersededAt === o.observedAt && sameClaim(field, a, o) && o.supersededAt! - a.observedAt <= MAX_AGE_MS.company_website)
        : undefined;
      if (before) before.supersededAt = o.supersededAt!;
      else next.push(o);
    }
    (record.fields as Record<BusinessField, Observation[]>)[field] = next;
  }
}

/** Drops the oldest replaced claims of the company's pages until `incoming` more fit. Current claims and `keep` always stay. */
export function makeRoom(record: BusinessRecord, incoming: number, keep: ReadonlySet<string>): void {
  for (const [field, list] of lists(record)) {
    const over = list.length + incoming - BUSINESS_LIMITS.observationsPerField;
    if (over <= 0) continue;
    const drop = new Set(list.filter((o) => o.sourceType === 'company_website' && o.supersededAt !== undefined && !keep.has(o.id)).sort((a, b) => a.supersededAt! - b.supersededAt!).slice(0, over));
    (record.fields as Record<BusinessField, Observation[]>)[field] = list.filter((o) => !drop.has(o));
  }
}

/** No field can take another observation. */
export const isFull = (record: BusinessRecord): boolean => lists(record).some(([, list]) => list.length >= BUSINESS_LIMITS.observationsPerField);
