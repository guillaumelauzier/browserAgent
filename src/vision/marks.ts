import type { BoundingBox, PageSnapshot } from '../shared/types/results';

/** A labelled box drawn on the screenshot; `ref` is the snapshot ref the model acts on. */
export interface Mark {
  ref: string;
  box: BoundingBox;
}

/** Where to draw on an image, in image pixels after resizing. */
export interface MarkPlan {
  /** Output size (the screenshot scaled to fit the limits). */
  width: number;
  height: number;
  marks: Mark[];
  /** Filled black: sensitive fields, and frames whose content was not read. */
  masks: BoundingBox[];
  maskedFields: number;
  maskedFrames: number;
}

export interface MarkLimits {
  maxWidth: number;
  maxHeight: number;
  maxMarks: number;
}

export const DEFAULT_MARK_LIMITS: MarkLimits = { maxWidth: 1280, maxHeight: 1600, maxMarks: 120 };

/** Mask padding in CSS pixels, so focus rings and borders around a field are covered too. */
const MASK_PAD = 4;

export type PlanResult = { ok: true; plan: MarkPlan } | { ok: false; reason: string };

function clipBox(b: BoundingBox, w: number, h: number): BoundingBox | undefined {
  const x1 = Math.max(0, b.x);
  const y1 = Math.max(0, b.y);
  const x2 = Math.min(w, b.x + b.width);
  const y2 = Math.min(h, b.y + b.height);
  return x2 > x1 && y2 > y1 ? { x: x1, y: y1, width: x2 - x1, height: y2 - y1 } : undefined;
}

/**
 * Plans the set-of-marks overlay for a viewport screenshot. Boxes come from
 * the DOM snapshot (CSS pixels, viewport-relative); the screenshot is in
 * device pixels. Fails closed: without the list of sensitive fields, or if
 * the screenshot does not match the viewport, nothing is planned (and so
 * nothing is sent).
 */
export function planMarks(snap: PageSnapshot, image: { width: number; height: number }, limits: MarkLimits = DEFAULT_MARK_LIMITS): PlanResult {
  const vw = snap.viewport.width;
  const vh = snap.viewport.height;
  if (!snap.sensitive) return { ok: false, reason: 'The page did not report its sensitive fields, so no screenshot is sent.' };
  if (vw <= 0 || vh <= 0 || image.width <= 0 || image.height <= 0) return { ok: false, reason: 'The page has no visible area.' };
  const sx = image.width / vw;
  const sy = image.height / vh;
  // The capture must be the viewport at one device pixel ratio (allow rounding and scrollbars).
  if (Math.abs(sx - sy) / Math.max(sx, sy) > 0.05) return { ok: false, reason: 'The screenshot does not match the page viewport (the window may have been resized).' };

  const fit = Math.min(1, limits.maxWidth / image.width, limits.maxHeight / image.height);
  const width = Math.max(1, Math.round(image.width * fit));
  const height = Math.max(1, Math.round(image.height * fit));
  const k = (width / vw + height / vh) / 2; // CSS px → output px
  const scale = (b: BoundingBox): BoundingBox => ({ x: Math.round(b.x * k), y: Math.round(b.y * k), width: Math.round(b.width * k), height: Math.round(b.height * k) });

  const masks: BoundingBox[] = [];
  for (const s of snap.sensitive) {
    const c = clipBox({ x: s.box.x - MASK_PAD, y: s.box.y - MASK_PAD, width: s.box.width + 2 * MASK_PAD, height: s.box.height + 2 * MASK_PAD }, vw, vh);
    if (c) masks.push(scale(c));
  }
  const maskedFields = masks.length;
  // A frame whose content was not read (no access, blocked, skipped, failed)
  // may hold payment or sign-in forms whose fields were not listed: hide it
  // whole, same-origin or not. Read frames' sensitive fields are in the list.
  for (const f of snap.frames) {
    if (f.access === 'read') continue;
    const c = clipBox(f.box, vw, vh);
    if (c) masks.push(scale(c));
  }

  const marks: Mark[] = [];
  for (const e of snap.elements) {
    if (marks.length >= limits.maxMarks) break;
    if (!e.visible || !e.inViewport || e.sensitiveField) continue;
    const c = clipBox(e.box, vw, vh);
    if (c && c.width >= 2 && c.height >= 2) marks.push({ ref: e.ref, box: scale(c) });
  }
  return { ok: true, plan: { width, height, marks, masks, maskedFields, maskedFrames: masks.length - maskedFields } };
}

/** Whether two snapshots show the same document at the same scroll position and size. */
export function sameView(a: PageSnapshot, b: PageSnapshot): boolean {
  return (
    a.documentId === b.documentId &&
    a.url === b.url &&
    a.viewport.scrollX === b.viewport.scrollX &&
    a.viewport.scrollY === b.viewport.scrollY &&
    a.viewport.width === b.viewport.width &&
    a.viewport.height === b.viewport.height &&
    JSON.stringify(a.sensitive ?? null) === JSON.stringify(b.sensitive ?? null) &&
    // Frames: same documents read, at the same places (masks depend on both).
    JSON.stringify(frameView(a)) === JSON.stringify(frameView(b))
  );
}

function frameView(s: PageSnapshot) {
  return s.frames.map((f) => [f.ref ?? f.src, f.access ?? '', f.url ?? '', f.box.x, f.box.y, f.box.width, f.box.height]);
}
