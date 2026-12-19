/**
 * Shared types for the CRM enrichment module (epic #70).
 *
 * Everything here is data the owner is authorized to process: rows of their
 * own CRM spreadsheet and values they typed or pasted themselves. LinkedIn is
 * manual-only: nothing in this module reads, navigates or clicks LinkedIn
 * pages (see `guard.ts` and docs/CRM.md).
 */

/** RGB colour as used by the Sheets API (0..1 floats). */
export interface Rgb {
  red: number;
  green: number;
  blue: number;
}

/** One spreadsheet cell as read for the CRM: displayed text, hyperlink target and background. */
export interface SheetCell {
  value: string;
  /** Hyperlink target of the cell (link cell, HYPERLINK formula or rich-text link), if any. */
  link?: string;
  /**
   * Effective user-entered background colour, if any: the current
   * `backgroundColorStyle.rgbColor` when set, else the deprecated
   * `backgroundColor` (the style field wins in Google Sheets).
   */
  background?: Rgb;
  /**
   * The cell holds a formula (`userEnteredValue.formulaValue`). Its displayed
   * value may be blank, but the cell is never empty: replacing it needs an
   * explicit overwrite approval.
   */
  formula?: boolean;
}

/** A cell with nothing in it: no displayed text, no link target, no formula. */
export const isEmptyCell = (c: SheetCell | undefined): boolean => !c || (!c.value.trim() && !c.link && !c.formula);

/** Contact fields the owner may capture (minimization: nothing else is accepted). */
export const CONTACT_FIELDS = ['name', 'company', 'role', 'location', 'email', 'phone', 'website'] as const;
export type ContactField = (typeof CONTACT_FIELDS)[number];
export type ContactFields = Partial<Record<ContactField, string>>;

/** Contact-information fields: the cells greyed out when review confirms none is available. */
export const CONTACT_INFO_FIELDS: readonly ContactField[] = ['email', 'phone', 'website'];

/** Owner-maintained, read-only classification inputs that may live in the CRM. */
export const ICP_INPUT_FIELDS = ['industry', 'companySize', 'investmentFocus'] as const;
export type IcpInputField = (typeof ICP_INPUT_FIELDS)[number];

/** Every CRM column the module knows about. */
export const CRM_COLUMN_KEYS = [
  'crmId',
  'profileUrl',
  ...CONTACT_FIELDS,
  ...ICP_INPUT_FIELDS,
  'icpTags',
  'icpRationale',
  'source',
  'lastVerified',
  'reviewStatus',
] as const;
export type CrmColumnKey = (typeof CRM_COLUMN_KEYS)[number];

/** Columns whose value the extension maintains (status text and verification date). */
export const EXTENSION_OWNED_KEYS: readonly CrmColumnKey[] = ['reviewStatus', 'lastVerified'];

/** Review status of a queued contact (#71). */
export type ReviewStatus = 'pending' | 'reviewed' | 'unavailable' | 'skipped';

/**
 * What the owner observed when they opened the profile themselves (#71, #76).
 * Only `profile_unavailable` is a confirmed missing/deleted profile; login
 * walls, rate limits, permission errors and transient failures are not.
 */
export const REVIEW_OUTCOMES = [
  'contact_info_found',
  'no_contact_info',
  'profile_unavailable',
  'login_wall',
  'rate_limited',
  'permission_error',
  'transient_error',
] as const;
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];

/** Outcomes that say nothing about the profile or its contact info: retry later, never colour. */
export const INCONCLUSIVE_OUTCOMES: readonly ReviewOutcome[] = ['login_wall', 'rate_limited', 'permission_error', 'transient_error'];

export const isInconclusive = (o: ReviewOutcome | undefined): boolean => !!o && INCONCLUSIVE_OUTCOMES.includes(o);
