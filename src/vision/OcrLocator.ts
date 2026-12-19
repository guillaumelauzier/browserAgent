/**
 * Finds text on the working tab's screen with the local OCR engine (#3).
 *
 * 1. The same viewport capture as look_at_page (`captureViewport`: snapshot →
 *    capture → snapshot of the same view; one retry).
 * 2. Pages the domain policy blocks, and manual-only sites, are not read.
 * 3. Sensitive fields (password, one-time code, payment, contact) and
 *    embedded frames the agent cannot read are blacked out on this device
 *    first (`planRedaction` + the #15 redactor), so OCR never reads them.
 * 4. The local engine reads the redacted image; its untrusted output is
 *    validated against the capture (`validateOcrResult`).
 * 5. Tokens matching the query become OCR candidates for
 *    `resolveVisualTarget`, with the capture identity and frame (#17) the
 *    resolver revalidates against the page.
 *
 * The image never leaves the browser and is not kept: only boxes and
 * confidences of matching tokens are returned. Consent is the caller's to
 * check (local OCR consent, read at request time); this class only reads.
 */
import { AgentError, type ActionResult, type PageSnapshot } from '../shared/types/results';
import type { BrowserAction } from '../shared/types/actions';
import type { DomainPolicySettings } from '../shared/types/settings';
import { checkDomain, isManualOnlyDomain } from '../security/policy/SecurityPolicy';
import { captureViewport } from './PageVisualizer';
import { planRedaction, uncovered, type Redactor } from './screenshotBoundary';
import { createFrame, type ScreenshotFrame } from './screenshotFrame';
import { validateOcrResult, type CaptureIdentity, type OcrEngineInfo, type VisualCandidate } from './ocr';
import { LOCAL_VALIDATION_LIMITS, localOcrCandidates } from './localOcr';
import type { OcrProvider } from './types';

export interface OcrLocation {
  capture: CaptureIdentity;
  frame: ScreenshotFrame;
  /** OCR candidates for the query (normalised boxes, untrusted labels). */
  candidates: VisualCandidate[];
  engine: OcrEngineInfo;
  /** Tokens the engine read (after validation), for the log; their text is not kept. */
  tokens: number;
  /** Sensitive areas blacked out before OCR. */
  redacted: number;
}

export interface OcrLocatorDeps {
  executeAction: (action: BrowserAction) => Promise<ActionResult>;
  engine: OcrProvider;
  redactor: Redactor;
  domainPolicy: () => Promise<DomainPolicySettings>;
  now?: () => number;
}

const MAX_TRIES = 2;

export class OcrLocator {
  constructor(private readonly d: OcrLocatorDeps) {}

  async locate(tabId: number | undefined, query: string, signal?: AbortSignal): Promise<OcrLocation> {
    if (!this.d.engine.engine.local) throw new AgentError('POLICY_BLOCKED', 'Only a local OCR engine may read screenshots.', false);
    for (let i = 0; i < MAX_TRIES; i++) {
      if (signal?.aborted) throw new AgentError('INVALID_STATE', 'OCR was cancelled.', false, { reason: 'cancelled' });
      const cap = await captureViewport(this.d.executeAction, tabId, this.d.now);
      if (!cap) continue;
      return this.read(cap.snapshot, cap.dataUrl, cap.capturedAt, tabId ?? -1, query, signal);
    }
    throw new AgentError('INVALID_STATE', 'The page kept changing while the screenshot for OCR was taken.', true);
  }

  private async read(snap: PageSnapshot, dataUrl: string, capturedAt: number, tabId: number, query: string, signal?: AbortSignal): Promise<OcrLocation> {
    const domain = checkDomain(snap.url, await this.d.domainPolicy());
    if (!domain.allowed) throw new AgentError('POLICY_BLOCKED', domain.reason, false);
    if (isManualOnlyDomain(snap.url)) throw new AgentError('POLICY_BLOCKED', 'Manual-only sites are not read with OCR.', false);
    if (!snap.sensitive) throw new AgentError('INVALID_STATE', 'The page did not report its sensitive fields, so it is not read with OCR.', false);

    const frame = createFrame({ dataUrl, capturedAt }, { tabId, url: snap.url, documentId: snap.documentId, width: snap.viewport.width, height: snap.viewport.height, scrollX: snap.viewport.scrollX, scrollY: snap.viewport.scrollY });
    const capture: CaptureIdentity = { captureId: `ocr:${snap.documentId}@${capturedAt}`, tabId, url: snap.url, documentId: snap.documentId, capturedAt, imageWidth: frame.image.width, imageHeight: frame.image.height };

    // Black out what screenshots never show, before the engine sees the image.
    const unread = snap.frames.filter((f) => f.access !== 'read').map((f) => f.box);
    const planned = planRedaction({ imageWidth: capture.imageWidth, imageHeight: capture.imageHeight }, { width: snap.viewport.width, height: snap.viewport.height }, snap.elements, unread);
    let image = dataUrl;
    if (planned.length) {
      const out = await this.d.redactor.redact(dataUrl, planned.map((p) => p.rect)).catch((e: unknown) => {
        throw new AgentError('INVALID_STATE', `Sensitive areas could not be hidden before OCR (${e instanceof Error ? e.message : String(e)}).`, false);
      });
      if (uncovered(planned, out.covered ?? []).length || !out.dataUrl || out.dataUrl === dataUrl) throw new AgentError('INVALID_STATE', 'Sensitive areas could not be hidden before OCR.', false);
      image = out.dataUrl;
    }

    const raw = await this.d.engine.recognize({ dataUrl: image, width: capture.imageWidth, height: capture.imageHeight, devicePixelRatio: frame.scale, url: snap.url }, capture, signal);
    const v = validateOcrResult(raw, capture, LOCAL_VALIDATION_LIMITS);
    if (!v.ok) throw new AgentError('INTERNAL', v.error, false);
    if (!v.result.engine.local) throw new AgentError('POLICY_BLOCKED', 'Only a local OCR engine may read screenshots.', false);
    return { capture, frame, candidates: localOcrCandidates(v.result, query), engine: v.result.engine, tokens: v.result.tokens.length, redacted: planned.length };
  }
}
