/**
 * Screenshot freshness and coordinate scaling (issue #17).
 *
 * A viewport screenshot is an image in device pixels of what the page showed
 * at one moment. Any coordinate read from it (by a model, OCR or a person) is
 * only meaningful while the page still shows the same document, at the same
 * scroll position, size and zoom. This module records that moment as a
 * `ScreenshotFrame` and refuses to use it once it no longer matches, or when
 * the image and viewport sizes do not agree on a single scale factor.
 *
 * Pure functions only: no chrome or canvas APIs, so every rule is unit-tested.
 */
import { AgentError } from '../shared/types/results';

export interface ImageSize { width: number; height: number }
export interface Point { x: number; y: number }
export interface Rect { x: number; y: number; width: number; height: number }

/** The page view a screenshot shows, in CSS pixels (from a viewport snapshot). */
export interface ViewState {
  tabId: number;
  url: string;
  /** Snapshot document id; changes on navigation and reload. */
  documentId: string;
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  /** window.devicePixelRatio, when known. Includes browser zoom. */
  devicePixelRatio?: number;
}

export interface ScreenshotFrame {
  view: ViewState;
  /** Image size in device pixels, read from the image itself. */
  image: ImageSize;
  /** Image pixels per CSS pixel. */
  scale: number;
  capturedAt: number;
}

export interface FrameOptions {
  /** Maximum age of a frame before coordinates from it are refused (ms). */
  maxAgeMs: number;
  /** Allowed difference between the image's scale and devicePixelRatio. */
  dprTolerance: number;
}

export const DEFAULT_FRAME_OPTIONS: FrameOptions = { maxAgeMs: 15_000, dprTolerance: 0.05 };

const MAX_IMAGE_SIDE = 32_768;

// ---------------------------------------------------------------------------
// Image size from the encoded data (PNG IHDR / JPEG SOFn)
// ---------------------------------------------------------------------------

function decodeBase64Prefix(b64: string, bytes: number): Uint8Array {
  // Only the header is needed; decode a bounded prefix (4 chars → 3 bytes).
  const chars = Math.min(b64.length - (b64.length % 4), Math.ceil(bytes / 3) * 4);
  const bin = atob(b64.slice(0, chars));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const u16 = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u32 = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;

function pngSize(b: Uint8Array): ImageSize | undefined {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || sig.some((v, i) => b[i] !== v)) return undefined;
  // First chunk must be IHDR.
  if (String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!) !== 'IHDR') return undefined;
  return { width: u32(b, 16), height: u32(b, 20) };
}

function jpegSize(b: Uint8Array): ImageSize | undefined {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i++;
      continue;
    }
    // Standalone markers carry no length.
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    const len = u16(b, i + 2);
    if (len < 2) return undefined;
    // SOF0–SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: u16(b, i + 5), width: u16(b, i + 7) };
    }
    if (marker === 0xda || marker === 0xd9) return undefined; // scan/end before any frame header
    i += 2 + len;
  }
  return undefined;
}

/**
 * Reads the pixel size of a PNG or JPEG data URL from its header. Returns
 * undefined for anything else, so a substituted or truncated image is never
 * given a guessed size.
 */
export function readImageSize(dataUrl: string): ImageSize | undefined {
  const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]*)$/.exec(dataUrl);
  if (!m) return undefined;
  let bytes: Uint8Array;
  try {
    // JPEG headers can sit behind EXIF/ICC segments; 64 KiB covers typical captures.
    bytes = decodeBase64Prefix(m[2]!, m[1] === 'png' ? 32 : 65_536);
  } catch {
    return undefined;
  }
  const size = m[1] === 'png' ? pngSize(bytes) : jpegSize(bytes);
  if (!size || size.width < 1 || size.height < 1 || size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE) return undefined;
  return size;
}

// ---------------------------------------------------------------------------
// Scale
// ---------------------------------------------------------------------------

export type ScaleResult = { ok: true; scale: number } | { ok: false; reason: string };

/**
 * Derives the single image-pixels-per-CSS-pixel factor. Both axes must agree
 * (up to rounding of fractional device pixels), and the factor must match
 * devicePixelRatio when that is known. A mismatch means the image is not a
 * plain capture of this viewport (cropped, resized, zoom changed, another
 * window), so no coordinate mapping is attempted.
 */
export function deriveScale(image: ImageSize, view: Pick<ViewState, 'width' | 'height' | 'devicePixelRatio'>, opts: Pick<FrameOptions, 'dprTolerance'> = DEFAULT_FRAME_OPTIONS): ScaleResult {
  const dims = [image.width, image.height, view.width, view.height];
  if (!dims.every((n) => Number.isFinite(n) && n > 0)) return { ok: false, reason: 'The image or viewport has no size.' };
  const sx = image.width / view.width;
  const sy = image.height / view.height;
  // Chrome rounds the device-pixel size of each axis; allow one device pixel per CSS pixel of scale.
  const slack = Math.max(1, Math.ceil(Math.max(sx, sy)));
  const scale = sx;
  if (Math.abs(image.height - view.height * scale) > slack) {
    return { ok: false, reason: `The image is not a uniformly scaled capture of the viewport (x ${sx.toFixed(3)}, y ${sy.toFixed(3)}).` };
  }
  const dpr = view.devicePixelRatio;
  if (dpr !== undefined) {
    if (!(Number.isFinite(dpr) && dpr > 0)) return { ok: false, reason: 'The page reported an invalid device pixel ratio.' };
    if (Math.abs(scale - dpr) > opts.dprTolerance) {
      return { ok: false, reason: `The image scale ${scale.toFixed(3)} does not match the page's device pixel ratio ${dpr}. The zoom level may have changed.` };
    }
  }
  return { ok: true, scale };
}

/** Builds a frame from a capture and the view snapshot taken with it, or refuses. */
export function createFrame(capture: { dataUrl: string; capturedAt: number }, view: ViewState, opts: Pick<FrameOptions, 'dprTolerance'> = DEFAULT_FRAME_OPTIONS): ScreenshotFrame {
  const image = readImageSize(capture.dataUrl);
  if (!image) throw new AgentError('INVALID_STATE', 'The screenshot is not a readable PNG or JPEG image.', false);
  const s = deriveScale(image, view, opts);
  if (!s.ok) throw new AgentError('INVALID_STATE', s.reason, true, { image, viewport: { width: view.width, height: view.height } });
  return { view: { ...view }, image, scale: s.scale, capturedAt: capture.capturedAt };
}

// ---------------------------------------------------------------------------
// Freshness
// ---------------------------------------------------------------------------

export type StaleReason = 'expired' | 'future' | 'tab_changed' | 'url_changed' | 'document_changed' | 'resized' | 'scrolled' | 'zoom_changed';

export type Freshness = { fresh: true } | { fresh: false; reason: StaleReason; message: string };

const STALE_MESSAGES: Record<StaleReason, string> = {
  expired: 'The screenshot is too old.',
  future: 'The screenshot timestamp is in the future.',
  tab_changed: 'The screenshot is of a different tab.',
  url_changed: 'The page address changed since the screenshot.',
  document_changed: 'The page reloaded or navigated since the screenshot.',
  resized: 'The window was resized since the screenshot.',
  scrolled: 'The page scrolled since the screenshot.',
  zoom_changed: 'The zoom level changed since the screenshot.',
};

/**
 * Whether the frame still describes the current view. Checked immediately
 * before a coordinate from the frame is used, against a fresh snapshot.
 */
export function checkFreshness(frame: ScreenshotFrame, current: ViewState, now: number, opts: Pick<FrameOptions, 'maxAgeMs' | 'dprTolerance'> = DEFAULT_FRAME_OPTIONS): Freshness {
  const stale = (reason: StaleReason): Freshness => ({ fresh: false, reason, message: `${STALE_MESSAGES[reason]} Take a new screenshot.` });
  const age = now - frame.capturedAt;
  if (!Number.isFinite(age) || age < -1_000) return stale('future');
  if (age > opts.maxAgeMs) return stale('expired');
  const v = frame.view;
  if (current.tabId !== v.tabId) return stale('tab_changed');
  if (current.documentId !== v.documentId) return stale('document_changed');
  if (current.url !== v.url) return stale('url_changed');
  if (current.devicePixelRatio !== undefined && Math.abs(current.devicePixelRatio - frame.scale) > opts.dprTolerance) return stale('zoom_changed');
  if (Math.round(current.width) !== Math.round(v.width) || Math.round(current.height) !== Math.round(v.height)) return stale('resized');
  if (Math.round(current.scrollX) !== Math.round(v.scrollX) || Math.round(current.scrollY) !== Math.round(v.scrollY)) return stale('scrolled');
  return { fresh: true };
}

// ---------------------------------------------------------------------------
// Coordinate mapping
// ---------------------------------------------------------------------------

function finitePoint(p: Point): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y);
}

/**
 * Converts a point on the screenshot (image pixels) to viewport CSS pixels.
 * Points outside the image are refused rather than clamped: clamping would
 * move a click onto something the caller never saw.
 */
export function imageToViewport(point: Point, frame: ScreenshotFrame): Point {
  if (!finitePoint(point)) throw new AgentError('INVALID_ACTION', 'The point has no valid coordinates.', false);
  if (point.x < 0 || point.y < 0 || point.x >= frame.image.width || point.y >= frame.image.height) {
    throw new AgentError('INVALID_ACTION', `The point (${point.x}, ${point.y}) is outside the ${frame.image.width}×${frame.image.height} screenshot.`, false);
  }
  const x = Math.min(Math.floor(point.x / frame.scale), Math.max(0, Math.floor(frame.view.width) - 1));
  const y = Math.min(Math.floor(point.y / frame.scale), Math.max(0, Math.floor(frame.view.height) - 1));
  return { x, y };
}

/** Converts a viewport CSS-pixel rectangle (e.g. a DOM bounding box) to image pixels, clipped to the image. */
export function viewportRectToImage(rect: Rect, frame: ScreenshotFrame): Rect | undefined {
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return undefined;
  const x0 = Math.max(0, Math.floor(rect.x * frame.scale));
  const y0 = Math.max(0, Math.floor(rect.y * frame.scale));
  const x1 = Math.min(frame.image.width, Math.ceil((rect.x + rect.width) * frame.scale));
  const y1 = Math.min(frame.image.height, Math.ceil((rect.y + rect.height) * frame.scale));
  if (x1 <= x0 || y1 <= y0) return undefined;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * The single entry point for acting on a screenshot coordinate: refuses a
 * stale frame (STALE_REF, retryable after a new screenshot), then maps the
 * point. Callers must still run the normal policy and approval checks on the
 * element found at the resulting point.
 */
export function resolveScreenshotPoint(point: Point, frame: ScreenshotFrame, current: ViewState, now: number, opts: FrameOptions = DEFAULT_FRAME_OPTIONS): Point {
  const f = checkFreshness(frame, current, now, opts);
  if (!f.fresh) throw new AgentError('STALE_REF', f.message, true, { reason: f.reason });
  return imageToViewport(point, frame);
}
