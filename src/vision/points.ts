/**
 * Pure helpers for point actions (phase 4.2): which part of a viewport
 * screenshot to crop around a point, and whether two samples of that region
 * differ. No canvas or chrome APIs, so they are unit-testable.
 */
export interface Point { x: number; y: number }
export interface ViewSize { width: number; height: number }
export interface Rect { x: number; y: number; width: number; height: number }

/** A size×size (CSS px) square centred on the point, moved inside the viewport. */
export function cropAround(point: Point, view: ViewSize, size: { width: number; height: number }): Rect {
  const width = Math.min(size.width, view.width);
  const height = Math.min(size.height, view.height);
  const x = Math.min(Math.max(0, Math.round(point.x - width / 2)), Math.max(0, view.width - width));
  const y = Math.min(Math.max(0, Math.round(point.y - height / 2)), Math.max(0, view.height - height));
  return { x, y, width, height };
}

/** Converts a point on an image of size `image` to CSS pixels of a viewport of size `view`. */
export function imageToViewport(point: Point, image: ViewSize, view: ViewSize): Point {
  return { x: Math.round((point.x * view.width) / image.width), y: Math.round((point.y * view.height) / image.height) };
}

export interface RegionSample {
  width: number;
  height: number;
  /** RGBA, as from getImageData. */
  data: Uint8ClampedArray;
}

export interface DiffOptions {
  /** Per-channel difference that counts a pixel as changed. */
  channelThreshold: number;
  /** Fraction of changed pixels that counts the region as changed. */
  minFraction: number;
}

export const DEFAULT_DIFF: DiffOptions = { channelThreshold: 24, minFraction: 0.02 };

export function regionDiff(a: RegionSample, b: RegionSample, opts: DiffOptions = DEFAULT_DIFF): { changed: boolean; fraction: number } {
  if (a.width !== b.width || a.height !== b.height || a.data.length !== b.data.length) return { changed: false, fraction: 0 };
  const pixels = a.width * a.height;
  if (!pixels) return { changed: false, fraction: 0 };
  let n = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    const d = Math.max(Math.abs(a.data[i]! - b.data[i]!), Math.abs(a.data[i + 1]! - b.data[i + 1]!), Math.abs(a.data[i + 2]! - b.data[i + 2]!));
    if (d > opts.channelThreshold) n++;
  }
  const fraction = n / pixels;
  return { changed: fraction >= opts.minFraction, fraction };
}

/** Whether a point (image px) falls inside any of the rectangles, with a margin. */
export function insideAny(point: Point, rects: readonly Rect[], margin = 0): boolean {
  return rects.some((r) => point.x >= r.x - margin && point.x < r.x + r.width + margin && point.y >= r.y - margin && point.y < r.y + r.height + margin);
}
