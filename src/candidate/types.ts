import { AgentError } from '../shared/types/results';

/**
 * Local candidate profile (#342). There is no kind for demographic answers,
 * credentials, identity scans or signatures, so they have nowhere to be
 * stored; `sensitive.ts` also refuses them inside the text of another kind.
 */
export const FACT_KINDS = ['contact', 'employment', 'skill', 'qualification', 'portfolio', 'language', 'location', 'work_eligibility', 'compensation'] as const;
export type FactKind = (typeof FACT_KINDS)[number];

/** What the owner allows a fact to be used for. No use covers sending it to a model or an employer. */
export const FACT_USES = ['cv', 'cover_letter', 'application_form'] as const;
export type FactUse = (typeof FACT_USES)[number];

export const DRAFT_LANGUAGES = ['en', 'fr', 'es', 'de', 'it', 'ar'] as const;
export type DraftLanguage = (typeof DRAFT_LANGUAGES)[number];

export const ATTACHMENT_KINDS = ['cv', 'cover_letter', 'portfolio', 'certificate'] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

export type FactSource =
  | { kind: 'owner'; note: string }
  | { kind: 'import'; fileName: string }
  | { kind: 'attachment'; attachmentId: string };

export interface CandidateProfile {
  id: string;
  name: string;
  createdAt: number;
}

/** What the owner enters. `texts` holds the owner's own wording per language; nothing is translated. */
export interface FactInput {
  kind: FactKind;
  texts: Partial<Record<DraftLanguage, string>>;
  /** YYYY-MM-DD: the date from which the fact holds (for employment, its start). */
  effectiveDate: string;
  uses: FactUse[];
  source: FactSource;
}

export interface CandidateFact extends FactInput {
  profileId: string;
  id: string;
  revision: number;
  /** The owner's confirmation, valid only for this revision and, for a fact taken from a file, that file version. */
  verified?: { at: number; revision: number; sourceSha256?: string };
  createdAt: number;
  updatedAt: number;
}

/** An approved file, by reference: its name, size and hash. The content is never stored. */
export interface AttachmentFile {
  name: string;
  size: number;
  sha256: string;
}

export interface CandidateAttachment extends AttachmentFile {
  profileId: string;
  id: string;
  kind: AttachmentKind;
  version: number;
  approvedAt: number;
  /** Result of the last check: `changed` means the picked file is not the approved version. */
  status: 'current' | 'changed' | 'removed';
  checkedAt: number;
}

export type DraftKind = 'cv' | 'cover_letter';

export interface DraftInput {
  kind: DraftKind;
  language: DraftLanguage;
  role: string;
  employer: string;
  /** Untrusted text: only orders facts and raises questions. Never stored. */
  listing: string;
  /** Facts the owner leaves out of this draft. */
  exclude: string[];
  attachmentIds: string[];
}

/**
 * A saved draft holds references, not sentences: a claim is a fact at a
 * revision, so an unsupported claim cannot be written here, and deleting a
 * fact leaves no copy of its text.
 */
export interface CandidateDraft {
  profileId: string;
  id: string;
  kind: DraftKind;
  language: DraftLanguage;
  role: string;
  employer: string;
  claims: { factId: string; revision: number }[];
  attachments: { attachmentId: string; sha256: string }[];
  createdAt: number;
}

export interface CandidateSnapshot {
  profile: CandidateProfile;
  facts: CandidateFact[];
  attachments: CandidateAttachment[];
  drafts: CandidateDraft[];
}

export const LIMITS = { name: 120, factText: 1_000, listing: 50_000, facts: 500, attachments: 50, drafts: 200, importChars: 1_000_000, fileBytes: 20_000_000 } as const;

/** Refusals carry fixed text only: candidate content never travels in an error. */
export const refuse = (message: string): AgentError => new AgentError('INVALID_ACTION', message, false);
export const notFound = (what: string): AgentError => new AgentError('NOT_FOUND', `${what} not found in this profile.`, false);
export const conflict = (message: string): AgentError => new AgentError('INVALID_STATE', message, false);
