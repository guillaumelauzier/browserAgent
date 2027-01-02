/**
 * Business record contracts (#343): what a company says about itself, what an
 * independent register confirms and what is still unknown.
 *
 * A record stores observations, failed lookups and explicit human reviews.
 * It never stores a conclusion: field status is derived (./status.ts), and
 * there is no field for approving or rejecting a business relationship.
 */

export const BUSINESS_SCHEMA_VERSION = 1;

/** Fields with one true value: two current values that differ are a conflict. */
export const SINGLE_FIELDS = ['legalName', 'country', 'registration', 'registrationStatus', 'officialDomain', 'parent'] as const;
/** Fields that hold a set: each observation adds one member. */
export const SET_FIELDS = ['tradingNames', 'formerNames', 'subsidiaries', 'products', 'industries', 'markets', 'businessModels', 'channels'] as const;
export const BUSINESS_FIELDS = [...SINGLE_FIELDS, ...SET_FIELDS] as const;
export type BusinessField = (typeof BUSINESS_FIELDS)[number];

/** One entry in one official register. All three parts are needed to name it. */
export interface Registration {
  /** Stable id of the register, e.g. `example-registry-a` (a lower-case slug, not a display name). */
  authority: string;
  number: string;
  /** ISO 3166-1 alpha-2, with an optional subdivision: `XA` or `XA-01`. */
  jurisdiction: string;
}

/** A number as a source states it: a website often names no register. An incomplete claim identifies nothing. */
export type RegistrationClaim = Pick<Registration, 'number'> & Partial<Registration>;

export const REGISTRATION_STATES = ['active', 'suspended', 'in_liquidation', 'dissolved'] as const;
export type RegistrationState = (typeof REGISTRATION_STATES)[number];

/** Dates are `YYYY-MM-DD`. */
export interface FormerName {
  name: string;
  from?: string;
  until?: string;
}

export interface RelatedEntity {
  name: string;
  registration?: RegistrationClaim;
}

export const CHANNEL_PURPOSES = ['general', 'sales', 'support', 'press', 'partnerships', 'careers', 'legal', 'billing'] as const;
export type ChannelPurpose = (typeof CHANNEL_PURPOSES)[number];

/** A contact point the business publishes for the public. Never a named person's mailbox or a mobile. */
export type BusinessChannel =
  | { kind: 'email'; value: string }
  | { kind: 'phone'; value: string; line: 'fixed' | 'toll_free'; purpose: ChannelPurpose }
  | { kind: 'contact_page' | 'social_page'; value: string };

export const BUSINESS_MODELS = ['subscription', 'software_as_a_service', 'usage_based', 'licensing', 'marketplace', 'professional_services', 'retail', 'advertising', 'freemium', 'hardware_sales'] as const;
export type BusinessModel = (typeof BUSINESS_MODELS)[number];

export interface FieldValues {
  legalName: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
  registration: RegistrationClaim;
  registrationStatus: { state: RegistrationState; since?: string };
  /** Host name only. */
  officialDomain: string;
  parent: RelatedEntity;
  tradingNames: string;
  formerNames: FormerName;
  subsidiaries: RelatedEntity;
  products: string;
  industries: string;
  markets: string;
  businessModels: BusinessModel;
  channels: BusinessChannel;
}

export const SOURCE_TYPES = ['company_website', 'registry', 'third_party', 'owner'] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const OBSERVATION_METHODS = ['structured_markup', 'visible_text', 'manual_reading', 'model_extraction', 'registry_lookup', 'official_extract', 'owner_entry'] as const;
export type ObservationMethod = (typeof OBSERVATION_METHODS)[number];

export const CONFIDENCES = ['high', 'medium', 'low'] as const;
export type Confidence = (typeof CONFIDENCES)[number];

export interface Observation<V = unknown> {
  id: string;
  value: V;
  sourceType: SourceType;
  /** Registry sources only: the register entry this was read from. It must be this company's own entry to count. */
  registryEntry?: Registration;
  /** Optional only for an owner entry or an official extract the owner supplied. */
  url?: string;
  /** Where on the page or extract: selector, heading or section. Optional only for an owner entry. */
  locator?: string;
  /** Epoch ms. */
  observedAt: number;
  /** When the dated registry edition was obtained, if known. */
  retrievedAt?: number;
  /** When a fresh read of this exact website page replaced the claim. */
  supersededAt?: number;
  method: ObservationMethod;
  confidence: Confidence;
}

export const LOOKUP_OUTCOMES = ['unreachable', 'access_denied', 'not_offered', 'no_result'] as const;
export type LookupOutcome = (typeof LOOKUP_OUTCOMES)[number];

/** We looked and got no value. `no_result` is not evidence against the company. */
export interface FailedLookup {
  id: string;
  fields: BusinessField[];
  sourceType: Exclude<SourceType, 'owner'>;
  at: number;
  outcome: LookupOutcome;
  url?: string;
}

/** A person's explicit decision. The role is a configured id, never a name or an address. */
export interface AuthorizedReview {
  reviewerRole: string;
  reviewedAt: number;
}

export type KybReview =
  | { status: 'not_started' | 'in_review' }
  /** The review is finished. This says nothing about whether to do business with the company. */
  | { status: 'complete'; review: AuthorizedReview & { basis: { observationIds: string[]; note: string } } };

/** Everything that may be kept about checking a person: no name, document, contact or attribute. */
export interface IndividualCheck {
  id: string;
  status: 'not_started' | 'pending' | 'complete';
  provider?: { id: string; reference: string };
  review?: AuthorizedReview;
}

export interface BusinessRecord {
  schemaVersion: typeof BUSINESS_SCHEMA_VERSION;
  id: string;
  fields: { [F in BusinessField]?: Observation<FieldValues[F]>[] };
  failedLookups: FailedLookup[];
  kyb: KybReview;
  individualChecks: IndividualCheck[];
}
