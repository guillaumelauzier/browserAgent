/**
 * Pixel comparison grouped into regions. Pure. Two pixels count as different
 * when their perceived colour differs clearly and neither is an edge smoothed
 * differently by the renderer (the brightness-slope test used by common
 * image-diff tools). Isolated pixels are counted as noise, never as a region.
 */
import type { Rect, RgbaImage } from './types';

export interface DiffOptions {
  /** 0–1; larger ignores more. */
  threshold?: number;
  /** Smallest number of changed pixels that makes a region (at 100% scale). */
  minPixels?: number;
  /** Image pixels per CSS pixel. */
  scale?: number;
  /** Image-pixel areas left out. */
  masks?: readonly Rect[];
}

export interface DiffRegion {
  /** Image pixels. */
  rect: Rect;
  pixels: number;
}

export interface DiffResult {
  regions: DiffRegion[];
  /** Changed pixels too scattered to mean anything. */
  noise: number;
  changed: number;
}

/** Changed pixels closer than this (image pixels at 100%) belong to one region. */
const CELL = 8;

/** Squared colour distance in YIQ; alpha is ignored because captures are opaque. Sign: brighter or darker. */
function delta(a: Uint8ClampedArray, b: Uint8ClampedArray, i: number, j: number): number {
  const dr = a[i]! - b[j]!;
  const dg = a[i + 1]! - b[j + 1]!;
  const db = a[i + 2]! - b[j + 2]!;
  if (!dr && !dg && !db) return 0;
  const y = dr * 0.29889531 + dg * 0.58662247 + db * 0.11448223;
  const u = dr * 0.59597799 - dg * 0.2741761 - db * 0.32180189;
  const v = dr * 0.21147017 - dg * 0.52261711 + db * 0.31114694;
  const d = 0.5053 * y * y + 0.299 * u * u + 0.1957 * v * v;
  return y > 0 ? -d : d;
}

const brightness = (a: Uint8ClampedArray, i: number, j: number) => (a[i]! - a[j]!) * 0.29889531 + (a[i + 1]! - a[j + 1]!) * 0.58662247 + (a[i + 2]! - a[j + 2]!) * 0.11448223;

function sameNeighbours(img: RgbaImage, x: number, y: number): boolean {
  const { width: w, height: h, data: d } = img;
  const p = (y * w + x) * 4;
  let same = x === 0 || y === 0 || x === w - 1 || y === h - 1 ? 1 : 0;
  for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++) {
    for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) {
      if (nx === x && ny === y) continue;
      const q = (ny * w + nx) * 4;
      if (d[p] === d[q] && d[p + 1] === d[q + 1] && d[p + 2] === d[q + 2] && ++same > 2) return true;
    }
  }
  return false;
}

/** An edge pixel between a darker and a brighter flat area. */
function smoothed(img: RgbaImage, other: RgbaImage, x: number, y: number): boolean {
  const { width: w, height: h, data: d } = img;
  const p = (y * w + x) * 4;
  let equal = x === 0 || y === 0 || x === w - 1 || y === h - 1 ? 1 : 0;
  let [min, max, minX, minY, maxX, maxY] = [0, 0, 0, 0, 0, 0];
  for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++) {
    for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) {
      if (nx === x && ny === y) continue;
      const b = brightness(d, p, (ny * w + nx) * 4);
      if (b === 0) { if (++equal > 2) return false; }
      else if (b < min) [min, minX, minY] = [b, nx, ny];
      else if (b > max) [max, maxX, maxY] = [b, nx, ny];
    }
  }
  if (min === 0 || max === 0) return false;
  return (sameNeighbours(img, minX, minY) && sameNeighbours(other, minX, minY)) || (sameNeighbours(img, maxX, maxY) && sameNeighbours(other, maxX, maxY));
}

export function compareImages(before: RgbaImage, after: RgbaImage, opts: DiffOptions = {}): DiffResult {
  const { width: w, height: h } = before;
  if (w !== after.width || h !== after.height) throw new RangeError('Images of different sizes cannot be compared.');
  const scale = Math.max(1, opts.scale ?? 1);
  const limit = 35215 * (opts.threshold ?? 0.1) ** 2;
  const minPixels = (opts.minPixels ?? 6) * scale * scale;
  const cell = Math.round(CELL * scale);
  const cols = Math.ceil(w / cell);
  const rows = Math.ceil(h / cell);
  const skip = new Uint8Array(w * h);
  for (const m of opts.masks ?? []) {
    const x0 = Math.max(0, Math.floor(m.x));
    const x1 = Math.min(w, Math.ceil(m.x + m.width));
    for (let y = Math.max(0, Math.floor(m.y)); y < Math.min(h, Math.ceil(m.y + m.height)); y++) if (x1 > x0) skip.fill(1, y * w + x0, y * w + x1);
  }
  const cells = new Map<number, { n: number; x0: number; y0: number; x1: number; y1: number }>();
  const differs = new Uint8Array(w * h);
  let changed = 0;
  let noise = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (skip[p] || Math.abs(delta(before.data, after.data, p * 4, p * 4)) <= limit) continue;
      if (smoothed(before, after, x, y) || smoothed(after, before, x, y)) continue;
      changed++;
      differs[p] = 1;
    }
  }
  const alone = (x: number, y: number) => {
    for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++) {
      for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) if ((nx !== x || ny !== y) && differs[ny * w + nx]) return false;
    }
    return true;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!differs[y * w + x]) continue;
      if (alone(x, y)) { noise++; continue; }
      const k = Math.floor(y / cell) * cols + Math.floor(x / cell);
      const c = cells.get(k);
      if (!c) cells.set(k, { n: 1, x0: x, y0: y, x1: x, y1: y });
      else { c.n++; c.x0 = Math.min(c.x0, x); c.y0 = Math.min(c.y0, y); c.x1 = Math.max(c.x1, x); c.y1 = Math.max(c.y1, y); }
    }
  }
  const regions: DiffRegion[] = [];
  const left = new Set(cells.keys());
  for (const start of cells.keys()) {
    if (!left.delete(start)) continue;
    const stack = [start];
    const box = { n: 0, x0: w, y0: h, x1: 0, y1: 0 };
    while (stack.length) {
      const k = stack.pop()!;
      const c = cells.get(k)!;
      box.n += c.n;
      box.x0 = Math.min(box.x0, c.x0); box.y0 = Math.min(box.y0, c.y0); box.x1 = Math.max(box.x1, c.x1); box.y1 = Math.max(box.y1, c.y1);
      const cx = k % cols;
      const cy = Math.floor(k / cols);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (cx + dx < 0 || cx + dx >= cols || cy + dy < 0 || cy + dy >= rows) continue;
          const q = (cy + dy) * cols + cx + dx;
          if (left.delete(q)) stack.push(q);
        }
      }
    }
    if (box.n < minPixels) noise += box.n;
    else regions.push({ rect: { x: box.x0, y: box.y0, width: box.x1 - box.x0 + 1, height: box.y1 - box.y0 + 1 }, pixels: box.n });
  }
  regions.sort((a, b) => b.pixels - a.pixels);
  return { regions, noise, changed };
}

/** The elements a region (same coordinates as the rects) belongs to: the smallest that share at least `part` of the smaller of both. */
export function elementsAt<T extends { rect: Rect }>(region: Rect, elements: readonly T[], max = 3, part = 0.5): T[] {
  const area = (r: Rect) => r.width * r.height;
  const shared = (r: Rect) => Math.max(0, Math.min(r.x + r.width, region.x + region.width) - Math.max(r.x, region.x)) * Math.max(0, Math.min(r.y + r.height, region.y + region.height) - Math.max(r.y, region.y));
  return elements
    .filter((e) => area(e.rect) > 0 && shared(e.rect) >= Math.min(area(region), area(e.rect)) * part)
    .sort((a, b) => area(a.rect) - area(b.rect))
    .slice(0, max);
}
