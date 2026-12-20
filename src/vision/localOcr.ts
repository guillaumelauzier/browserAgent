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
import { DEFAULT_OCR_LIMITS, normalizedWords, normalizeWord, OCR_SCHEMA, wordRunMatches, type CaptureIdentity, type NormalizedBox, type OcrEngineInfo, type OcrLimits, type OcrResult, type OcrToken, type VisualCandidate } from './ocr';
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

/**
 * Two words on one row further apart than this share of the taller word's
 * height belong to different labels: table columns and neighbouring buttons
 * are often read as one line ("Invoice 1043 Due", "| Save | | Save draft |").
 * Calibrated on the corpus (#136; OCR boxes are ink boxes, smaller than the
 * text's line box): word spaces measure up to about 0.65 of the ink height
 * ("Zoom in", "Series B"), the narrowest column or button gap about 1.4.
 */
export const LABEL_GAP = 0.9;

const centreInside = (outer: NormalizedBox, inner: NormalizedBox) => {
  const cx = inner.x + inner.width / 2;
  const cy = inner.y + inner.height / 2;
  return cx >= outer.x && cx <= outer.x + outer.width && cy >= outer.y && cy <= outer.y + outer.height;
};

const union = (boxes: readonly NormalizedBox[]): NormalizedBox => {
  if (boxes.length === 1) return { ...boxes[0]! };
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
};

export interface OcrLabel {
  /** The label's words, left to right (empty for a line kept without its words). */
  words: OcrToken[];
  text: string;
  box: NormalizedBox;
  /** Its least confident word's confidence. */
  confidence: number;
}

/**
 * The labels on the screen as OCR read them, by geometry rather than by the
 * engine's line structure (which sometimes splits one label, "Zoom" | "in",
 * and often joins several): word tokens sharing a row (vertical overlap of at
 * least half the shorter word) are split into runs where a word is only
 * punctuation (a button border read as "|") or where the gap exceeds
 * `LABEL_GAP` times the taller neighbour's height. A line none of whose words
 * were kept (token cap) is one label of its own text. Pure.
 */
export function ocrLabels(result: OcrResult, gap = LABEL_GAP): OcrLabel[] {
  const W = result.capture.imageWidth;
  const H = result.capture.imageHeight;
  const words = result.tokens.filter((t) => t.level === 'word').sort((a, b) => a.box.y + a.box.height / 2 - (b.box.y + b.box.height / 2));
  const rows: OcrToken[][] = [];
  for (const w of words) {
    const row = rows.find((r) =>
      r.some((o) => {
        const overlap = Math.min(o.box.y + o.box.height, w.box.y + w.box.height) - Math.max(o.box.y, w.box.y);
        return overlap >= 0.5 * Math.min(o.box.height, w.box.height);
      }),
    );
    if (row) row.push(w);
    else rows.push([w]);
  }
  const out: OcrLabel[] = [];
  const emit = (run: OcrToken[]) => {
    if (run.length) out.push({ words: run, text: run.map((w) => w.text).join(' '), box: union(run.map((w) => w.box)), confidence: Math.min(...run.map((w) => w.confidence)) });
  };
  for (const row of rows) {
    let run: OcrToken[] = [];
    for (const w of row.sort((a, b) => a.box.x - b.box.x)) {
      const prev = run[run.length - 1];
      if (!normalizeWord(w.text)) {
        emit(run);
        run = [];
        continue;
      }
      if (prev && (w.box.x - (prev.box.x + prev.box.width)) * W > gap * Math.max(prev.box.height, w.box.height) * H) {
        emit(run);
        run = [];
      }
      run.push(w);
    }
    emit(run);
  }
  for (const line of result.tokens.filter((t) => t.level === 'line')) {
    if (!words.some((w) => centreInside(line.box, w.box))) out.push({ words: [], text: line.text, box: line.box, confidence: line.confidence });
  }
  return out;
}

/**
 * OCR candidates for `query` from a local engine's result, one per place:
 * the words of one label that are the query, as whole words. A label that is
 * exactly the query keeps its confidence (its least confident word's); a
 * label that only contains it ("Save" in "Save draft", "Pay" in "Synthetic
 * Pay") is discounted by `containsWeight`, so an exact label elsewhere wins
 * and two partial ones tie. Part of a word never matches ("Pay" is not in
 * "Payment"). A remote engine's result gives no candidates here.
 */
export function localOcrCandidates(result: OcrResult, query: string, containsWeight = 0.85): VisualCandidate[] {
  if (!result.engine.local) return [];
  const q = normalizedWords(query);
  if (!q.length) return [];
  const out: VisualCandidate[] = [];
  for (const label of ocrLabels(result)) {
    if (!label.words.length) {
      // A line without its words: only its box is known.
      const n = normalizedWords(label.text);
      if (!wordRunMatches(n, q).length) continue;
      out.push({ label: label.text, box: label.box, confidence: label.confidence * (n.length === q.length ? 1 : containsWeight), source: 'ocr' });
      continue;
    }
    const n = label.words.map((w) => normalizeWord(w.text));
    for (const i of wordRunMatches(n, q)) {
      const hit = label.words.slice(i, i + q.length);
      const confidence = Math.min(...hit.map((w) => w.confidence)) * (hit.length === label.words.length ? 1 : containsWeight);
      out.push({ label: label.text, box: union(hit.map((w) => w.box)), confidence, source: 'ocr' });
    }
  }
  return out;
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
