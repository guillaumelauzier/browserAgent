/**
 * User-assisted contact capture and provenance (#72).
 *
 * The owner types or pastes professional contact details they are
 * authorized to process. Nothing is extracted from a page: pasted text is
 * only what the owner copied themselves, and suggestions parsed from it must
 * be confirmed. Only the fields in CONTACT_FIELDS are accepted
 * (minimization); every capture records its source, date, the lawful basis
 * the owner declared and an expiry date (retention).
 */
import { CONTACT_FIELDS, type ContactField, type ContactFields } from './types';

export const CAPTURE_SOURCES = ['manual_entry', 'manual_paste', 'authorized_import'] as const;
export type CaptureSource = (typeof CAPTURE_SOURCES)[number];

/** Processing basis recorded by the owner (they decide; the extension only records it). */
export const LAWFUL_BASES = ['consent', 'legitimate_interest', 'contract', 'other_documented'] as const;
export type LawfulBasis = (typeof LAWFUL_BASES)[number];

export interface CaptureInput {
  contactId: string;
  /** Untrusted form input: unknown keys are rejected, values validated. */
  fields: Record<string, unknown>;
  source: CaptureSource;
  lawfulBasis?: LawfulBasis;
  /** The owner confirms they are authorized to process these details. */
  ownerConfirmed: boolean;
}

export interface Provenance {
  source: CaptureSource;
  /** ISO date (YYYY-MM-DD) of capture. */
  capturedOn: string;
  lawfulBasis: LawfulBasis;
  ownerConfirmed: true;
}

export interface ContactCapture {
  contactId: string;
  fields: ContactFields;
  provenance: Provenance;
  capturedAt: number;
  /** Epoch ms after which the capture is purged. */
  expiresAt: number;
  history?: CaptureRevision[];
}

interface CaptureRevision {
  provenance: Provenance;
  capturedAt: number;
  expiresAt: number;
  /** Absent for the prior snapshot of a capture made before history was supported. */
  updated?: ContactField[];
  removed?: ContactField[];
}

export interface RetentionPolicy {
  /** Days a capture is kept locally (1..3650). */
  days: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = { days: 90 };
export const MAX_TEXT_CHARS = 200;
const DAY_MS = 86_400_000;
const MAX_CAPTURE_REVISIONS = 5;

export interface FieldError {
  field: string;
  message: string;
}

export type CaptureResult = { ok: true; capture: ContactCapture } | { ok: false; errors: FieldError[] };

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
const cleanText = (v: string) => v.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function normalizeEmail(v: string): string | undefined {
  const s = cleanText(v).replace(/^mailto:/i, '');
  if (s.length > 254 || !EMAIL_RE.test(s)) return undefined;
  const at = s.lastIndexOf('@');
  if (!/\.[A-Za-z]{2,}$/.test(s)) return undefined;
  return `${s.slice(0, at)}@${s.slice(at + 1).toLowerCase()}`;
}

/** Keeps the owner's formatting; requires 7–15 digits, an optional leading +, and an optional extension. */
export function normalizePhone(v: string): string | undefined {
  const s = cleanText(v).replace(/^tel:/i, '');
  const m = s.match(/^(\+?[\d\s().-]+?)(?:\s*(?:ext\.?|x|#)\s*(\d{1,6}))?$/i);
  if (!m) return undefined;
  const main = m[1]!.trim();
  if ((main.match(/\+/g) ?? []).length > 1 || (main.includes('+') && !main.startsWith('+'))) return undefined;
  const digits = main.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return undefined;
  return m[2] ? `${main} ext. ${m[2]}` : main;
}

/** http(s) website without credentials; a scheme-less "example.com" gets https://. */
export function normalizeWebsite(v: string): string | undefined {
  let s = cleanText(v);
  if (!s || s.length > 2_048) return undefined;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined;
    if (u.username || u.password || !u.hostname.includes('.')) return undefined;
    u.hash = '';
    return u.href;
  } catch {
    return undefined;
  }
}

/** One field value as it may be kept, or undefined when it is not valid for that field. */
export function normalizeField(field: ContactField, raw: string): string | undefined {
  switch (field) {
    case 'email':
      return normalizeEmail(raw);
    case 'phone':
      return normalizePhone(raw);
    case 'website':
      return normalizeWebsite(raw);
    default: {
      const s = cleanText(raw);
      return s && s.length <= MAX_TEXT_CHARS ? s : undefined;
    }
  }
}

export function clampRetention(p: RetentionPolicy): RetentionPolicy {
  const d = Number.isFinite(p.days) ? Math.round(p.days) : DEFAULT_RETENTION.days;
  return { days: Math.min(3650, Math.max(1, d)) };
}

/** Validates and minimizes one capture. Blank fields are left out (unknown stays blank). */
export function validateCapture(input: CaptureInput, opts: { now: number; retention: RetentionPolicy }): CaptureResult {
  const errors: FieldError[] = [];
  if (!input.contactId || typeof input.contactId !== 'string') errors.push({ field: 'contactId', message: 'Missing contact.' });
  if (!CAPTURE_SOURCES.includes(input.source)) errors.push({ field: 'source', message: 'Unknown source.' });
  if (!input.lawfulBasis || !LAWFUL_BASES.includes(input.lawfulBasis)) errors.push({ field: 'lawfulBasis', message: 'Record the processing basis before saving.' });
  if (input.ownerConfirmed !== true) errors.push({ field: 'ownerConfirmed', message: 'Confirm you are authorized to process these details.' });
  const fields: ContactFields = {};
  for (const [key, value] of Object.entries(input.fields ?? {})) {
    if (!(CONTACT_FIELDS as readonly string[]).includes(key)) {
      errors.push({ field: key, message: 'Field not allowed (only professional contact fields are kept).' });
      continue;
    }
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') {
      errors.push({ field: key, message: 'Must be text.' });
      continue;
    }
    if (!cleanText(value)) continue;
    const norm = normalizeField(key as ContactField, value);
    if (norm === undefined) errors.push({ field: key, message: `Invalid ${key}.` });
    else fields[key as ContactField] = norm;
  }
  if (errors.length) return { ok: false, errors };
  const days = clampRetention(opts.retention).days;
  return {
    ok: true,
    capture: {
      contactId: input.contactId,
      fields,
      provenance: { source: input.source, capturedOn: new Date(opts.now).toISOString().slice(0, 10), lawfulBasis: input.lawfulBasis!, ownerConfirmed: true },
      capturedAt: opts.now,
      expiresAt: opts.now + days * DAY_MS,
    },
  };
}

/** Splits captures into kept and expired (purged). */
export function purgeExpired<T extends { expiresAt: number }>(captures: readonly T[], now: number): { kept: T[]; purged: T[] } {
  const kept: T[] = [];
  const purged: T[] = [];
  for (const c of captures) (c.expiresAt <= now ? purged : kept).push(c);
  return { kept, purged };
}

/** Updates a capture and records the changed fields without preserving their old values. */
export function reviseCapture(next: ContactCapture, previous: ContactCapture | undefined, cleared: readonly ContactField[]): ContactCapture {
  const fields = { ...previous?.fields, ...next.fields };
  for (const field of cleared) delete fields[field];
  const metadata = ({ provenance, capturedAt, expiresAt }: ContactCapture): CaptureRevision => ({ provenance, capturedAt, expiresAt });
  const prior = previous?.history ?? (previous ? [metadata(previous)] : []);
  const updated = CONTACT_FIELDS.filter((field) => fields[field] !== undefined && fields[field] !== previous?.fields[field]);
  const removed = CONTACT_FIELDS.filter((field) => fields[field] === undefined && previous?.fields[field] !== undefined);
  return { ...next, fields, history: [{ ...metadata(next), updated, removed }, ...prior].slice(0, MAX_CAPTURE_REVISIONS) };
}

/** Repeated saves can extend the current capture's life, but never a previous revision's. */
export function expireCaptureHistory(capture: ContactCapture, now: number, days: number): ContactCapture {
  if (!capture.history) return capture;
  const cutoff = now - days * DAY_MS;
  const history = capture.history.filter((revision) => revision.capturedAt > cutoff && revision.expiresAt > now);
  return history.length === capture.history.length ? capture : { ...capture, history };
}

/**
 * Dates, times and year ranges look like digit runs to the phone pattern
 * ("2026-12-19", "19/12/2026 14:30", "2019 - 2023"). They are cut out of
 * pasted text before phone numbers are suggested.
 */
const DATE_LIKE = [
  /\b(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])\b(?![-/.]?\d)/g,
  /\b(?:0?[1-9]|[12]\d|3[01])[-/.](?:0?[1-9]|1[0-2]|[12]\d|3[01])[-/.](?:19|20)\d{2}\b(?![-/.]?\d)/g,
  /\b(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/g,
  /\b(?:19|20)\d{2}\s*[-–]\s*(?:(?:19|20)\d{2}|present|now|today)\b/gi,
];

export function withoutDates(text: string): string {
  return DATE_LIKE.reduce((t, re) => t.replace(re, ' | '), text);
}

export interface PasteSuggestions {
  emails: string[];
  phones: string[];
  websites: string[];
}

/**
 * Suggestions from text the owner pasted themselves (for example what they
 * copied from a contact dialog they opened). Never auto-saved: the owner
 * picks what to keep. LinkedIn links are not offered as websites.
 */
export function suggestFromPaste(text: string): PasteSuggestions {
  const t = text.slice(0, 5_000);
  const uniq = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x))].slice(0, 5);
  const emails = uniq((t.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []).map(normalizeEmail));
  const phones = uniq((withoutDates(t).match(/\+?\d[\d\s().-]{5,}\d/g) ?? []).map(normalizePhone));
  const websites = uniq(
    (t.match(/\b(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?/gi) ?? [])
      .filter((w) => !w.includes('@') && !/(^|\.|\/)linkedin\.com/i.test(w))
      .filter((w) => !emails.some((e) => e.endsWith(w.toLowerCase())))
      .map(normalizeWebsite),
  );
  return { emails, phones, websites };
}
