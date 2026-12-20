/**
 * Local OCR wire format (#3): what the offscreen document returns and the
 * messages between it and the service worker. Kept free of other imports so
 * the offscreen bundle holds only the OCR engine and this file.
 */

/** Pixel box as Tesseract reports it (image pixels, x1/y1 exclusive). */
export interface RawOcrBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface RawOcrItem {
  text: string;
  bbox: RawOcrBox;
  /** 0..100, as Tesseract reports it. */
  confidence: number;
}

/** What the offscreen runner returns: words and lines in image pixels. Untrusted. */
export interface RawOcrPage {
  words: RawOcrItem[];
  lines: RawOcrItem[];
}

export const OCR_CHANNEL = 'bia-ocr';
export const OFFSCREEN_OCR_PATH = 'offscreen/ocr.html';

/**
 * `upscale` (#136): enlarge the image by this factor before reading it
 * (`ocrUpscaleFactor`); boxes come back in the original image's pixels.
 */
export type OcrRequestMessage = { channel: typeof OCR_CHANNEL; cmd: 'recognize'; id: string; image: string; upscale?: number } | { channel: typeof OCR_CHANNEL; cmd: 'cancel' };
export type OcrResponseMessage = { ok: true; raw: RawOcrPage } | { ok: false; error: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** One raw item, or undefined when malformed. */
export function rawItem(v: unknown): RawOcrItem | undefined {
  if (!isRecord(v) || typeof v.text !== 'string' || !finite(v.confidence) || !isRecord(v.bbox)) return undefined;
  const { x0, y0, x1, y1 } = v.bbox;
  if (!finite(x0) || !finite(y0) || !finite(x1) || !finite(y1)) return undefined;
  return { text: v.text, confidence: v.confidence, bbox: { x0, y0, x1, y1 } };
}

export const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * Words and lines from a Tesseract `Page` (`recognize(…, {}, { blocks: true })`).
 * Runs in the offscreen document so only the small token list crosses the
 * message boundary; tolerant of missing levels.
 */
export function pageToRaw(page: unknown): RawOcrPage {
  const words: RawOcrItem[] = [];
  const lines: RawOcrItem[] = [];
  const blocks = isRecord(page) ? asList(page.blocks) : [];
  for (const b of blocks) {
    for (const p of isRecord(b) ? asList(b.paragraphs) : []) {
      for (const l of isRecord(p) ? asList(p.lines) : []) {
        const line = rawItem(l);
        if (line) lines.push(line);
        for (const w of isRecord(l) ? asList(l.words) : []) {
          const word = rawItem(w);
          if (word) words.push(word);
        }
      }
    }
  }
  return { words, lines };
}
