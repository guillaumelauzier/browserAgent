import type { MarkPlan, PlanResult } from './marks';
import type { Rect, Redactor } from './screenshotBoundary';

export type AnnotateResult = { ok: true; image: string; plan: MarkPlan } | { ok: false; reason: string };

/** Draws the plan onto the screenshot. The plan is made once the image size is known. */
export interface ImageAnnotator {
  annotate(dataUrl: string, makePlan: (size: { width: number; height: number }) => PlanResult): Promise<AnnotateResult>;
}

const COLORS = ['#d6336c', '#1c7ed6', '#2b8a3e', '#e8590c', '#7048e8', '#0c8599'];

async function toDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${blob.type};base64,${btoa(bin)}`;
}

/**
 * Renders in the service worker with OffscreenCanvas (no DOM, no page access).
 * Masks are painted after the screenshot is scaled and before any mark, and the
 * output is re-encoded, so masked pixels never reach the model.
 */
export class OffscreenAnnotator implements ImageAnnotator {
  constructor(private readonly quality = 0.8) {}

  async annotate(dataUrl: string, makePlan: (size: { width: number; height: number }) => PlanResult): Promise<AnnotateResult> {
    const blob = await (await fetch(dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    try {
      const planned = makePlan({ width: bitmap.width, height: bitmap.height });
      if (!planned.ok) return planned;
      const { plan } = planned;
      const canvas = new OffscreenCanvas(plan.width, plan.height);
      const g = canvas.getContext('2d');
      if (!g) return { ok: false, reason: 'Drawing is not available in this browser.' };
      g.drawImage(bitmap, 0, 0, plan.width, plan.height);

      g.fillStyle = '#000';
      for (const m of plan.masks) g.fillRect(m.x, m.y, m.width, m.height);

      g.font = 'bold 12px sans-serif';
      g.textBaseline = 'top';
      g.lineWidth = 2;
      plan.marks.forEach((m, i) => {
        const color = COLORS[i % COLORS.length]!;
        g.strokeStyle = color;
        g.strokeRect(m.box.x + 1, m.box.y + 1, Math.max(1, m.box.width - 2), Math.max(1, m.box.height - 2));
        const label = m.ref;
        const tw = Math.ceil(g.measureText(label).width) + 6;
        const th = 15;
        // Above the box when there is room, otherwise inside its top-left corner.
        const ly = m.box.y >= th ? m.box.y - th : m.box.y;
        const lx = Math.min(Math.max(0, m.box.x), Math.max(0, plan.width - tw));
        g.fillStyle = color;
        g.fillRect(lx, ly, tw, th);
        g.fillStyle = '#fff';
        g.fillText(label, lx + 3, ly + 2);
      });
      // Masks again on top, so no label can be drawn over a masked area and leave it readable at its edges.
      g.fillStyle = '#000';
      for (const m of plan.masks) g.fillRect(m.x, m.y, m.width, m.height);

      const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: this.quality });
      return { ok: true, image: await toDataUrl(out), plan };
    } finally {
      bitmap.close();
    }
  }
}

/**
 * The #15 `Redactor` for the extension: paints opaque boxes over image-pixel
 * rectangles of the raw capture with OffscreenCanvas (service worker, no page
 * access) and re-encodes it as PNG. It reports only the rectangles it painted.
 */
export class OffscreenRedactor implements Redactor {
  async redact(dataUrl: string, rects: readonly Rect[]): Promise<{ dataUrl: string; covered: Rect[] }> {
    const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const g = canvas.getContext('2d');
      if (!g) throw new Error('drawing is not available in this browser');
      g.drawImage(bitmap, 0, 0);
      g.fillStyle = '#000';
      const covered: Rect[] = [];
      for (const r of rects) {
        g.fillRect(r.x, r.y, r.width, r.height);
        covered.push({ ...r });
      }
      return { dataUrl: await toDataUrl(await canvas.convertToBlob({ type: 'image/png' })), covered };
    } finally {
      bitmap.close();
    }
  }
}
