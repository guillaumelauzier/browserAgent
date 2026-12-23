import { refusedCategory, refusedFileName, REFUSED_TEXT } from './sensitive';
import {
  ATTACHMENT_KINDS, DRAFT_LANGUAGES, FACT_KINDS, FACT_USES, LIMITS, refuse,
  type AttachmentFile, type AttachmentKind, type CandidateAttachment, type CandidateFact, type DraftLanguage, type FactInput, type FactSource, type FactUse,
} from './types';

/** One visible line: control and invisible characters and line breaks cannot hide or split a claim. */
export const oneLine = (v: unknown): string => (typeof v === 'string' ? v.replace(/[\p{Cc}\s]+/gu, ' ').replace(/\p{Cf}/gu, '').trim() : '');

function checked(v: unknown, what: string, max: number): string {
  const s = oneLine(v);
  if (!s) throw refuse(`${what} is missing.`);
  if (s.length > max) throw refuse(`${what} is longer than ${max} characters.`);
  const bad = refusedCategory(s);
  if (bad) throw refuse(REFUSED_TEXT[bad]);
  return s;
}

export const checkedName = (v: unknown, what: string): string => checked(v, what, LIMITS.name);

function isoDate(v: unknown): string {
  const s = oneLine(v);
  const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN;
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) throw refuse('The effective date must be a real date, as YYYY-MM-DD.');
  return s;
}

/** The owner's local calendar day. */
export function localDay(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function checkSource(v: unknown): FactSource {
  const s = (v ?? {}) as Record<string, unknown>;
  if (s.kind === 'owner') return { kind: 'owner', note: checkedName(s.note, 'The source') };
  if (s.kind === 'import') return { kind: 'import', fileName: checkedName(s.fileName, 'The source file name') };
  if (s.kind === 'attachment' && typeof s.attachmentId === 'string') return { kind: 'attachment', attachmentId: s.attachmentId };
  throw refuse('Say where this fact comes from.');
}

/** A validated copy with known properties only. */
export function checkFactInput(v: unknown): FactInput {
  const f = (v ?? {}) as Record<string, unknown>;
  const kind = FACT_KINDS.find((k) => k === f.kind);
  if (!kind) throw refuse('Unknown kind of fact.');
  const given = (f.texts ?? {}) as Record<string, unknown>;
  const texts: FactInput['texts'] = {};
  for (const l of DRAFT_LANGUAGES) if (oneLine(given[l])) texts[l] = checked(given[l], 'The fact', LIMITS.factText);
  if (!Object.keys(texts).length) throw refuse('Write the fact in at least one language.');
  if (!Array.isArray(f.uses)) throw refuse('Choose the permitted uses.');
  const asked = f.uses as unknown[];
  if (asked.some((u) => !FACT_USES.includes(u as FactUse))) throw refuse('Unknown permitted use.');
  return { kind, texts, effectiveDate: isoDate(f.effectiveDate), uses: FACT_USES.filter((u) => asked.includes(u)), source: checkSource(f.source) };
}

const DOCUMENT = /\.(?:pdf|docx?|odt|rtf|txt|md)$/i;

export function checkAttachment(kindIn: unknown, v: unknown): AttachmentFile & { kind: AttachmentKind } {
  const kind = ATTACHMENT_KINDS.find((k) => k === kindIn);
  if (!kind) throw refuse('Unknown kind of attachment.');
  const f = (v ?? {}) as Record<string, unknown>;
  const name = checkedName(f.name, 'The file name');
  const bad = refusedFileName(name);
  if (bad) throw refuse(REFUSED_TEXT[bad]);
  // An image offered as a CV or certificate is most often a scan of a document; portfolio samples may be images.
  if (kind !== 'portfolio' && !DOCUMENT.test(name)) throw refuse('Choose a document (PDF, Word, OpenDocument or text). Images are accepted only as portfolio samples.');
  if (typeof f.size !== 'number' || !Number.isInteger(f.size) || f.size <= 0 || f.size > LIMITS.fileBytes) throw refuse('The file is empty or larger than 20 MB.');
  return { kind, name, size: f.size, sha256: checkSha256(f.sha256) };
}

export function checkSha256(v: unknown): string {
  if (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) throw refuse('The file hash is missing.');
  return v;
}

/* ---------------- The one gate every use goes through ---------------- */

export type FactProblem = 'unverified' | 'source_removed' | 'source_changed' | 'not_yet_effective';

/** Why a fact cannot be used now, whatever the use; undefined when it can. */
export function factProblem(f: CandidateFact, attachments: readonly CandidateAttachment[], today: string): FactProblem | undefined {
  const verified = f.verified?.revision === f.revision;
  if (f.source.kind === 'attachment') {
    const { attachmentId } = f.source;
    const a = attachments.find((x) => x.id === attachmentId && x.profileId === f.profileId);
    if (!a || a.status === 'removed') return 'source_removed';
    if (a.status === 'changed' || (verified && f.verified?.sourceSha256 !== a.sha256)) return 'source_changed';
  }
  if (!verified) return 'unverified';
  // Both are YYYY-MM-DD, so text order is date order.
  return f.effectiveDate > today ? 'not_yet_effective' : undefined;
}

export type ClaimProblem = FactProblem | 'not_permitted' | 'no_wording';

/** The wording a draft may state for this fact, or why it may state nothing. */
export function claimFor(f: CandidateFact, use: FactUse, language: DraftLanguage, attachments: readonly CandidateAttachment[], today: string): { text: string } | { problem: ClaimProblem } {
  if (!f.uses.includes(use)) return { problem: 'not_permitted' };
  const problem = factProblem(f, attachments, today);
  if (problem) return { problem };
  const text = f.texts[language];
  return text ? { text } : { problem: 'no_wording' };
}
