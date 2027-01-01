/**
 * What an approved register must provide (#368). An adapter returns entries; it
 * never decides whether an entry belongs to a company (see ./check.ts).
 */
import type { FormerName, LookupOutcome, Registration, RegistrationState } from '../types';

/** One official register the owner has approved for use. */
export interface RegistrySource {
  /** Register id, equal to `Registration.authority`. */
  authority: string;
  jurisdiction: string;
  /** `official_extract`: a file the owner supplied. `lookup`: a permitted online service. */
  access: 'official_extract' | 'lookup';
  /** Whether a query costs money. Paid sources are skipped unless the caller allows them for this run. */
  paid: boolean;
  /** Public publisher page supplied with an official extract. */
  publisherUrl?: string;
  /** The configured role that approved this source, and when. */
  approval: { role: string; at: number };
}

export interface RegistryEntry {
  registration: Registration;
  legalName: string;
  status?: { state: RegistrationState; since?: string };
  formerNames: FormerName[];
  country?: string;
  /** Where in the source, e.g. `row 12`. */
  locator: string;
  /** Not present for an extract. */
  url?: string;
  /** Anything read but not understood, e.g. an unknown status word. Shown to the reviewer, never guessed. */
  notes: string[];
}

export interface RegistryReply {
  /** Release, edition or snapshot id of the data. */
  sourceVersion: string;
  /** The moment the data describes. For an extract this is its own date, not the import date. */
  asOf: number;
  entries: RegistryEntry[];
}

export type RegistryQuery = { number: string } | { name: string };

export interface RegistryAdapter {
  source: RegistrySource;
  /** An empty `entries` means the register has no such entry. Throw `RegistryError` when it could not be asked. */
  find(query: RegistryQuery, signal: AbortSignal): Promise<RegistryReply>;
}

export class RegistryError extends Error {
  constructor(readonly outcome: Exclude<LookupOutcome, 'no_result'>, message: string) {
    super(message);
    this.name = 'RegistryError';
  }
}
