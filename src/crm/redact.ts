/**
 * Redaction for CRM audit entries and error messages (#75).
 *
 * Contact data (emails, phone numbers, profile links) and spreadsheet IDs
 * never reach logs or the audit log. Contacts are referenced by a short
 * one-way hash of their stable ID.
 */
import { scrubSecrets } from '../security/credentials';
import { AgentError, type ErrorCode } from '../shared/types/results';
import { EMAIL_RE, PHONE_RE } from '../shared/privacy/redaction';
import { rowHash } from './plan';

const PATTERNS: [RegExp, string][] = [
  [/https?:\/\/docs\.google\.com\/spreadsheets\/d\/[A-Za-z0-9_-]+[^\s"']*/gi, '[spreadsheet]'],
  [/\/spreadsheets\/[A-Za-z0-9_-]{20,}/g, '/spreadsheets/[spreadsheet]'],
  [/(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/[^\s"')]*/gi, '[profile]'],
  [/\bli:[^\s"',;]+/g, '[profile]'],
  [EMAIL_RE, '[email]'],
  // Bare spreadsheet-ID-shaped tokens (long base64url runs), before phones eat their digits.
  [/\b[A-Za-z0-9_-]{30,}\b/g, '[id]'],
  [PHONE_RE, '[phone]'],
];

/** The shared contact-data masker (#44), re-exported so CRM callers have one import. */
export { redactContactData } from '../shared/privacy/redaction';

export function redactCrmText(text: string): string {
  let out = scrubSecrets(text);
  for (const [re, repl] of PATTERNS) out = out.replace(re, repl);
  return out;
}

/** Short, one-way reference to a contact for audit correlation. */
export const contactRef = (contactId: string): string => `c-${rowHash([contactId])}`;

/** Error details safe for the panel: numbers and booleans as they are, text redacted, anything nested dropped. */
function redactDetails(details: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = redactCrmText(v);
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The error the side panel receives for a CRM request (#76, req 17): the
 * same code and retry flag, with contact data, profile links, spreadsheet
 * IDs and secrets masked in the message and details. Google's free-text
 * error bodies can name a range, a sheet or a value; none of it passes.
 */
export function redactCrmError(e: unknown): AgentError {
  if (e instanceof AgentError) {
    const details = e.details && redactDetails(e.details);
    return new AgentError(e.code, redactCrmText(e.message), e.retryable, details);
  }
  if (e && typeof e === 'object' && 'code' in e && 'message' in e && typeof (e as { message: unknown }).message === 'string') {
    const x = e as { code: ErrorCode; message: string; retryable?: unknown };
    return new AgentError(x.code, redactCrmText(x.message), x.retryable === true);
  }
  return new AgentError('INTERNAL', redactCrmText(e instanceof Error ? e.message : String(e)), false);
}
