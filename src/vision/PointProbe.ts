import type { TabInfo } from '../shared/types/results';
import type { ScreenshotPort } from '../browser/screenshots/ScreenshotController';
import { cropAround, type Point, type RegionSample, type ViewSize } from './points';

/**
 * Local-only pixel access for point clicks. Neither output is sent to a model:
 * the preview is shown to the user in the approval bar, the samples are
 * compared and discarded.
 */
export interface PointProbePort {
  /** A zoomed crop around the point with a crosshair, as a data URL. */
  preview(tab: TabInfo, point: Point, view: ViewSize): Promise<string>;
  /** A small, downscaled sample of the region around the point. */
  sample(tab: TabInfo, point: Point, view: ViewSize): Promise<RegionSample>;
}

const PREVIEW_CSS = { width: 220, height: 140 };
const PREVIEW_ZOOM = 2;
const SAMPLE_CSS = { width: 64, height: 64 };
const SAMPLE_PX = 32;

async function toDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${blob.type};base64,${btoa(bin)}`;
}

function context(canvas: OffscreenCanvas): OffscreenCanvasRenderingContext2D {
  const g = canvas.getContext('2d');
  if (!g) throw new Error('Drawing is not available in this browser.');
  return g;
}

export class PointProbe implements PointProbePort {
  constructor(private readonly screenshots: ScreenshotPort) {}

  private async grab(tab: TabInfo): Promise<ImageBitmap> {
    const shot = await this.screenshots.capture(tab, { format: 'png' });
    return createImageBitmap(await (await fetch(shot.dataUrl)).blob());
  }

  async preview(tab: TabInfo, point: Point, view: ViewSize): Promise<string> {
    const bitmap = await this.grab(tab);
    try {
      const k = bitmap.width / view.width; // device pixels per CSS pixel
      const r = cropAround(point, view, PREVIEW_CSS);
      const canvas = new OffscreenCanvas(r.width * PREVIEW_ZOOM, r.height * PREVIEW_ZOOM);
      const g = context(canvas);
      g.drawImage(bitmap, r.x * k, r.y * k, r.width * k, r.height * k, 0, 0, canvas.width, canvas.height);
      const cx = (point.x - r.x) * PREVIEW_ZOOM;
      const cy = (point.y - r.y) * PREVIEW_ZOOM;
      for (const [color, width] of [['#fff', 5], ['#e03131', 2]] as const) {
        g.strokeStyle = color;
        g.lineWidth = width;
        g.beginPath();
        g.arc(cx, cy, 12, 0, Math.PI * 2);
        g.moveTo(cx - 22, cy);
        g.lineTo(cx - 6, cy);
        g.moveTo(cx + 6, cy);
        g.lineTo(cx + 22, cy);
        g.moveTo(cx, cy - 22);
        g.lineTo(cx, cy - 6);
        g.moveTo(cx, cy + 6);
        g.lineTo(cx, cy + 22);
        g.stroke();
      }
      return toDataUrl(await canvas.convertToBlob({ type: 'image/png' }));
    } finally {
      bitmap.close();
    }
  }

  async sample(tab: TabInfo, point: Point, view: ViewSize): Promise<RegionSample> {
    const bitmap = await this.grab(tab);
    try {
      const k = bitmap.width / view.width;
      const r = cropAround(point, view, SAMPLE_CSS);
      const canvas = new OffscreenCanvas(SAMPLE_PX, SAMPLE_PX);
      const g = context(canvas);
      g.drawImage(bitmap, r.x * k, r.y * k, r.width * k, r.height * k, 0, 0, SAMPLE_PX, SAMPLE_PX);
      const img = g.getImageData(0, 0, SAMPLE_PX, SAMPLE_PX);
      return { width: img.width, height: img.height, data: img.data };
    } finally {
      bitmap.close();
    }
  }
}
