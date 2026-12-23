import { deflateSync, inflateSync } from 'node:zlib';
import type { Rect, RgbaImage, VisualPixels } from '../../../../src/qa/visual/types';

/** Just enough PNG for the tests: 8-bit RGB/RGBA, not interlaced (what Chromium writes). */
export function decodePng(dataUrl: string): RgbaImage {
  const b = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  const bpp = b[25] === 6 ? 4 : 3;
  if (b[24] !== 8 || (b[25] !== 6 && b[25] !== 2) || b[28] !== 0) throw new Error('unsupported PNG');
  const parts: Buffer[] = [];
  for (let p = 8; p < b.length; p += 12 + b.readUInt32BE(p)) if (b.toString('latin1', p + 4, p + 8) === 'IDAT') parts.push(b.subarray(p + 8, p + 8 + b.readUInt32BE(p)));
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * bpp;
  const data = new Uint8ClampedArray(width * height * 4);
  let prev: Uint8Array = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]!;
    const row = Uint8Array.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp]! : 0;
      const u = prev[i]!;
      const c = i >= bpp ? prev[i - bpp]! : 0;
      const e = a + u - c;
      const paeth = Math.abs(e - a) <= Math.abs(e - u) && Math.abs(e - a) <= Math.abs(e - c) ? a : Math.abs(e - u) <= Math.abs(e - c) ? u : c;
      row[i] = row[i]! + [0, a, u, (a + u) >> 1, paeth][f]!;
    }
    for (let x = 0; x < width; x++) data.set([row[x * bpp]!, row[x * bpp + 1]!, row[x * bpp + 2]!, bpp === 4 ? row[x * bpp + 3]! : 255], (y * width + x) * 4);
    prev = row;
  }
  return { width, height, data };
}

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function chunk(type: string, body: Buffer): Buffer {
  const t = Buffer.concat([Buffer.from(type, 'latin1'), body]);
  let c = 0xffffffff;
  for (const x of t) c = CRC[(c ^ x) & 255]! ^ (c >>> 8);
  const out = Buffer.alloc(t.length + 8);
  out.writeUInt32BE(body.length, 0);
  t.copy(out, 4);
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0, t.length + 4);
  return out;
}

export function encodePng(img: RgbaImage): string {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(img.width, 0);
  head.writeUInt32BE(img.height, 4);
  head.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc((img.width * 4 + 1) * img.height);
  for (let y = 0; y < img.height; y++) raw.set(img.data.subarray(y * img.width * 4, (y + 1) * img.width * 4), y * (img.width * 4 + 1) + 1);
  return `data:image/png;base64,${Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]).toString('base64')}`;
}

export function fill(img: RgbaImage, r: Rect, rgb: [number, number, number]): void {
  for (let y = r.y; y < r.y + r.height; y++) for (let x = r.x; x < r.x + r.width; x++) img.data.set([...rgb, 255], (y * img.width + x) * 4);
}

/** Pixel work in Node, with the behaviour of the extension's OffscreenCanvas version. */
export const nodePixels: VisualPixels = {
  redactor: {
    async redact(dataUrl, rects) {
      const img = decodePng(dataUrl);
      for (const r of rects) fill(img, r, [0, 0, 0]);
      return { dataUrl: encodePng(img), covered: rects.map((r) => ({ ...r })) };
    },
  },
  decode: async (dataUrl) => decodePng(dataUrl),
};
