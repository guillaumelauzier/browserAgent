import type { DraftChange, DraftIssueCode, DraftQuestion } from '../../../candidate/draft';
import type { FactProblem } from '../../../candidate/facts';
import type { AttachmentKind, DraftLanguage, FactKind, FactUse } from '../../../candidate/types';

export const KIND_LABEL: Record<FactKind, string> = {
  contact: 'Contact', employment: 'Employment', skill: 'Skill', qualification: 'Qualification', portfolio: 'Portfolio sample', language: 'Language',
  location: 'Location preference', work_eligibility: 'Work eligibility', compensation: 'Compensation preference',
};
export const USE_LABEL: Record<FactUse, string> = { cv: 'CV', cover_letter: 'Cover letter', application_form: 'Application form' };
export const LANGUAGE_LABEL: Record<DraftLanguage, string> = { en: 'English', fr: 'French', es: 'Spanish', de: 'German', it: 'Italian', ar: 'Arabic' };
export const FILE_LABEL: Record<AttachmentKind, string> = { cv: 'CV', cover_letter: 'Cover letter', portfolio: 'Portfolio sample', certificate: 'Certificate' };

export const PROBLEM_TEXT: Record<FactProblem, string> = {
  unverified: 'Not verified',
  source_removed: 'Its source file is gone: correct the source',
  source_changed: 'Its source file changed: verify again',
  not_yet_effective: 'Not effective yet',
};

const LEFT_OUT: Record<NonNullable<DraftChange['reason']>, string> = {
  ...PROBLEM_TEXT,
  not_permitted: 'Not permitted for this document',
  no_wording: 'No wording in this language',
  excluded: 'Left out by you',
  less_relevant: 'Less relevant to the listing',
};

export const changeText = (c: DraftChange): string => (c.op === 'kept' ? 'Kept in place' : c.op === 'moved' ? 'Moved: closer match to the listing' : `Left out: ${LEFT_OUT[c.reason!]}`);

export const ISSUE_TEXT: Record<DraftIssueCode, string> = {
  ...PROBLEM_TEXT,
  not_permitted: 'No longer permitted for this document',
  no_wording: 'No wording in this language any more',
  fact_deleted: 'The fact was deleted',
  fact_changed: 'The fact was corrected after this draft',
  attachment_deleted: 'An attached file was removed from the profile',
  attachment_removed: 'An attached file no longer exists',
  attachment_changed: 'An attached file is not the version approved for this draft',
};

export function questionText(q: DraftQuestion, factText: (id: string) => string): string {
  switch (q.code) {
    case 'missing':
      return `${KIND_LABEL[q.kind]}: nothing is recorded. What should be stated, if anything?`;
    case 'not_permitted':
      return `${KIND_LABEL[q.kind]}: recorded, but not permitted for this document. Should it be?`;
    case 'listing':
      return `The listing says: “${q.quote}”. No verified fact mentions this. Do you have one?`;
    case 'no_wording':
      return `“${factText(q.factId)}”: how do you word this in the language of the draft?`;
    case 'unverified':
      return `“${factText(q.factId)}”: is this correct? Verify it to use it.`;
    default:
      return `“${factText(q.factId)}”: ${PROBLEM_TEXT[q.code].toLowerCase()}.`;
  }
}

export const factLabel = (f: { texts: Partial<Record<DraftLanguage, string>> } | undefined): string => (f && Object.values(f.texts)[0]) || 'Deleted fact';
export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function saveFile(name: string, text: string, type: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** Runs a request, shows its error, and reloads the profile when it worked. */
export type Run = (fn: () => Promise<unknown>) => Promise<boolean>;
