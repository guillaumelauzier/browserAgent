/**
 * Screenshot with everything private painted over before the pixels go
 * anywhere. It refuses rather than guesses: when a mask cannot be placed, when
 * the page moved during the capture, or when a painted area is not fully black.
 */
import { deriveScale, readImageSize } from '../../vision/screenshotFrame';
import { planRedaction, uncovered, type SensitiveRegion } from '../../vision/screenshotBoundary';
import type { MaskRegion, PageMeasure, Rect, RgbaImage, VisualBrowserPort, VisualPixels } from './types';

export interface RedactedShot {
  dataUrl: string;
  pixels: RgbaImage;
  digest: string;
  scale: number;
  masks: MaskRegion[];
  /** Painted areas in image pixels. */
  painted: Rect[];
  maskedShare: number;
}

export type ShotResult = { ok: true; shot: RedactedShot } | { ok: false; reason: string };

const maskPlace = (m: PageMeasure) => JSON.stringify([m.documentId, m.viewport, m.scroll.x, m.scroll.y, m.masks.filter((x) => x.kind !== 'dynamic').map((x) => JSON.stringify([x.kind, x.selector, x.rect])).sort()]);

/** Content digest of the picture, independent of how the PNG was compressed. */
export async function digestOf(img: RgbaImage): Promise<string> {
  const head = new TextEncoder().encode(`${img.width}x${img.height}:`);
  const bytes = new Uint8Array(head.length + img.data.length);
  bytes.set(head);
  bytes.set(img.data, head.length);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Pixels inside the areas, and how many of them are not black. */
function inspect(img: RgbaImage, areas: readonly Rect[]): { covered: number; open: number } {
  const seen = new Uint8Array(img.width * img.height);
  let covered = 0;
  let open = 0;
  for (const a of areas) {
    for (let y = a.y; y < a.y + a.height; y++) {
      for (let x = a.x; x < a.x + a.width; x++) {
        const p = y * img.width + x;
        if (seen[p]) continue;
        seen[p] = 1;
        covered++;
        if (img.data[p * 4] || img.data[p * 4 + 1] || img.data[p * 4 + 2] || img.data[p * 4 + 3] !== 255) open++;
      }
    }
  }
  return { covered, open };
}

/** `measured` is the measurement the results came from; the page is measured again after the capture to prove nothing moved. */
export async function captureRedacted(port: VisualBrowserPort, px: VisualPixels, measured: PageMeasure, remeasure: () => Promise<PageMeasure>): Promise<ShotResult> {
  const refuse = (reason: string): ShotResult => ({ ok: false, reason });
  if (measured.maskProblems.length) return refuse(`No picture was taken, because a private area cannot be hidden reliably: ${measured.maskProblems[0]}`);
  let before = measured;
  let raw: string | undefined;
  let after: PageMeasure | undefined;
  for (let tries = 0; tries < 2; tries++) {
    raw = await port.capture!();
    after = await remeasure();
    if (after.maskProblems.length) return refuse(`No picture was kept, because a private area cannot be hidden reliably: ${after.maskProblems[0]}`);
    if (maskPlace(before) === maskPlace(after)) break;
    before = after;
    raw = undefined;
  }
  if (!raw || !after) return refuse('No picture was kept, because the page kept moving while it was taken and a mask could be in the wrong place.');
  if (after.documentId !== measured.documentId) return refuse('No picture was kept, because the page changed while it was checked.');
  const size = readImageSize(raw);
  if (!size) return refuse('The browser returned no readable picture.');
  const scale = deriveScale(size, { width: after.viewport.width, height: after.viewport.height, devicePixelRatio: after.viewport.dpr });
  if (!scale.ok) return refuse(`No picture was kept: ${scale.reason}`);

  // Both measurements count: a region that changed only in one of them is still changing.
  const maskKey = (m: MaskRegion) => JSON.stringify([m.kind, m.selector, m.rect]);
  const known = new Set(after.masks.map(maskKey));
  const masks = [...after.masks, ...before.masks.filter((b) => !known.has(maskKey(b)))];
  const planned: SensitiveRegion[] = masks.flatMap((m) => planRedaction({ imageWidth: size.width, imageHeight: size.height }, after.viewport, [], [m.rect]));
  let dataUrl = raw;
  if (planned.length) {
    const out = await px.redactor.redact(raw, planned.map((p) => p.rect)).catch(() => undefined);
    if (!out || uncovered(planned, out.covered).length) return refuse('No picture was kept, because the private areas could not be painted over.');
    dataUrl = out.dataUrl;
  }
  const pixels = await px.decode(dataUrl);
  if (pixels.width !== size.width || pixels.height !== size.height) return refuse('No picture was kept, because hiding the private areas changed its size.');
  const painted = planned.map((p) => p.rect);
  const { covered, open } = inspect(pixels, painted);
  if (open) return refuse('No picture was kept, because a private area was still visible after painting over it.');
  return { ok: true, shot: { dataUrl, pixels, digest: await digestOf(pixels), scale: scale.scale, masks, painted, maskedShare: covered / (size.width * size.height) } };
}
