/**
 * Local OCR (#3): turns what the on-device engine (Tesseract.js, run in the
 * extension's offscreen document) read from a screenshot into the #16 OCR
 * contract, and OCR tokens into visual target candidates for
 * `resolveVisualTarget`.
 *
 * Everything here is pure: no chrome, canvas or engine calls. The engine's
 * output is untrusted page content. It is validated (`validateOcrResult`),
 * cleaned of prompt-injection markers, and used to find where text is on the
 * screen; it is never shown to the model as instructions or sent anywhere.
 */
import { sanitizeUntrusted } from '../agent/context/ContextManager';
import { DEFAULT_OCR_LIMITS, ocrCandidates, OCR_SCHEMA, type CaptureIdentity, type NormalizedBox, type OcrEngineInfo, type OcrLimits, type OcrResult, type OcrToken, type VisualCandidate } from './ocr';
import type { Rect, ScreenshotFrame } from './screenshotFrame';
import { asList, rawItem } from './ocrProtocol';

export { pageToRaw, type RawOcrBox, type RawOcrItem, type RawOcrPage } from './ocrProtocol';

/** Bounds on one local OCR run. */
export interface LocalOcrLimits {
  /** Largest screenshot (data URL length, bytes) handed to the engine. */
  maxImageBytes: number;
  /** Largest image (width × height, device pixels). */
  maxImagePixels: number;
  /** A run that takes longer is cancelled (the engine worker is terminated). */
  timeoutMs: number;
  /** Tokens kept from one run (lines first, then words by confidence). */
  maxTokens: number;
}

export const DEFAULT_LOCAL_OCR_LIMITS: LocalOcrLimits = { maxImageBytes: 16 * 1024 * 1024, maxImagePixels: 4096 * 4096, timeoutMs: 20_000, maxTokens: 2_000 };

/** The bundled engine. Version is the pinned npm version (package.json). */
export const TESSERACT_ENGINE: OcrEngineInfo = { name: 'tesseract.js', version: '7.0.0', local: true };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const LABEL_MAX = 200;

/** OCR text as data: injection markers neutralised, clipped. Used for matching and labels only. */
export function cleanOcrText(text: string): string {
  const s = sanitizeUntrusted(text).replace(/\s+/g, ' ').trim();
  return s.length > LABEL_MAX ? s.slice(0, LABEL_MAX) : s;
}

/**
 * Builds an (unvalidated) #16 OCR result for `capture` from the runner's raw
 * output: pixel boxes normalised to the image, confidence 0..100 → 0..1,
 * text cleaned. Keeps at most `maxTokens` tokens (all lines first, then the
 * most confident words). The caller must still run `validateOcrResult`.
 */
export function rawToOcrResult(raw: unknown, capture: CaptureIdentity, completedAt: number, engine: OcrEngineInfo = TESSERACT_ENGINE, maxTokens = DEFAULT_LOCAL_OCR_LIMITS.maxTokens): unknown {
  const W = capture.imageWidth;
  const H = capture.imageHeight;
  const r = isRecord(raw) ? raw : {};
  const toToken = (level: OcrToken['level']) => (v: unknown): OcrToken | undefined => {
    const it = rawItem(v);
    if (!it) return undefined;
    const text = cleanOcrText(it.text);
    if (!text) return undefined;
    const { x0, y0, x1, y1 } = it.bbox;
    return { text, level, confidence: Math.max(0, Math.min(100, it.confidence)) / 100, box: { x: x0 / W, y: y0 / H, width: (x1 - x0) / W, height: (y1 - y0) / H } };
  };
  const lines = asList(r.lines).map(toToken('line')).filter((t): t is OcrToken => !!t);
  const words = asList(r.words).map(toToken('word')).filter((t): t is OcrToken => !!t).sort((a, b) => b.confidence - a.confidence);
  const tokens = [...lines, ...words].slice(0, Math.max(0, maxTokens));
  return { schema: OCR_SCHEMA, engine: { ...engine }, capture: { ...capture }, tokens, completedAt };
}

/** Local OCR validation limits: the #16 defaults with this engine's token cap. */
export const LOCAL_VALIDATION_LIMITS: OcrLimits = { ...DEFAULT_OCR_LIMITS, maxTokens: DEFAULT_LOCAL_OCR_LIMITS.maxTokens, maxTextLength: LABEL_MAX };

const containsBox = (outer: NormalizedBox, inner: NormalizedBox) =>
  outer.x <= inner.x + 1e-9 && outer.y <= inner.y + 1e-9 && outer.x + outer.width >= inner.x + inner.width - 1e-9 && outer.y + outer.height >= inner.y + inner.height - 1e-9;

/**
 * OCR candidates for `query` (#16 `ocrCandidates`), with one target counted
 * once: a line candidate that contains a matching word candidate is the same
 * place read twice, so the line is dropped. A local engine is required:
 * results from a remote engine give no candidates here.
 */
export function localOcrCandidates(result: OcrResult, query: string): VisualCandidate[] {
  if (!result.engine.local) return [];
  const byLevel = new Map<VisualCandidate, OcrToken['level']>();
  const all = ocrCandidates(result, query);
  // ocrCandidates keeps token order; map candidates back to their level by box and label.
  for (const c of all) {
    const t = result.tokens.find((tok) => tok.box === c.box && tok.text === c.label);
    byLevel.set(c, t?.level ?? 'word');
  }
  const words = all.filter((c) => byLevel.get(c) === 'word');
  return all.filter((c) => byLevel.get(c) === 'word' || !words.some((w) => containsBox(c.box, w.box)));
}

/** A token's box in viewport CSS pixels of the frame it was read from. */
export function tokenViewportRect(token: Pick<OcrToken, 'box'>, frame: Pick<ScreenshotFrame, 'image' | 'scale'>): Rect {
  const s = frame.scale;
  return {
    x: (token.box.x * frame.image.width) / s,
    y: (token.box.y * frame.image.height) / s,
    width: (token.box.width * frame.image.width) / s,
    height: (token.box.height * frame.image.height) / s,
  };
}

/** OCR words/lines with viewport boxes (for display and tests; the resolver takes normalised candidates). */
export function viewportTokens(result: OcrResult, frame: Pick<ScreenshotFrame, 'image' | 'scale'>): { text: string; level: OcrToken['level']; confidence: number; rect: Rect }[] {
  return result.tokens.map((t) => ({ text: t.text, level: t.level, confidence: t.confidence, rect: tokenViewportRect(t, frame) }));
}
