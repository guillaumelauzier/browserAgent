/**
 * Image enlargement in the offscreen OCR document (#136): decodes the
 * screenshot with the browser, resizes the pixels with the same pure
 * `resizeRgba` the calibration test uses, and encodes a PNG. Runs only in that
 * document (it needs createImageBitmap and OffscreenCanvas); the image never
 * leaves it.
 */
import { resizeRgba } from './ocrPreprocess';

const toBytes = (dataUrl: string): Uint8Array => {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const toBase64 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

/** Enlarges a PNG/JPEG data URL by `k`; returns a PNG data URL. */
export async function canvasResize(image: string, k: number): Promise<string> {
  const mime = /^data:(image\/(?:png|jpeg));base64,/.exec(image)?.[1];
  if (!mime) throw new Error('OCR upscale needs a PNG or JPEG data URL.');
  const bitmap = await createImageBitmap(new Blob([toBytes(image) as BlobPart], { type: mime }));
  try {
    const src = new OffscreenCanvas(bitmap.width, bitmap.height);
    const g = src.getContext('2d', { willReadFrequently: true });
    if (!g) throw new Error('No 2D canvas for OCR upscale.');
    g.drawImage(bitmap, 0, 0);
    const pixels = g.getImageData(0, 0, bitmap.width, bitmap.height);
    const big = resizeRgba({ width: pixels.width, height: pixels.height, data: pixels.data }, k);
    const dst = new OffscreenCanvas(big.width, big.height);
    const h = dst.getContext('2d');
    if (!h) throw new Error('No 2D canvas for OCR upscale.');
    h.putImageData(new ImageData(big.data as Uint8ClampedArray<ArrayBuffer>, big.width, big.height), 0, 0);
    const blob = await dst.convertToBlob({ type: 'image/png' });
    return `data:image/png;base64,${toBase64(new Uint8Array(await blob.arrayBuffer()))}`;
  } finally {
    bitmap.close();
  }
}
