/**
 * OCR image preprocessing (#136): screenshots taken at a low device pixel
 * ratio (page zoom below 100 %, or a standard-density display) are enlarged
 * to about 1.5× before the local engine reads them. Tesseract's English model
 * misses much 11–16 px UI text at 1× (bordered buttons especially) and reads
 * it at 1.5–2×, while enlarging further breaks large or bold text and costs
 * time (docs/OCR-CALIBRATION.md).
 *
 * Enlarging also loses large or bold text that the capture as taken reads
 * well (the e2e page's 28 px bold buttons), and text size is unknown before
 * reading. So the offscreen document reads both images and keeps, for each
 * place, the more confident read (`mergeRawPages`).
 *
 * Pure functions only (no canvas): the offscreen document decodes and encodes
 * with a canvas and resizes here, so the extension and the Node calibration
 * test enlarge identically. Boxes the engine reports on the enlarged image are
 * mapped back with `scaleRawPage`, so nothing downstream sees the factor.
 */
import type { RawOcrBox, RawOcrItem, RawOcrPage } from './ocrProtocol';

/** Effective device pixel ratio the engine reads best at (measured on the corpus). */
export const OCR_TARGET_SCALE = 1.5;
/** Below this factor enlarging is not worth its time. */
export const OCR_MIN_UPSCALE = 1.25;
/** Never enlarge more than this. */
export const OCR_MAX_UPSCALE = 2.5;

/**
 * The factor to enlarge a `width`×`height` screenshot taken at `scale` (image
 * px per CSS px) by: up to `OCR_TARGET_SCALE`, never past `maxPixels`, and 1
 * when the gain would be small. Rounded to 1/8 so sizes stay whole-ish.
 */
export function ocrUpscaleFactor(scale: number, width: number, height: number, maxPixels: number, target = OCR_TARGET_SCALE): number {
  if (!(scale > 0) || !(width > 0) || !(height > 0) || !(maxPixels > 0)) return 1;
  let k = Math.min(OCR_MAX_UPSCALE, target / scale);
  k = Math.min(k, Math.sqrt(maxPixels / (width * height)));
  k = Math.floor(k * 8) / 8;
  return k >= OCR_MIN_UPSCALE ? k : 1;
}

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel, row-major. */
  data: Uint8ClampedArray;
}

/** Enlarges (or shrinks) an RGBA image by `k` with bilinear sampling (pixel centres aligned). */
export function resizeRgba(src: RgbaImage, k: number): RgbaImage {
  if (!(k > 0)) throw new RangeError('Scale factor must be positive.');
  const width = Math.max(1, Math.round(src.width * k));
  const height = Math.max(1, Math.round(src.height * k));
  const out = new Uint8ClampedArray(width * height * 4);
  const sw = src.width;
  const sh = src.height;
  const d = src.data;
  const fx = sw / width;
  const fy = sh / height;
  for (let y = 0; y < height; y++) {
    const sy = Math.min(sh - 1, Math.max(0, (y + 0.5) * fy - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.min(sw - 1, Math.max(0, (x + 0.5) * fx - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = sx - x0;
      const a = (y0 * sw + x0) * 4;
      const b = (y0 * sw + x1) * 4;
      const c = (y1 * sw + x0) * 4;
      const e = (y1 * sw + x1) * 4;
      const o = (y * width + x) * 4;
      for (let ch = 0; ch < 4; ch++) {
        const top = d[a + ch]! + (d[b + ch]! - d[a + ch]!) * wx;
        const bottom = d[c + ch]! + (d[e + ch]! - d[c + ch]!) * wx;
        out[o + ch] = top + (bottom - top) * wy;
      }
    }
  }
  return { width, height, data: out };
}

const scaleItem = (it: RawOcrItem, f: number): RawOcrItem => ({ ...it, bbox: { x0: it.bbox.x0 * f, y0: it.bbox.y0 * f, x1: it.bbox.x1 * f, y1: it.bbox.y1 * f } });

/** Boxes read on an image enlarged by `k`, in the original image's pixels. */
export function scaleRawPage(raw: RawOcrPage, k: number): RawOcrPage {
  if (!(k > 0)) throw new RangeError('Scale factor must be positive.');
  if (k === 1) return raw;
  return { words: raw.words.map((w) => scaleItem(w, 1 / k)), lines: raw.lines.map((l) => scaleItem(l, 1 / k)) };
}

const area = (b: RawOcrBox) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);

/** Intersection over the smaller box: 1 when one box lies inside the other. */
function overlapOfSmaller(a: RawOcrBox, b: RawOcrBox): number {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  const small = Math.min(area(a), area(b));
  return w > 0 && h > 0 && small > 0 ? (w * h) / small : 0;
}

/** Share of the smaller box two reads must overlap to be the same place. */
export const SAME_PLACE_OVERLAP = 0.5;

function mergeItems(base: readonly RawOcrItem[], extra: readonly RawOcrItem[]): RawOcrItem[] {
  let out = [...base];
  for (const it of extra) {
    const same = out.filter((o) => overlapOfSmaller(o.bbox, it.bbox) >= SAME_PLACE_OVERLAP);
    if (!same.length) out.push(it);
    else if (it.confidence > Math.max(...same.map((o) => o.confidence))) out = [...out.filter((o) => !same.includes(o)), it];
  }
  return out;
}

/**
 * Two reads of the same screenshot (boxes in the same pixels) as one: a place
 * read once is kept; a place read twice keeps the more confident read (which
 * replaces every read of the other pass it overlaps, so one place is never
 * listed twice). Words and lines are merged separately.
 */
export function mergeRawPages(a: RawOcrPage, b: RawOcrPage): RawOcrPage {
  return { words: mergeItems(a.words, b.words), lines: mergeItems(a.lines, b.lines) };
}
