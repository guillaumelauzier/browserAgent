/**
 * Redaction for CRM audit entries and error messages (#75).
 *
 * Contact data (emails, phone numbers, profile links) and spreadsheet IDs
 * never reach logs or the audit log. Contacts are referenced by a short
 * one-way hash of their stable ID.
 */
import { scrubSecrets } from '../security/credentials';
import { rowHash } from './plan';

const PATTERNS: [RegExp, string][] = [
  [/https?:\/\/docs\.google\.com\/spreadsheets\/d\/[A-Za-z0-9_-]+[^\s"']*/gi, '[spreadsheet]'],
  [/\/spreadsheets\/[A-Za-z0-9_-]{20,}/g, '/spreadsheets/[spreadsheet]'],
  [/(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/[^\s"')]*/gi, '[profile]'],
  [/\bli:[^\s"',;]+/g, '[profile]'],
  [/(?:mailto:)?[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  // Bare spreadsheet-ID-shaped tokens (long base64url runs), before phones eat their digits.
  [/\b[A-Za-z0-9_-]{30,}\b/g, '[id]'],
  [/(?:tel:)?\+?\d[\d\s().-]{5,}\d/g, '[phone]'],
];

export function redactCrmText(text: string): string {
  let out = scrubSecrets(text);
  for (const [re, repl] of PATTERNS) out = out.replace(re, repl);
  return out;
}

/** Short, one-way reference to a contact for audit correlation. */
export const contactRef = (contactId: string): string => `c-${rowHash([contactId])}`;
