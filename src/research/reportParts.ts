/**
 * Splitting an oversize research report into linked parts (#7).
 *
 * Owner decision 2026-12-19: a report too large for one Google Drive file is
 * published as Part 1..N plus an index Doc instead of being refused. This
 * module is pure and deterministic:
 *
 *  - `splitReport` cuts the Markdown at section (heading) boundaries, then at
 *    block (blank line) boundaries, then at line boundaries, and only as a
 *    last resort at whitespace between words. It never cuts inside a
 *    citation (a Markdown link, an autolink or a bare URL), inside a table
 *    row or inside a fenced code block line; a table or code block that is
 *    itself too large continues in the next part with its header row or its
 *    fence repeated. Cuts are only made after `\n` or other whitespace, so a
 *    code point or grapheme cluster is never broken.
 *  - `partDocument` / `indexDocument` add the navigation (index, previous,
 *    next) that links the parts; the room it needs is reserved up front.
 *  - `checkPartFile` and `reconcileParts` are the per-part delivery gate and
 *    the reconciliation of the recorded parts against Google Drive.
 */
import type { DriveFileRef } from '../integrations/google-drive/DriveClient';
import { MAX_UPLOAD_BYTES } from '../integrations/google-drive/DriveClient';
import { IDENTITY_PROPS, identityAppProperties, verifyDriveArtifact } from './artifactIdentity';
import type { ArtifactIdentity, DriveVerification, PublicationFormat, ReportPartFile, ReportSplit } from './types';

export interface PartLimit {
  /** Largest file, in UTF-8 bytes (navigation included). At most the 5 MB multipart limit. */
  maxBytes: number;
  /** Largest file, in characters (code points). Google Docs hold about 1.02 million. */
  maxChars: number;
  /** Fraction of each limit left unused as a safety margin (0 – 0.5). */
  margin: number;
}

export const DEFAULT_PART_LIMIT: PartLimit = { maxBytes: MAX_UPLOAD_BYTES, maxChars: 1_000_000, margin: 0.1 };
/** More parts than this are refused: the report should be downloaded as Markdown instead. */
export const MAX_REPORT_PARTS = 20;
/** Longest Drive file id the navigation reserves room for. */
const MAX_ID_CHARS = 64;

export const PART_PROPS = { series: 'biaSeries', part: 'biaPart', of: 'biaParts' } as const;

const enc = new TextEncoder();
export const utf8Bytes = (s: string) => enc.encode(s).length;
/** Characters as code points (never splits a surrogate pair). */
export function charCount(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

interface Size {
  bytes: number;
  chars: number;
}
const withNl = (s: string) => (s.endsWith('\n') ? s : `${s}\n`);
const sizeOf = (s: string): Size => ({ bytes: utf8Bytes(s), chars: charCount(s) });
const fits = (s: Size, b: Size) => s.bytes <= b.bytes && s.chars <= b.chars;

/** Validates a limit; returns a message for the first problem. */
export function partLimitProblem(l: PartLimit): string | undefined {
  if (!Number.isInteger(l.maxBytes) || l.maxBytes < 256 || l.maxBytes > MAX_UPLOAD_BYTES) return `The part size limit must be between 256 bytes and ${MAX_UPLOAD_BYTES} bytes.`;
  if (!Number.isInteger(l.maxChars) || l.maxChars < 256) return 'The part character limit must be at least 256.';
  if (!(l.margin >= 0 && l.margin <= 0.5)) return 'The part size margin must be between 0 and 0.5.';
  return undefined;
}

/** What one file may hold after the margin. */
export function fileBudget(l: PartLimit): Size {
  return { bytes: Math.floor(l.maxBytes * (1 - l.margin)), chars: Math.floor(l.maxChars * (1 - l.margin)) };
}

/** Whether the report fits one file, as before splitting existed. */
export function fitsOneFile(markdown: string, l: PartLimit): boolean {
  return fits(sizeOf(markdown), fileBudget(l));
}

/* ------------------------------ names and links ------------------------------ */

/** The report's base file name: no slashes or control characters, at most 100 characters. */
function baseName(title: string): string {
  return title.replace(/[\p{Cc}/\\]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 100).trim() || 'Research report';
}

export function partFileName(title: string, part: number, of: number, format: PublicationFormat): string {
  const n = `${baseName(title)} — Part ${part} of ${of}`;
  return format === 'markdown' ? `${n}.md` : n;
}

export function indexFileName(title: string, format: PublicationFormat): string {
  const n = `${baseName(title)} — Index`;
  return format === 'markdown' ? `${n}.md` : n;
}

/** The address a file will have, from the id reserved before upload. */
export function reservedFileUrl(id: string, format: PublicationFormat): string {
  const e = encodeURIComponent(id);
  return format === 'doc' ? `https://docs.google.com/document/d/${e}/edit` : `https://drive.google.com/file/d/${e}/view`;
}

/** Link text cannot close the link or start markup. */
const linkText = (s: string) => s.replace(/[\\[\]`*_<>]/g, (c) => `\\${c}`);

export interface PartNav {
  title: string;
  part: number;
  of: number;
  indexUrl: string;
  prevUrl?: string;
  nextUrl?: string;
}

function navLine(n: PartNav): string {
  return [`[Index](${n.indexUrl})`, ...(n.prevUrl ? [`[← Part ${n.part - 1}](${n.prevUrl})`] : []), ...(n.nextUrl ? [`[Part ${n.part + 1} →](${n.nextUrl})`] : [])].join(' · ');
}

/** A part as uploaded: a header naming the part and its links, the body, and the links again. */
export function partDocument(body: string, n: PartNav): string {
  const head = `_${linkText(baseName(n.title))} — Part ${n.part} of ${n.of}._ ${navLine(n)}\n\n---\n\n`;
  const foot = `${body.endsWith('\n') ? '' : '\n'}\n---\n\n${navLine(n)}\n`;
  return `${head}${body}${foot}`;
}

export function indexDocument(title: string, parts: readonly { fileName: string; url: string; firstHeading?: string }[]): string {
  const lines = [
    `# ${linkText(baseName(title))} — Index`,
    '',
    `This report was published in ${parts.length} parts because it is too large for one Google Drive file. Read them in order:`,
    '',
    ...parts.map((p, i) => `${i + 1}. [${linkText(p.fileName)}](${p.url})${p.firstHeading ? ` — starts at “${linkText(p.firstHeading)}”` : ''}`),
    '',
    '_Every part was checked in Google Drive before this index was written._',
  ];
  return `${lines.join('\n')}\n`;
}

/** Bytes and characters the navigation can add to a part, for any part number and file id. */
export function navReserve(title: string): Size {
  const id = 'x'.repeat(MAX_ID_CHARS);
  const url = reservedFileUrl(id, 'doc');
  const wrapped = partDocument('', { title, part: MAX_REPORT_PARTS - 1, of: MAX_REPORT_PARTS, indexUrl: url, prevUrl: url, nextUrl: url });
  const s = sizeOf(wrapped);
  return { bytes: s.bytes + 8, chars: s.chars + 8 };
}

/* --------------------------------- splitting --------------------------------- */

type BlockKind = 'heading' | 'fence' | 'table' | 'text' | 'blank';
interface Block {
  kind: BlockKind;
  /** Lines including their trailing `\n` (the last line of the report may lack it). */
  lines: string[];
}

/** Strips blockquote markers so quoted tables, headings and fences are recognised. */
const unquote = (line: string) => line.replace(/^(?:[ \t]{0,3}>[ \t]?)*/, '');
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const HEADING = /^[ \t]{0,3}#{1,6}(?:[ \t]|$)/;

function blocks(markdown: string): Block[] {
  const lines = markdown.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const out: Block[] = [];
  let fence: string | undefined;
  let cur: Block | undefined;
  const flush = () => {
    if (cur) out.push(cur);
    cur = undefined;
  };
  for (const line of lines) {
    const bare = unquote(line.replace(/\n$/, ''));
    if (fence) {
      cur!.lines.push(line);
      const m = FENCE.exec(bare);
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length && !bare.slice(m[0].length).trim()) {
        fence = undefined;
        flush();
      }
      continue;
    }
    const f = FENCE.exec(bare);
    if (f) {
      flush();
      fence = f[1]!;
      cur = { kind: 'fence', lines: [line] };
      continue;
    }
    const kind: BlockKind = !bare.trim() ? 'blank' : HEADING.test(bare) && bare === line.replace(/\n$/, '') ? 'heading' : bare.trimStart().startsWith('|') ? 'table' : 'text';
    if (kind === 'heading') {
      flush();
      out.push({ kind, lines: [line] });
      continue;
    }
    if (cur && cur.kind === kind) cur.lines.push(line);
    else {
      flush();
      cur = { kind, lines: [line] };
    }
  }
  flush();
  return out;
}

/** Sections: a heading and everything up to the next heading (plus any text before the first one). */
function sections(bs: readonly Block[]): Block[][] {
  const out: Block[][] = [];
  for (const b of bs) {
    if (b.kind === 'heading' || !out.length) out.push([b]);
    else out[out.length - 1]!.push(b);
  }
  return out;
}

class Unsplittable extends Error {}

/**
 * Atoms of one over-long line: citations (Markdown links, autolinks, bare
 * URLs) and words, each with the whitespace after it. A cut falls only
 * between atoms.
 */
function lineAtoms(line: string): string[] {
  const raw = line.match(/^\s+|(?:!?\[[^\]\n]*\]\([^)\n]*\)|<[a-z][a-z0-9+.-]*:[^>\s]*>|https?:\/\/\S+|\S+)\s*/gi) ?? [line];
  // Merge atoms not followed by whitespace ("[a](b)." stays one atom).
  const out: string[] = [];
  let cur = '';
  for (const a of raw) {
    cur += a;
    if (/\s$/.test(cur)) {
      out.push(cur);
      cur = '';
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Packs pieces greedily into chunks under `budget`; a piece larger than the budget throws. */
function pack(pieces: readonly string[], budget: Size, what: string): string[] {
  const out: string[] = [];
  let cur = '';
  let size: Size = { bytes: 0, chars: 0 };
  for (const p of pieces) {
    const s = sizeOf(p);
    if (!fits(s, budget)) throw new Unsplittable(`a single ${what} is larger than one part`);
    if (cur && !fits({ bytes: size.bytes + s.bytes, chars: size.chars + s.chars }, budget)) {
      out.push(cur);
      cur = '';
      size = { bytes: 0, chars: 0 };
    }
    cur += p;
    size = { bytes: size.bytes + s.bytes, chars: size.chars + s.chars };
  }
  if (cur) out.push(cur);
  return out;
}

/** Pieces of a block that is larger than one part, each under `budget`. */
function splitBlock(b: Block, budget: Size): string[] {
  if (b.kind === 'fence') {
    // Close the fence at the end of a chunk and open it again in the next.
    const open = b.lines[0]!;
    const opener = withNl(open);
    const prefix = /^(?:[ \t]{0,3}>[ \t]?)*/.exec(open)![0];
    const closer = `${prefix}${FENCE.exec(unquote(open))![1]!}\n`;
    const last = b.lines[b.lines.length - 1]!;
    const closed = b.lines.length > 1 && FENCE.test(unquote(last.replace(/\n$/, '')));
    const inner = b.lines.slice(1, closed ? -1 : undefined);
    const extra = sizeOf(`${opener}${closer}${last}\n`);
    const chunks = pack(inner, { bytes: budget.bytes - extra.bytes, chars: budget.chars - extra.chars }, 'code line');
    if (!chunks.length) return [b.lines.join('')];
    return chunks.map((c, i) => {
      const start = i === 0 ? open : opener;
      if (i < chunks.length - 1) return `${start}${withNl(c)}${closer}`;
      return closed ? `${start}${withNl(c)}${last}` : `${start}${c}`;
    });
  }
  if (b.kind === 'table') {
    // Repeat the header row and its separator in every continuation.
    const sep = b.lines[1] !== undefined && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(unquote(b.lines[1].replace(/\n$/, '')));
    const header = sep ? b.lines.slice(0, 2).join('') : '';
    const h = sizeOf(header);
    return pack(sep ? b.lines.slice(2) : b.lines, { bytes: budget.bytes - h.bytes, chars: budget.chars - h.chars }, 'table row').map((c) => header + c);
  }
  // Text, quotes and lists: by line, then by word for an over-long line.
  const pieces: string[] = [];
  for (const line of b.lines) {
    if (fits(sizeOf(line), budget)) pieces.push(line);
    else pieces.push(...pack(lineAtoms(line), budget, 'word or citation'));
  }
  return pieces;
}

export type SplitResult = { ok: true; parts: string[] } | { ok: false; reason: string };

/**
 * Splits a report into bodies that each fit one part once the navigation is
 * added. Deterministic: the same report, title and limit give the same parts.
 * Unless a table or code block had to be continued (its header row or fence
 * is then repeated), `parts.join('')` is the report.
 */
export function splitReport(markdown: string, title: string, limit: PartLimit = DEFAULT_PART_LIMIT): SplitResult {
  const problem = partLimitProblem(limit);
  if (problem) return { ok: false, reason: problem };
  const file = fileBudget(limit);
  const nav = navReserve(title);
  const budget: Size = { bytes: file.bytes - nav.bytes, chars: file.chars - nav.chars };
  if (budget.bytes < 64 || budget.chars < 64) return { ok: false, reason: 'the part size limit leaves no room for text' };

  // Pieces: whole sections where they fit, else blocks, else block pieces.
  const pieces: string[] = [];
  try {
    for (const sec of sections(blocks(markdown))) {
      const text = sec.map((b) => b.lines.join('')).join('');
      if (fits(sizeOf(text), budget)) {
        pieces.push(text);
        continue;
      }
      for (const b of sec) {
        const t = b.lines.join('');
        pieces.push(...(fits(sizeOf(t), budget) ? [t] : splitBlock(b, budget)));
      }
    }
  } catch (e) {
    if (e instanceof Unsplittable) return { ok: false, reason: e.message };
    throw e;
  }

  // Greedy packing; a section that does not fit the current part starts a new one.
  const parts: string[] = [];
  let cur = '';
  let size: Size = { bytes: 0, chars: 0 };
  for (const p of pieces) {
    const s = sizeOf(p);
    const sum = { bytes: size.bytes + s.bytes, chars: size.chars + s.chars };
    if (cur && !fits(sum, budget)) {
      parts.push(cur);
      cur = '';
      size = { bytes: 0, chars: 0 };
    }
    cur += p;
    size = cur === p ? s : sum;
  }
  if (cur) parts.push(cur);
  if (!parts.length) return { ok: false, reason: 'the report is empty' };
  if (parts.length > MAX_REPORT_PARTS) return { ok: false, reason: `it would need ${parts.length} parts; at most ${MAX_REPORT_PARTS} are published` };
  return { ok: true, parts };
}

/** The first heading of a part body, for the index. */
export function firstHeading(body: string): string | undefined {
  const h = blocks(body).find((b) => b.kind === 'heading');
  return h ? h.lines[0]!.replace(/^[ \t]*#{1,6}[ \t]*/, '').replace(/[ \t#]*\n?$/, '').slice(0, 80) || undefined : undefined;
}

/* ------------------------------- gate and register ------------------------------- */

export function partAppProperties(file: Pick<ReportPartFile, 'key' | 'part'>, split: Pick<ReportSplit, 'seriesKey' | 'of'>, identity: ArtifactIdentity | undefined): Record<string, string> {
  return { ...identityAppProperties(file.key, identity), [PART_PROPS.series]: split.seriesKey, [PART_PROPS.part]: String(file.part), [PART_PROPS.of]: String(split.of) };
}

/**
 * The delivery gate for one part (or the index): the file read back from
 * Drive must be the reserved file, carry this part's key and the report's
 * identity (project, report, round, assignment), and name this series, part
 * number and part count. Anything else is not this part.
 */
export function checkPartFile(expected: Pick<ReportPartFile, 'fileId' | 'key' | 'part'>, split: Pick<ReportSplit, 'seriesKey' | 'of'>, identity: ArtifactIdentity | undefined, file: DriveFileRef, at: number): DriveVerification {
  if (file.id !== expected.fileId) return { status: 'missing', fileIds: [file.id], detail: 'Google Drive returned a different file than the one reserved for this part.', at };
  const v = verifyDriveArtifact({ key: expected.key, ...(identity && { identity }) }, [file], at);
  if (v.status !== 'verified') return v;
  const p = file.appProperties ?? {};
  if (p[PART_PROPS.series] !== split.seriesKey || p[PART_PROPS.part] !== String(expected.part) || p[PART_PROPS.of] !== String(split.of)) {
    return { status: 'wrong_artifact', fileIds: [file.id], detail: 'The file carries this upload\'s key but another part number, part count or series; it was not taken as this part.', at };
  }
  return { ...v, detail: expected.part === 0 ? 'The index in Google Drive carries this report\'s labels.' : `Part ${expected.part} of ${split.of} in Google Drive carries this report's labels.` };
}

export type PartProblemReason = 'missing' | 'duplicate' | 'conflicting' | 'unverified' | 'ledger_invalid';
export interface PartProblem {
  reason: PartProblemReason;
  part: number;
  detail: string;
}

const partName = (part: number, of: number) => (part === 0 ? 'The index' : `Part ${part} of ${of}`);

/**
 * Reconciles the recorded parts (the publication's ledger) with what Google
 * Drive returns for each part's key: every part and the index must be
 * verified, found exactly once, and be the file recorded for it. The ledger
 * itself must number the parts 1..N with distinct keys and file ids.
 */
export function reconcileParts(split: ReportSplit, foundByKey: ReadonlyMap<string, readonly DriveFileRef[]>): { ok: boolean; problems: PartProblem[] } {
  const problems: PartProblem[] = [];
  const all = [...split.parts, split.index];
  if (split.parts.length !== split.of || split.parts.some((p, i) => p.part !== i + 1) || split.index.part !== 0) {
    problems.push({ reason: 'ledger_invalid', part: 0, detail: 'The recorded parts are not numbered 1 to N.' });
  }
  if (new Set(all.map((p) => p.key)).size !== all.length || new Set(all.map((p) => p.fileId)).size !== all.length) {
    problems.push({ reason: 'ledger_invalid', part: 0, detail: 'Two recorded parts share a key or a file.' });
  }
  for (const p of all) {
    const name = partName(p.part, split.of);
    if (p.state !== 'verified') {
      problems.push({ reason: 'unverified', part: p.part, detail: `${name} is not verified.` });
      continue;
    }
    const found = foundByKey.get(p.key) ?? [];
    if (!found.length) problems.push({ reason: 'missing', part: p.part, detail: `${name} is no longer in Google Drive.` });
    else if (found.length > 1) problems.push({ reason: 'duplicate', part: p.part, detail: `${name} is in Google Drive ${found.length} times. Nothing was deleted.` });
    else if (found[0]!.id !== p.fileId) problems.push({ reason: 'conflicting', part: p.part, detail: `${name}'s key is on another file than the one recorded.` });
  }
  return { ok: problems.length === 0, problems };
}

/** A part key's search is by this property. */
export const PART_KEY_PROP = IDENTITY_PROPS.key;
