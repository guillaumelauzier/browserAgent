/**
 * OCR and visual target confidence contracts (#16).
 *
 * An OCR result is only usable when it says which engine produced it, which
 * capture it read, where each word is (as a box normalised to the image,
 * 0..1) and how confident the engine was (0..1). `validateOcrResult` checks
 * all of that against the capture the caller expects; `selectVisualTarget`
 * picks a target only when one candidate is clearly best: low confidence and
 * near ties are refused, so the agent asks the user instead of guessing.
 *
 * Pure functions only. No OCR engine is bundled here; engines implement
 * `OcrProvider` in src/vision/types.ts and return this shape.
 */

export const OCR_SCHEMA = 'bia.ocr/1' as const;

/** Which screenshot a result describes. Compatible with the screenshot frame of #17 (tab, url, document, image size, time). */
export interface CaptureIdentity {
  /** Unique per capture; a result for another capture is never used. */
  captureId: string;
  tabId: number;
  url: string;
  /** Snapshot document id when known: changes on navigation and reload. */
  documentId?: string;
  capturedAt: number;
  /** Image size in device pixels. */
  imageWidth: number;
  imageHeight: number;
}

/** A box relative to the image: 0..1 on both axes, origin top left. */
export interface NormalizedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrEngineInfo {
  name: string;
  version: string;
  /** True when the engine ran on this machine (no image left it). */
  local: boolean;
}

export interface OcrToken {
  text: string;
  box: NormalizedBox;
  /** 0..1, as reported by the engine (engines reporting 0..100 must convert). */
  confidence: number;
  level: 'word' | 'line';
}

export interface OcrResult {
  schema: typeof OCR_SCHEMA;
  engine: OcrEngineInfo;
  capture: CaptureIdentity;
  tokens: OcrToken[];
  completedAt: number;
}

export interface OcrLimits {
  maxTokens: number;
  maxTextLength: number;
  /** Slack for boxes that round past the image edge. */
  edgeTolerance: number;
  /** Smallest box side, as a fraction of the image (rejects degenerate boxes). */
  minSide: number;
}

export const DEFAULT_OCR_LIMITS: OcrLimits = { maxTokens: 5000, maxTextLength: 500, edgeTolerance: 0.002, minSide: 0.0005 };

export interface DroppedToken {
  index: number;
  reason: string;
}

export type OcrValidation = { ok: true; result: OcrResult; dropped: DroppedToken[] } | { ok: false; error: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
// eslint-disable-next-line no-control-regex
const cleanText = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();

/** Why a box is unusable, or undefined. */
export function boxProblem(b: unknown, limits: Pick<OcrLimits, 'edgeTolerance' | 'minSide'> = DEFAULT_OCR_LIMITS): string | undefined {
  if (!isRecord(b)) return 'no box';
  const { x, y, width, height } = b;
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height)) return 'box values must be finite numbers';
  if (width < limits.minSide || height < limits.minSide) return 'box has no area';
  const t = limits.edgeTolerance;
  if (x < -t || y < -t || x + width > 1 + t || y + height > 1 + t) return 'box lies outside the image (expected 0..1)';
  return undefined;
}

function captureMismatch(got: CaptureIdentity, want: CaptureIdentity): string | undefined {
  if (got.captureId !== want.captureId) return 'the result is for another screenshot';
  if (got.tabId !== want.tabId || got.url !== want.url) return 'the result is for another tab or page';
  if (want.documentId && got.documentId !== want.documentId) return 'the page was reloaded or navigated since the screenshot';
  if (got.imageWidth !== want.imageWidth || got.imageHeight !== want.imageHeight) return 'the result describes an image of another size';
  return undefined;
}

/**
 * Validates an OCR result (untrusted engine output) against the capture it
 * must describe. Header problems reject the whole result; a malformed token
 * is dropped with its reason, never repaired.
 */
export function validateOcrResult(raw: unknown, expected: CaptureIdentity, limits: OcrLimits = DEFAULT_OCR_LIMITS): OcrValidation {
  const fail = (error: string): OcrValidation => ({ ok: false, error: `OCR result refused: ${error}.` });
  if (!isRecord(raw)) return fail('not an object');
  if (raw.schema !== OCR_SCHEMA) return fail(`unknown schema (expected ${OCR_SCHEMA})`);

  const e = raw.engine;
  if (!isRecord(e) || typeof e.name !== 'string' || !e.name.trim() || typeof e.version !== 'string' || !e.version.trim() || typeof e.local !== 'boolean') {
    return fail('the engine name, version and locality are required');
  }
  if (e.name.length > 64 || e.version.length > 64) return fail('engine name or version too long');

  const c = raw.capture;
  if (!isRecord(c) || typeof c.captureId !== 'string' || !finite(c.tabId) || typeof c.url !== 'string' || !finite(c.capturedAt) || !finite(c.imageWidth) || !finite(c.imageHeight)) {
    return fail('the capture identity is incomplete');
  }
  const capture: CaptureIdentity = {
    captureId: c.captureId,
    tabId: c.tabId,
    url: c.url,
    capturedAt: c.capturedAt,
    imageWidth: c.imageWidth,
    imageHeight: c.imageHeight,
    ...(typeof c.documentId === 'string' && { documentId: c.documentId }),
  };
  const mismatch = captureMismatch(capture, expected);
  if (mismatch) return fail(mismatch);
  if (!finite(raw.completedAt) || raw.completedAt < capture.capturedAt) return fail('completion time is missing or before the capture');

  if (!Array.isArray(raw.tokens)) return fail('tokens must be a list');
  if (raw.tokens.length > limits.maxTokens) return fail(`more than ${limits.maxTokens} tokens`);

  const tokens: OcrToken[] = [];
  const dropped: DroppedToken[] = [];
  raw.tokens.forEach((t: unknown, index: number) => {
    const drop = (reason: string) => void dropped.push({ index, reason });
    if (!isRecord(t)) return drop('not an object');
    if (typeof t.text !== 'string') return drop('no text');
    const text = cleanText(t.text);
    if (!text) return drop('empty text');
    if (text.length > limits.maxTextLength) return drop('text too long');
    if (!finite(t.confidence) || t.confidence < 0 || t.confidence > 1) return drop('confidence must be between 0 and 1');
    const problem = boxProblem(t.box, limits);
    if (problem) return drop(problem);
    const b = t.box as unknown as NormalizedBox;
    const level = t.level === 'line' ? 'line' : 'word';
    tokens.push({ text, confidence: t.confidence, level, box: { x: b.x, y: b.y, width: b.width, height: b.height } });
  });

  return { ok: true, result: { schema: OCR_SCHEMA, engine: { name: e.name.trim(), version: e.version.trim(), local: e.local }, capture, tokens, completedAt: raw.completedAt }, dropped };
}

/** A normalised box in image pixels. */
export function toImagePixels(box: NormalizedBox, capture: Pick<CaptureIdentity, 'imageWidth' | 'imageHeight'>): NormalizedBox {
  return { x: box.x * capture.imageWidth, y: box.y * capture.imageHeight, width: box.width * capture.imageWidth, height: box.height * capture.imageHeight };
}

/** An image-pixel rectangle as a normalised box. Throws on an empty image. */
export function fromImagePixels(rect: NormalizedBox, capture: Pick<CaptureIdentity, 'imageWidth' | 'imageHeight'>): NormalizedBox {
  if (!(capture.imageWidth > 0) || !(capture.imageHeight > 0)) throw new RangeError('Image size must be positive.');
  return { x: rect.x / capture.imageWidth, y: rect.y / capture.imageHeight, width: rect.width / capture.imageWidth, height: rect.height / capture.imageHeight };
}

export function intersectionOverUnion(a: NormalizedBox, b: NormalizedBox): number {
  const w = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const h = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const inter = w * h;
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

/* ------------------------------------------------------------------ */
/* Visual target selection                                              */
/* ------------------------------------------------------------------ */

export interface VisualCandidate {
  label: string;
  box: NormalizedBox;
  /** 0..1: how likely this is the requested target. */
  confidence: number;
  source: 'ocr' | 'vision' | 'dom';
  /** DOM ref when the candidate was matched to an element. */
  ref?: string;
}

export interface SelectionOptions {
  /** Below this the best candidate is not used. */
  minConfidence: number;
  /** A runner-up within this margin of the best, elsewhere on screen, is a tie. */
  tieMargin: number;
  /** Candidates overlapping at least this much are the same target seen twice. */
  sameTargetIoU: number;
}

export const DEFAULT_SELECTION: SelectionOptions = { minConfidence: 0.8, tieMargin: 0.1, sameTargetIoU: 0.5 };

export type VisualSelection =
  | { status: 'selected'; target: VisualCandidate }
  | { status: 'none'; reason: string }
  | { status: 'low_confidence'; best: VisualCandidate; reason: string }
  | { status: 'ambiguous'; candidates: VisualCandidate[]; reason: string };

/**
 * Chooses one target, or says why not. Candidates with malformed geometry or
 * confidence are ignored. Never picks between near ties.
 */
export function selectVisualTarget(candidates: readonly VisualCandidate[], opts: SelectionOptions = DEFAULT_SELECTION): VisualSelection {
  const valid = candidates.filter((c) => finite(c.confidence) && c.confidence >= 0 && c.confidence <= 1 && !boxProblem(c.box)).sort((a, b) => b.confidence - a.confidence);
  if (!valid.length) return { status: 'none', reason: 'Nothing on the screenshot matches.' };
  const best = valid[0]!;
  if (best.confidence < opts.minConfidence) {
    return { status: 'low_confidence', best, reason: `The best match ("${best.label}") has confidence ${best.confidence.toFixed(2)}, below ${opts.minConfidence}.` };
  }
  const rivals = valid.slice(1).filter((c) => best.confidence - c.confidence <= opts.tieMargin && intersectionOverUnion(best.box, c.box) < opts.sameTargetIoU);
  if (rivals.length) {
    return { status: 'ambiguous', candidates: [best, ...rivals], reason: `${rivals.length + 1} places on the screenshot match about equally well.` };
  }
  return { status: 'selected', target: best };
}

/** One word for comparison: NFKC, case-folded, without surrounding punctuation or symbols ("Home|", "[cancel", "Settings." read as their word). */
export function normalizeWord(s: string): string {
  return s.normalize('NFKC').toLocaleLowerCase().replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '');
}

/** Text as its normalised words, without words that were only punctuation (a border read as "|"). */
export function normalizedWords(s: string): string[] {
  return s.normalize('NFKC').split(/\s+/).map(normalizeWord).filter(Boolean);
}

/** Where `needle` occurs in `hay` as a run of whole words (start indexes). */
export function wordRunMatches(hay: readonly string[], needle: readonly string[]): number[] {
  const out: number[] = [];
  if (!needle.length) return out;
  for (let i = 0; i + needle.length <= hay.length; i++) if (needle.every((w, j) => hay[i + j] === w)) out.push(i);
  return out;
}

/**
 * OCR tokens matching `query`, as candidates: a token whose words are exactly
 * the query keeps the engine's confidence; a token that contains the query as
 * whole words ("Continue" in "Continue later") is discounted. Part of a word
 * never matches ("Pay" is not in "Payment", "Archive" not in "Unarchive").
 */
export function ocrCandidates(result: OcrResult, query: string, containsWeight = 0.85): VisualCandidate[] {
  const q = normalizedWords(query);
  if (!q.length) return [];
  const out: VisualCandidate[] = [];
  for (const t of result.tokens) {
    const n = normalizedWords(t.text);
    const weight = n.length === q.length && wordRunMatches(n, q).length ? 1 : wordRunMatches(n, q).length ? containsWeight : 0;
    if (weight) out.push({ label: t.text, box: t.box, confidence: t.confidence * weight, source: 'ocr' });
  }
  return out;
}
