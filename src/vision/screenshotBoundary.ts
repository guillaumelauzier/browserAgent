/**
 * Screenshot consent and redaction boundary (#15).
 *
 * Capturing a screenshot and sending it to a model provider are separate
 * decisions. Capture is a local page read, governed by the action policy
 * (domain rules, manual-only sites, Chrome's capture permission). Transfer
 * needs its own consent, given for the provider origin the image would go to,
 * and happens only after every sensitive region has been redacted and the
 * redaction has been confirmed. Every failure — no consent, consent for
 * another origin, consent revoked while preparing, a page the agent may not
 * read, a stale capture, a redactor that fails or misses a region — returns a
 * refusal and no image. Pure functions; the pixel work is behind `Redactor`.
 */
import type { ResolvedElement } from '../shared/types/results';
import type { DomainPolicySettings, PrivacySettings } from '../shared/types/settings';
import { checkDomain, isManualOnlyDomain } from '../security/policy/SecurityPolicy';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A screenshot as captured, before any transfer decision. */
export interface CapturedShot {
  dataUrl: string;
  tabId: number;
  url: string;
  capturedAt: number;
  /** Image size in device pixels. */
  imageWidth: number;
  imageHeight: number;
}

/** The page view the screenshot shows (CSS pixels). */
export interface CaptureView {
  tabId: number;
  url: string;
  width: number;
  height: number;
}

/** Paints opaque boxes over image-pixel rectangles and reports what it covered. */
export interface Redactor {
  redact(dataUrl: string, rects: readonly Rect[]): Promise<{ dataUrl: string; covered: Rect[] }>;
}

export type SensitiveRegionKind = 'password' | 'otp' | 'payment' | 'contact' | 'extra';

export interface SensitiveRegion {
  kind: SensitiveRegionKind;
  /** Image pixels, padded and clamped to the image. */
  rect: Rect;
}

export type TransferRefusalCode =
  | 'NO_CONSENT'
  | 'CONSENT_ORIGIN_MISMATCH'
  | 'CONSENT_REVOKED'
  | 'NO_VISION_PROVIDER'
  | 'PAGE_NOT_ALLOWED'
  | 'STALE_CAPTURE'
  | 'MALFORMED_CAPTURE'
  | 'REDACTION_FAILED';

export type TransferDecision =
  | { ok: true; dataUrl: string; origin: string; redacted: SensitiveRegion[] }
  | { ok: false; code: TransferRefusalCode; reason: string };

export interface TransferRequest {
  shot: CapturedShot;
  view: CaptureView;
  /** Elements visible in the capture (from the snapshot taken with it). */
  elements: readonly ResolvedElement[];
  /** Extra regions to hide, in CSS pixels (e.g. a user selection). */
  extraRegions?: readonly Rect[];
  provider: { origin: string | undefined; supportsVision: boolean };
  domainPolicy: DomainPolicySettings;
  /** Reads the current privacy settings: asked before and after redaction, so revocation in between wins. */
  privacy: () => Promise<PrivacySettings> | PrivacySettings;
  now: number;
  maxAgeMs?: number;
  /** Padding around each region, in CSS pixels. */
  paddingCss?: number;
}

const DEFAULT_MAX_AGE_MS = 15_000;
const DEFAULT_PADDING = 4;

/** Whether screenshots may go to `origin` now. */
export function transferConsent(privacy: PrivacySettings, origin: string | undefined): { ok: true } | { ok: false; code: TransferRefusalCode; reason: string } {
  if (!privacy.allowExternalModelScreenshots) return { ok: false, code: 'NO_CONSENT', reason: 'Sending screenshots to the model provider is off (Settings → Privacy). The screenshot stays on this computer.' };
  if (!origin) return { ok: false, code: 'NO_VISION_PROVIDER', reason: 'No model provider is configured to receive screenshots.' };
  if (privacy.screenshotConsentOrigin !== origin) {
    return {
      ok: false,
      code: 'CONSENT_ORIGIN_MISMATCH',
      reason: `Screenshot sharing was allowed for ${privacy.screenshotConsentOrigin ?? 'no provider'}, not ${origin}. Turn it on again for the current provider.`,
    };
  }
  return { ok: true };
}

const CONTACT_TYPES = new Set(['email', 'tel']);

function regionKind(e: ResolvedElement): SensitiveRegionKind | undefined {
  if (e.sensitiveField) return e.sensitiveField;
  if (e.type === 'password') return 'password';
  if (e.editable && e.type && CONTACT_TYPES.has(e.type)) return 'contact';
  return undefined;
}

/**
 * The regions to hide, in image pixels: password, one-time-code and payment
 * fields, email and phone inputs, and caller-supplied regions. Boxes are
 * padded, scaled from CSS to image pixels and clamped to the image; boxes
 * entirely off-image are skipped (nothing of them is in the picture).
 */
export function planRedaction(shot: Pick<CapturedShot, 'imageWidth' | 'imageHeight'>, view: Pick<CaptureView, 'width' | 'height'>, elements: readonly ResolvedElement[], extra: readonly Rect[] = [], paddingCss = DEFAULT_PADDING): SensitiveRegion[] {
  const sx = shot.imageWidth / view.width;
  const sy = shot.imageHeight / view.height;
  const out: SensitiveRegion[] = [];
  const add = (kind: SensitiveRegionKind, r: Rect) => {
    const x0 = Math.max(0, Math.floor((r.x - paddingCss) * sx));
    const y0 = Math.max(0, Math.floor((r.y - paddingCss) * sy));
    const x1 = Math.min(shot.imageWidth, Math.ceil((r.x + r.width + paddingCss) * sx));
    const y1 = Math.min(shot.imageHeight, Math.ceil((r.y + r.height + paddingCss) * sy));
    if (x1 > x0 && y1 > y0) out.push({ kind, rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } });
  };
  for (const e of elements) {
    const kind = regionKind(e);
    if (kind && e.visible && e.box.width > 0 && e.box.height > 0) add(kind, e.box);
  }
  for (const r of extra) add('extra', r);
  return out;
}

const contains = (outer: Rect, inner: Rect) => outer.x <= inner.x && outer.y <= inner.y && outer.x + outer.width >= inner.x + inner.width && outer.y + outer.height >= inner.y + inner.height;

/** Planned regions the redactor did not cover. */
export function uncovered(planned: readonly SensitiveRegion[], covered: readonly Rect[]): SensitiveRegion[] {
  return planned.filter((p) => !covered.some((c) => contains(c, p.rect)));
}

const finitePositive = (n: number) => Number.isFinite(n) && n > 0;

/**
 * Decides whether a screenshot may leave the browser, and returns the redacted
 * image if so. Never returns the unredacted image when a region was planned.
 */
export async function prepareScreenshotTransfer(req: TransferRequest, redactor: Redactor): Promise<TransferDecision> {
  const refuse = (code: TransferRefusalCode, reason: string): TransferDecision => ({ ok: false, code, reason });
  const { shot, view, provider } = req;

  const consent = transferConsent(await req.privacy(), provider.origin);
  if (!consent.ok) return consent;
  if (!provider.supportsVision) return refuse('NO_VISION_PROVIDER', 'The configured model provider is not marked as accepting images.');

  const page = checkDomain(shot.url, req.domainPolicy);
  if (!page.allowed) return refuse('PAGE_NOT_ALLOWED', page.reason);
  if (isManualOnlyDomain(shot.url)) return refuse('PAGE_NOT_ALLOWED', 'Screenshots of manual-only sites are never sent.');

  if (!/^data:image\/(png|jpeg);base64,/.test(shot.dataUrl) || !finitePositive(shot.imageWidth) || !finitePositive(shot.imageHeight) || !finitePositive(view.width) || !finitePositive(view.height)) {
    return refuse('MALFORMED_CAPTURE', 'The screenshot or its page view is incomplete.');
  }
  if (shot.tabId !== view.tabId || shot.url !== view.url) return refuse('STALE_CAPTURE', 'The page changed since the screenshot was taken.');
  if (req.now - shot.capturedAt > (req.maxAgeMs ?? DEFAULT_MAX_AGE_MS) || req.now < shot.capturedAt) return refuse('STALE_CAPTURE', 'The screenshot is too old to send.');

  const planned = planRedaction(shot, view, req.elements, req.extraRegions, req.paddingCss);
  let dataUrl = shot.dataUrl;
  if (planned.length) {
    let out: { dataUrl: string; covered: Rect[] };
    try {
      out = await redactor.redact(shot.dataUrl, planned.map((p) => p.rect));
    } catch (e) {
      return refuse('REDACTION_FAILED', `Sensitive areas could not be hidden (${e instanceof Error ? e.message : String(e)}); the screenshot was not sent.`);
    }
    const missed = uncovered(planned, out.covered ?? []);
    if (missed.length) return refuse('REDACTION_FAILED', `${missed.length} sensitive area(s) were not hidden; the screenshot was not sent.`);
    if (!out.dataUrl || out.dataUrl === shot.dataUrl || !/^data:image\/(png|jpeg);base64,/.test(out.dataUrl)) {
      return refuse('REDACTION_FAILED', 'The redacted screenshot is missing or unchanged; it was not sent.');
    }
    dataUrl = out.dataUrl;
  }

  // Consent may have been withdrawn while redacting: it wins.
  const again = transferConsent(await req.privacy(), provider.origin);
  if (!again.ok) return refuse('CONSENT_REVOKED', `Screenshot sharing was turned off before sending. ${again.reason}`);

  return { ok: true, dataUrl, origin: provider.origin!, redacted: planned };
}
