import { readImageSize } from './screenshotFrame';
import type { BrowserAction } from '../shared/types/actions';
import { AgentError, type ActionResult, type ErrorCode, type PageSnapshot } from '../shared/types/results';
import type { ImageAnnotator } from './annotate';
import { DEFAULT_MARK_LIMITS, planMarks, sameView, type MarkLimits } from './marks';
import { prepareScreenshotTransfer, type CaptureView, type CapturedShot, type Redactor, type TransferDecision, type TransferRefusalCode } from './screenshotBoundary';
import { checkEndpoint } from '../security/credentials';
import type { Settings } from '../shared/types/settings';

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
  /** When the screenshot was taken (ms). Coordinates read from it expire (#17 freshness). */
  capturedAt: number;
}

/**
 * The screenshot consent and redaction boundary (#15): given the raw capture,
 * returns the image that may leave the browser, or a refusal. In the
 * extension this is `prepareScreenshotTransfer` with the provider's origin.
 */
export type TransferGate = (shot: CapturedShot, view: CaptureView, elements: PageSnapshot['elements']) => Promise<TransferDecision>;

export interface PageVisualizerDeps {
  /** The browser controller: snapshot and screenshot go through its policy checks and audit. */
  executeAction: (action: BrowserAction) => Promise<ActionResult>;
  annotator: ImageAnnotator;
  limits?: MarkLimits;
  /** Consent-origin check and redaction of the raw capture before it is annotated (#15). */
  transfer?: TransferGate;
  now?: () => number;
}

const MAX_TRIES = 2;

const TRANSFER_ERRORS: Record<TransferRefusalCode, ErrorCode> = {
  NO_CONSENT: 'CONSENT_REQUIRED',
  CONSENT_ORIGIN_MISMATCH: 'CONSENT_REQUIRED',
  CONSENT_REVOKED: 'CONSENT_REQUIRED',
  NO_VISION_PROVIDER: 'PROVIDER_NOT_CONFIGURED',
  PAGE_NOT_ALLOWED: 'POLICY_BLOCKED',
  STALE_CAPTURE: 'INVALID_STATE',
  MALFORMED_CAPTURE: 'INVALID_STATE',
  REDACTION_FAILED: 'INVALID_STATE',
};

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
      const capturedAt = (this.d.now ?? Date.now)();
      const shot = await this.d.executeAction({ type: 'screenshot', format: 'png', ...(tabId !== undefined && { tabId }) });
      if (!shot.success) fail(shot, 'Could not take a screenshot');
      const after = await this.snapshot(tabId);
      const dataUrl = (shot.result as { dataUrl?: string } | undefined)?.dataUrl;
      if (!dataUrl) throw new AgentError('INTERNAL', 'The screenshot was empty.');
      if (!sameView(before, after)) continue;
      let image = dataUrl;
      if (this.d.transfer) {
        const size = readImageSize(dataUrl);
        if (!size) throw new AgentError('INTERNAL', 'The screenshot is not a readable image.');
        const decision = await this.d.transfer(
          { dataUrl, tabId: tabId ?? -1, url: after.url, capturedAt, imageWidth: size.width, imageHeight: size.height },
          { tabId: tabId ?? -1, url: after.url, width: after.viewport.width, height: after.viewport.height },
          after.elements,
        );
        if (!decision.ok) throw new AgentError(TRANSFER_ERRORS[decision.code], `No screenshot was sent. ${decision.reason}`, false, { reason: decision.code });
        image = decision.dataUrl;
      }
      // sameView guarantees both snapshots list the same sensitive fields at the same places.
      const res = await this.d.annotator.annotate(image, (size) => planMarks(after, size, this.d.limits ?? DEFAULT_MARK_LIMITS));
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
        capturedAt,
      };
    }
    throw new AgentError('INVALID_STATE', `No screenshot was sent. ${reason}`, true);
  }
}

/**
 * The extension's transfer gate: `prepareScreenshotTransfer` (#15) for the
 * configured provider's origin, with the current privacy and domain settings.
 */
export function providerTransferGate(d: {
  provider: () => Promise<{ baseUrl: string; supportsVision: boolean }>;
  settings: () => Promise<Settings>;
  redactor: Redactor;
  now?: () => number;
}): TransferGate {
  return async (shot, view, elements) => {
    const c = await d.provider();
    const endpoint = c.baseUrl ? checkEndpoint(c.baseUrl) : undefined;
    const origin = endpoint && 'origin' in endpoint ? endpoint.origin : undefined;
    return prepareScreenshotTransfer(
      { shot, view, elements, provider: { origin, supportsVision: c.supportsVision }, domainPolicy: (await d.settings()).domainPolicy, privacy: async () => (await d.settings()).privacy, now: (d.now ?? Date.now)() },
      d.redactor,
    );
  };
}
