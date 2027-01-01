/**
 * Deliverable references in free-text researcher replies (M03: Gemini 21–30,
 * Perplexity 30–38; issues #33 #34 #37).
 *
 * Researchers often answer in prose with a Drive link instead of the v2
 * `delivery_receipt` JSON block. This module finds those links in the latest
 * reply (and in the anchors of the latest response, when the page reports
 * them) and turns them into POINTERS ONLY:
 *
 *  - a reference never proves a delivery; the independent Drive check
 *    (./deliveryReceipt.ts `verifyDelivery`) still decides existence, folder
 *    placement, freshness, marker, sections and evidence IDs;
 *  - "I created the document" without a link is not a reference at all;
 *  - only strict Google Docs / Sheets / Slides / Drive URL shapes on
 *    `https://docs.google.com` or `https://drive.google.com` are read, and a
 *    bare file ID only when it is explicitly labelled ("File ID: …");
 *  - everything is bounded: text length, number of references, ID length.
 *
 * Nothing here fetches anything or logs the IDs it finds.
 */
import type { DeliveryReportV2 } from './assignmentProtocol';

export type DeliveryReferenceKind = 'doc' | 'sheet' | 'folder' | 'file';

export interface DeliveryReference {
  kind: DeliveryReferenceKind;
  /** The Drive ID (never the full URL). */
  id: string;
  /** Where it was found: a URL in the reply text, an anchor of the latest response, or a labelled bare ID. */
  via: 'text_url' | 'link' | 'labelled_id';
}

export const REFERENCE_LIMITS = {
  /** Reply text searched (characters). Longer replies are searched up to here. */
  maxTextChars: 500_000,
  /** Anchors of the latest response read. */
  maxLinks: 100,
  /** References returned. */
  maxReferences: 20,
};

/** Drive IDs: URL-safe base64-ish, 10–200 characters (same bounds as ../loop/identity.ts). */
const ID = '[A-Za-z0-9_-]{10,200}';
const ID_RE = new RegExp(`^${ID}$`);
/** A labelled bare ID must be longer: short tokens are too often ordinary words. */
const BARE_ID_RE = /^(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,200}$/;

const URL_RE = /https:\/\/(?:docs|drive)\.google\.com\/[^\s<>"'`)\]}]+/gi;

const path = (prefix: string, d = 'd/') => new RegExp(`^/${prefix}/(?:u/\\d+/)?${d}(${ID})(?:[/?#]|$)`);
/** Docs, Sheets and Slides live on docs.google.com; file and folder pages on drive.google.com. */
const PATHS: { re: RegExp; kind: DeliveryReferenceKind; host: 'docs.google.com' | 'drive.google.com' }[] = [
  { re: path('document'), kind: 'doc', host: 'docs.google.com' },
  { re: path('spreadsheets'), kind: 'sheet', host: 'docs.google.com' },
  { re: path('presentation'), kind: 'file', host: 'docs.google.com' },
  { re: path('drawings'), kind: 'file', host: 'docs.google.com' },
  { re: path('forms'), kind: 'file', host: 'docs.google.com' },
  { re: path('file'), kind: 'file', host: 'drive.google.com' },
  { re: path('drive', 'folders/'), kind: 'folder', host: 'drive.google.com' },
];

/**
 * One URL → a reference, or undefined. Only `https` on the two Google hosts,
 * only the path shapes above, or `drive.google.com/open?id=` (kind `file`).
 */
export function parseDeliveryUrl(raw: string): Omit<DeliveryReference, 'via'> | undefined {
  let u: URL;
  try {
    u = new URL(raw.trim().replace(/[.,;:!?]+$/, ''));
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return undefined;
  const host = u.hostname.toLowerCase();
  if (host !== 'docs.google.com' && host !== 'drive.google.com') return undefined;
  for (const p of PATHS) {
    const m = u.pathname.match(p.re);
    if (!m) continue;
    if (p.host !== host) return undefined;
    return { kind: p.kind, id: m[1]! };
  }
  if (host === 'drive.google.com' && u.pathname === '/open') {
    const [id, ...other] = u.searchParams.getAll('id');
    if (id && !other.length && ID_RE.test(id)) return { kind: 'file', id };
  }
  return undefined;
}

const LABELLED_RE = /\b(?:(?:google\s+)?(?:doc(?:ument)?|sheet|spreadsheet|file|folder)\s+id|file_id|folder_id|document_id|spreadsheet_id)\s*[:=]\s*[`"']?([A-Za-z0-9_-]{16,200})[`"']?/gi;

function labelledKind(label: string): DeliveryReferenceKind {
  const l = label.toLowerCase();
  if (l.includes('folder')) return 'folder';
  if (l.includes('sheet')) return 'sheet';
  if (l.includes('doc')) return 'doc';
  return 'file';
}

/**
 * Every Drive reference in the reply text and the latest response's anchors,
 * deduplicated by ID (the first, most specific kind wins), in order of
 * appearance, at most `maxReferences`.
 */
export function extractDeliveryReferences(text: string | undefined, links?: readonly { href: string; text?: string }[]): DeliveryReference[] {
  const out: DeliveryReference[] = [];
  const seen = new Set<string>();
  const add = (r: Omit<DeliveryReference, 'via'> | undefined, via: DeliveryReference['via']) => {
    if (!r || seen.has(r.id) || out.length >= REFERENCE_LIMITS.maxReferences) return;
    seen.add(r.id);
    out.push({ ...r, via });
  };
  for (const l of (links ?? []).slice(0, REFERENCE_LIMITS.maxLinks)) {
    if (typeof l?.href === 'string' && l.href.length <= 2_000) add(parseDeliveryUrl(l.href), 'link');
  }
  const body = (text ?? '').slice(0, REFERENCE_LIMITS.maxTextChars);
  for (const m of body.matchAll(URL_RE)) add(parseDeliveryUrl(m[0]), 'text_url');
  for (const m of body.matchAll(LABELLED_RE)) {
    const id = m[1]!;
    if (!BARE_ID_RE.test(id)) continue;
    add({ kind: labelledKind(m[0].slice(0, m[0].search(/[:=]/))), id }, 'labelled_id');
  }
  return out;
}

/** File references (documents, sheets, other files): folders are never deliverables. */
export const fileReferences = (refs: readonly DeliveryReference[]) => refs.filter((r) => r.kind !== 'folder');

/**
 * The pointer the independent Drive check starts from when a reply has no
 * JSON delivery receipt: the unique Google Doc, else the unique other file.
 * Marked `status: 'other'` (a link is not a "published" claim) and
 * `source: 'free_text'`. Undefined when the reply names no file.
 */
export function pointerReport(assignmentId: string, refs: readonly DeliveryReference[]): DeliveryReportV2 | undefined {
  const files = fileReferences(refs);
  const docs = files.filter((r) => r.kind === 'doc');
  const candidates = docs.length ? docs : files;
  const pick = candidates.length === 1 ? candidates[0] : undefined;
  if (!pick) return undefined;
  return { assignmentId, status: 'other', evidenceIds: [], fileId: pick.id, source: 'free_text' };
}

/** IDs a reply names as files of `kind` (for package parts such as an evidence-log Sheet). */
export const referencedIds = (refs: readonly DeliveryReference[], kind: DeliveryReferenceKind) => refs.filter((r) => r.kind === kind).map((r) => r.id);

/** Short, ID-free description for owner-facing text and events. */
export function describeReferences(refs: readonly DeliveryReference[]): string {
  const files = fileReferences(refs);
  if (!files.length) return refs.length ? 'a Drive folder link only (no document)' : 'no Drive link';
  const n = (k: DeliveryReferenceKind) => files.filter((r) => r.kind === k).length;
  const parts = [n('doc') && `${n('doc')} Google Doc link(s)`, n('sheet') && `${n('sheet')} Google Sheet link(s)`, n('file') && `${n('file')} other Drive file link(s)`].filter(Boolean);
  return parts.join(', ');
}
