/**
 * The jobs the owner brought, per candidate profile (#362, #370), so that a run
 * and the Applications page work on the same list. In session storage: Chrome
 * keeps it in memory and drops it when the browser closes. It holds listings
 * and search preferences, never a fact of the profile.
 */
import type { JobListing } from './listing';
import type { ShortlistInput } from './shortlist';

/** All that decides the shortlist, next to the facts, the day and earlier applications. */
export type JobInboxEntry = Omit<ShortlistInput, 'facts' | 'today' | 'applied'>;

export interface InboxArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

const keyOf = (profileId: string) => `jobInbox:${profileId}`;
const LAST = 'jobInboxProfile';

export class JobInbox {
  constructor(private readonly area: InboxArea) {}

  async get(profileId: string): Promise<JobInboxEntry | undefined> {
    const key = keyOf(profileId);
    return (await this.area.get(key))[key] as JobInboxEntry | undefined;
  }

  /** Rejects when it does not fit; what was kept before stays. */
  async put(profileId: string, entry: JobInboxEntry): Promise<void> {
    if (entry.listings.length) await this.area.set({ [keyOf(profileId)]: entry, [LAST]: profileId });
    else await this.area.remove(keyOf(profileId));
  }

  remove(profileId: string): Promise<void> {
    return this.area.remove(keyOf(profileId));
  }

  /** The profile the Applications page opens with. */
  async last(): Promise<string | undefined> {
    return (await this.area.get(LAST))[LAST] as string | undefined;
  }

  openWith(profileId: string): Promise<void> {
    return this.area.set({ [LAST]: profileId });
  }
}

/** What a draft takes from a listing. */
export const draftOf = (l: JobListing): { role: string; employer: string; listing: string } => ({ role: l.title, employer: l.employer, listing: [...l.requirements.map((r) => r.text), ...l.skills].map((t) => `- ${t}`).join('\n') });
