import type { CandidateImportPreview, CandidateView, DraftPreview, SavedDraftView } from '../../candidate/service';
import type { AttachmentFile, AttachmentKind, CandidateAttachment, CandidateFact, CandidateProfile, DraftInput, DraftLanguage, FactInput } from '../../candidate/types';

/** A picked import file, read in the panel. */
export interface CandidateImportFile {
  fileName: string;
  text: string;
  /** Language of a plain-text file; an exported profile names its own. */
  language: DraftLanguage;
}

/** Side-panel requests for the candidate profile (#342). Local only: no request here reaches a model, a page or an employer. */
export type CandidateRequest =
  | { type: 'candidateProfiles' }
  | { type: 'candidateProfileCreate'; name: string }
  | { type: 'candidateProfileDelete'; profileId: string }
  | { type: 'candidateProfileGet'; profileId: string }
  /** With `edit`, corrects a fact at the revision the owner saw. A saved fact is unverified. */
  | { type: 'candidateFactSave'; profileId: string; fact: FactInput; edit?: { id: string; revision: number } }
  | { type: 'candidateFactVerify'; profileId: string; id: string; revision: number }
  | { type: 'candidateFactDelete'; profileId: string; id: string }
  /** Name, size and hash only; the panel never sends the file. With `id`, approves a new version. */
  | { type: 'candidateAttachmentSave'; profileId: string; kind: AttachmentKind; file: AttachmentFile; id?: string }
  /** The hash of the file the owner picked again, or null when it no longer exists. */
  | { type: 'candidateAttachmentCheck'; profileId: string; id: string; sha256: string | null }
  | { type: 'candidateAttachmentDelete'; profileId: string; id: string }
  | { type: 'candidateImportPreview'; profileId: string; file: CandidateImportFile }
  | { type: 'candidateImportApply'; profileId: string; file: CandidateImportFile; digest: string }
  | { type: 'candidateExport'; profileId: string }
  | { type: 'candidateDraftPreview'; profileId: string; input: DraftInput }
  | { type: 'candidateDraftSave'; profileId: string; input: DraftInput; digest: string }
  | { type: 'candidateDraftDelete'; profileId: string; id: string }
  /** Plain text for the owner; refused while the draft has an unsupported claim or file. */
  | { type: 'candidateDraftExport'; profileId: string; id: string };

export interface CandidateResponseMap {
  candidateProfiles: CandidateProfile[];
  candidateProfileCreate: CandidateProfile;
  candidateProfileDelete: true;
  candidateProfileGet: CandidateView;
  candidateFactSave: CandidateFact;
  candidateFactVerify: CandidateFact;
  candidateFactDelete: true;
  candidateAttachmentSave: CandidateAttachment;
  candidateAttachmentCheck: CandidateAttachment;
  candidateAttachmentDelete: true;
  candidateImportPreview: CandidateImportPreview;
  candidateImportApply: { added: number; skipped: number };
  candidateExport: { name: string; json: string };
  candidateDraftPreview: DraftPreview;
  candidateDraftSave: SavedDraftView;
  candidateDraftDelete: true;
  candidateDraftExport: { name: string; text: string };
}
