import type { BrowserAction } from '../shared/types/actions';
import { AgentError, type ActionResult, type PageSnapshot } from '../shared/types/results';
import type { ImageAnnotator } from './annotate';
import { DEFAULT_MARK_LIMITS, planMarks, sameView, type MarkLimits } from './marks';

/** An annotated, masked viewport screenshot ready to send to a vision model. */
export interface PageLook {
  /** JPEG data URL. */
  image: string;
  width: number;
  height: number;
  url: string;
  /** Refs drawn on the image, in drawing order. */
  refs: string[];
  maskedFields: number;
  maskedFrames: number;
  /** Blacked-out areas, in image pixels. Point clicks inside them are refused. */
  masks: { x: number; y: number; width: number; height: number }[];
  /** The view the image shows; a point click is refused if the page no longer matches it. */
  view: { documentId: string; width: number; height: number; scrollX: number; scrollY: number };
}

export interface PageVisualizerDeps {
  /** The browser controller: snapshot and screenshot go through its policy checks and audit. */
  executeAction: (action: BrowserAction) => Promise<ActionResult>;
  annotator: ImageAnnotator;
  limits?: MarkLimits;
}

const MAX_TRIES = 2;

function fail(r: ActionResult, what: string): never {
  throw new AgentError((r.error?.code as AgentError['code']) ?? 'INTERNAL', `${what}: ${r.error?.message ?? 'failed'}`, r.error?.retryable ?? false);
}

/**
 * Takes a set-of-marks screenshot of the working tab's viewport:
 * snapshot → capture → snapshot again. If the page changed between the two
 * snapshots (navigation, scrolling, a field moving), the masks could be in the
 * wrong place, so it tries once more and otherwise sends nothing.
 */
export class PageVisualizer {
  constructor(private readonly d: PageVisualizerDeps) {}

  private async snapshot(tabId: number | undefined): Promise<PageSnapshot> {
    const r = await this.d.executeAction({ type: 'snapshot', viewportOnly: true, maxElements: 300, ...(tabId !== undefined && { tabId }) });
    if (!r.success) fail(r, 'Could not read the page');
    return r.result as PageSnapshot;
  }

  async look(tabId?: number): Promise<PageLook> {
    let reason = 'The page kept changing while the screenshot was taken.';
    for (let i = 0; i < MAX_TRIES; i++) {
      const before = await this.snapshot(tabId);
      const shot = await this.d.executeAction({ type: 'screenshot', format: 'png', ...(tabId !== undefined && { tabId }) });
      if (!shot.success) fail(shot, 'Could not take a screenshot');
      const after = await this.snapshot(tabId);
      const dataUrl = (shot.result as { dataUrl?: string } | undefined)?.dataUrl;
      if (!dataUrl) throw new AgentError('INTERNAL', 'The screenshot was empty.');
      if (!sameView(before, after)) continue;
      // sameView guarantees both snapshots list the same sensitive fields at the same places.
      const res = await this.d.annotator.annotate(dataUrl, (size) => planMarks(after, size, this.d.limits ?? DEFAULT_MARK_LIMITS));
      if (!res.ok) {
        reason = res.reason;
        break;
      }
      return {
        image: res.image,
        width: res.plan.width,
        height: res.plan.height,
        url: after.url,
        refs: res.plan.marks.map((m) => m.ref),
        maskedFields: res.plan.maskedFields,
        maskedFrames: res.plan.maskedFrames,
        masks: res.plan.masks.map((m) => ({ ...m })),
        view: {
          documentId: after.documentId,
          width: after.viewport.width,
          height: after.viewport.height,
          scrollX: Math.round(after.viewport.scrollX),
          scrollY: Math.round(after.viewport.scrollY),
        },
      };
    }
    throw new AgentError('INVALID_STATE', `No screenshot was sent. ${reason}`, true);
  }
}
