/**
 * DOM-first visual target resolution (#3, M4).
 *
 * Joins the OCR / visual-target contracts (#16, ./ocr.ts) and the screenshot
 * frame (#17, ./screenshotFrame.ts) into the one decision the agent needs:
 * given candidates read from a screenshot, which element (or, as a last
 * resort, which point) may be acted on now, or why nothing may.
 *
 * Order of checks, each one fail-closed:
 *
 * 1. A unique DOM element whose accessible name or text equals the query is
 *    used by ref. No screenshot is involved, so screenshot consent is not
 *    needed for it.
 * 2. Everything else reads the screenshot, so it needs the screenshot consent
 *    already on main (`privacy.allowExternalModelScreenshots`), re-read by the
 *    caller at resolution time, or, when every candidate came from local OCR
 *    (the image never left the browser), the separate local OCR consent
 *    (`privacy.allowLocalOcr`, #3). Denied consent refuses.
 * 3. The candidates must describe the capture the frame was built from, and
 *    the frame must still be fresh against a snapshot taken now (same tab,
 *    document, URL, size, scroll, zoom, age). A stale capture refuses.
 * 4. `selectVisualTarget` picks one candidate; none, low confidence and near
 *    ties refuse.
 * 5. The target is mapped to viewport CSS pixels. A target on a sensitive
 *    field or an unread frame (the areas screenshots black out) refuses; a
 *    snapshot without its sensitive-field list refuses.
 * 6. DOM-first: the innermost element of the fresh snapshot under the
 *    target's centre is used by ref. Several unrelated elements there, or an
 *    element that contradicts unique-by-name DOM evidence, is ambiguous.
 *    A drawing surface (canvas, image, SVG, video) is not used by ref: a ref
 *    click lands on its centre, not on the place shown. With
 *    `pointIsEvidence` (click_at), step 1 is skipped and one same-named
 *    element elsewhere already contradicts the point.
 *    Text read by OCR is only text (#136): it cannot tell apart elements the
 *    DOM names exactly like the query (a copy OCR missed would make another
 *    look unique), so several such elements refuse; and an element under the
 *    target whose own name and text do not contain the query as whole words
 *    ("Löschen" read as "Loschen") contradicts the reading and refuses.
 * 7. Only when no element (or only a drawing surface) is there, and the caller allows point targeting,
 *    a `clickAt` action is built for the frame's view. That action still goes
 *    through the content-side hit test, the policy (always sensitive) and the
 *    user's approval; nothing here clicks.
 *
 * Pure functions only: no chrome, canvas or model calls.
 */
import type { ClickAtAction } from '../shared/types/actions';
import { AgentError, type BoundingBox, type ErrorCode, type PageSnapshot, type ResolvedElement } from '../shared/types/results';
import { normalizedWords, selectVisualTarget, wordRunMatches, DEFAULT_SELECTION, type CaptureIdentity, type SelectionOptions, type VisualCandidate } from './ocr';
import { checkFreshness, imageToViewport, DEFAULT_FRAME_OPTIONS, type FrameOptions, type Point, type ScreenshotFrame, type ViewState } from './screenshotFrame';

export interface VisualConsent {
  /** `settings.privacy.allowExternalModelScreenshots`, read when resolving (not when the capture was taken). */
  screenshots: boolean;
  /** The caller offers point targeting for this request (e.g. click_at is enabled). Each point click is still approved by the user. */
  pointFallback: boolean;
  /**
   * `settings.privacy.allowLocalOcr` (#3), read when resolving. It covers
   * candidates that only a local OCR engine produced (the screenshot never
   * left the browser); it never covers vision-model or set-of-marks candidates.
   */
  localOcr?: boolean;
}

export interface VisualTargetRequest {
  /** What the agent is looking for (button text, label). */
  query: string;
  /** Candidates read from the capture (OCR, vision model, set-of-marks). Untrusted. */
  candidates: readonly VisualCandidate[];
  /** The capture the candidates describe. */
  capture: CaptureIdentity;
  /** The frame built when that capture was taken (#17). */
  frame: ScreenshotFrame;
  /** A viewport snapshot taken now, for revalidation and DOM matching. */
  snapshot: PageSnapshot;
  /** Tab the snapshot was taken in. */
  tabId: number;
  /** window.devicePixelRatio now, when known (zoom check). */
  devicePixelRatio?: number;
  consent: VisualConsent;
  now: number;
  /**
   * The candidates are the agent's own pointing at the screenshot (click_at),
   * not a search for `query`. Then the point is the evidence: step 1 (a
   * same-named element anywhere on the page) is skipped, and an element named
   * like the query that the point does not hit contradicts it (ambiguous)
   * instead of replacing it.
   */
  pointIsEvidence?: boolean;
}

export type VisualRefusalReason =
  | 'invalid_request'
  | 'consent_denied'
  | 'capture_mismatch'
  | 'stale_capture'
  | 'no_match'
  | 'low_confidence'
  | 'ambiguous'
  | 'masked'
  | 'not_interactable'
  | 'no_dom_element';

export type VisualResolution =
  | { status: 'ref'; ref: string; element: ResolvedElement; basis: 'dom_text' | 'dom_at_target'; target?: VisualCandidate }
  | { status: 'point'; action: ClickAtAction; target: VisualCandidate }
  | { status: 'refused'; reason: VisualRefusalReason; message: string; candidates?: VisualCandidate[] };

export interface VisualTargetOptions {
  selection: SelectionOptions;
  frame: FrameOptions;
  /** Margin (CSS px) around sensitive fields and unread frames, as for point clicks. */
  maskMargin: number;
}

export const DEFAULT_VISUAL_TARGET_OPTIONS: VisualTargetOptions = { selection: DEFAULT_SELECTION, frame: DEFAULT_FRAME_OPTIONS, maskMargin: 4 };

const REFUSAL_CODES: Record<VisualRefusalReason, ErrorCode> = {
  invalid_request: 'INVALID_ACTION',
  consent_denied: 'CONSENT_REQUIRED',
  capture_mismatch: 'STALE_REF',
  stale_capture: 'STALE_REF',
  no_match: 'TARGET_NOT_FOUND',
  low_confidence: 'TARGET_NOT_FOUND',
  ambiguous: 'AMBIGUOUS_TARGET',
  masked: 'POLICY_BLOCKED',
  not_interactable: 'TARGET_NOT_INTERACTABLE',
  no_dom_element: 'TARGET_NOT_FOUND',
};

/** The refusal as an AgentError. Only stale captures are retryable (after a new screenshot). */
export function visualRefusalError(r: Extract<VisualResolution, { status: 'refused' }>): AgentError {
  const retryable = r.reason === 'stale_capture' || r.reason === 'capture_mismatch';
  return new AgentError(REFUSAL_CODES[r.reason], r.message, retryable, { reason: r.reason });
}

const norm = (s: string | undefined) => (s ?? '').normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();

const usable = (e: ResolvedElement) => e.visible && e.inViewport;

/**
 * Elements that draw their own content (canvas, images, SVG, video, plugins):
 * a click by ref lands on their centre, not on the place the screenshot
 * showed, so a target inside them is only clickable as a point.
 */
const DRAWING_SURFACES = new Set(['canvas', 'img', 'svg', 'video', 'object', 'embed']);

function contains(b: BoundingBox, p: Point): boolean {
  return p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
}

function inside(inner: BoundingBox, outer: BoundingBox): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}

function nearAny(p: Point, boxes: readonly BoundingBox[], margin: number): boolean {
  return boxes.some((b) => p.x >= b.x - margin && p.x < b.x + b.width + margin && p.y >= b.y - margin && p.y < b.y + b.height + margin);
}

function refuse(reason: VisualRefusalReason, message: string, candidates?: VisualCandidate[]): VisualResolution {
  return candidates ? { status: 'refused', reason, message, candidates } : { status: 'refused', reason, message };
}

function captureProblem(capture: CaptureIdentity, frame: ScreenshotFrame): string | undefined {
  const v = frame.view;
  if (capture.tabId !== v.tabId || capture.url !== v.url) return 'The text was read from a screenshot of another tab or page.';
  if (capture.documentId !== undefined && capture.documentId !== v.documentId) return 'The text was read from a screenshot of an earlier page load.';
  if (capture.imageWidth !== frame.image.width || capture.imageHeight !== frame.image.height) return 'The text was read from an image of another size.';
  if (capture.capturedAt !== frame.capturedAt) return 'The text was read from another screenshot.';
  return undefined;
}

/**
 * The element's own name or visible text says something else than the OCR
 * query: neither contains it as whole words. An element with neither (an
 * unnamed wrapper) gives no evidence either way. Drawing surfaces are not
 * checked: their name describes the picture, not the text drawn in it.
 */
function contradictsText(e: ResolvedElement, query: string): boolean {
  const q = normalizedWords(query);
  const own = [e.name, e.text].filter((s): s is string => !!s && !!s.trim());
  return own.length > 0 && !own.some((s) => wordRunMatches(normalizedWords(s), q).length > 0);
}

/** Elements under the point, outermost first when nested. Undefined when they are not one nested chain (siblings or overlaps). */
function nestedChain(hits: ResolvedElement[]): ResolvedElement[] | undefined {
  const sorted = [...hits].sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height);
  for (let i = 1; i < sorted.length; i++) if (!inside(sorted[i]!.box, sorted[i - 1]!.box)) return undefined;
  return sorted;
}

/**
 * Resolves a visual target to a DOM ref, or (only with point consent) a
 * point action, or a refusal with its reason. See the module comment for the
 * order of checks.
 */
export function resolveVisualTarget(req: VisualTargetRequest, opts: VisualTargetOptions = DEFAULT_VISUAL_TARGET_OPTIONS): VisualResolution {
  const q = norm(req.query);
  if (!q || q.length > 200) return refuse('invalid_request', 'Say what to look for (1–200 characters).');

  const snap = req.snapshot;
  const visible = snap.elements.filter(usable);

  // 1. DOM first, by name: no screenshot needed.
  const byName = visible.filter((e) => norm(e.name) === q || (!e.name && norm(e.text) === q));
  const enabledByName = byName.filter((e) => !e.disabled && !e.sensitiveField);
  // With a pointed target, one same-named element elsewhere already contradicts the point.
  const contradictAt = req.pointIsEvidence ? 1 : 2;
  if (!req.pointIsEvidence && byName.length === 1 && enabledByName.length === 1) return { status: 'ref', ref: enabledByName[0]!.ref, element: enabledByName[0]!, basis: 'dom_text' };

  // 2. Consent, read now. Local OCR consent covers only candidates read on this device by OCR.
  const ocrOnly = req.candidates.every((c) => c.source === 'ocr');
  if (!req.consent.screenshots && !(req.consent.localOcr === true && ocrOnly)) {
    return refuse('consent_denied', byName.length > 1
      ? `${byName.length} elements on the page match, and screenshot sharing is off, so the screenshot cannot tell them apart. Ask the user which one, or ask them to turn on screenshot sharing.`
      : 'Screenshot sharing is off, so nothing read from a screenshot is used. Ask the user, or ask them to turn on screenshot sharing.');
  }

  // Text read by OCR alone, searched for by name (not the agent's own point).
  const ocrText = !req.pointIsEvidence && req.candidates.length > 0 && ocrOnly;
  if (ocrText && byName.length > 1) {
    return refuse('ambiguous', `${byName.length} elements on the page are named "${req.query}", and text read from the screenshot cannot tell them apart. Ask the user which one.`);
  }

  // 3. Capture identity and freshness against the page now.
  const mismatch = captureProblem(req.capture, req.frame);
  if (mismatch) return refuse('capture_mismatch', `${mismatch} Take a new screenshot.`);
  const now: ViewState = {
    tabId: req.tabId,
    url: snap.url,
    documentId: snap.documentId,
    width: snap.viewport.width,
    height: snap.viewport.height,
    scrollX: snap.viewport.scrollX,
    scrollY: snap.viewport.scrollY,
    ...(req.devicePixelRatio !== undefined && { devicePixelRatio: req.devicePixelRatio }),
  };
  const fresh = checkFreshness(req.frame, now, req.now, opts.frame);
  if (!fresh.fresh) return refuse('stale_capture', fresh.message);

  // 4. One clear candidate.
  const sel = selectVisualTarget(req.candidates, opts.selection);
  if (sel.status === 'none') return refuse('no_match', sel.reason);
  if (sel.status === 'low_confidence') return refuse('low_confidence', `${sel.reason} Ask the user instead of guessing.`, [sel.best]);
  if (sel.status === 'ambiguous') return refuse('ambiguous', `${sel.reason} Ask the user which one.`, sel.candidates);
  const target = sel.target;

  // 5. Into viewport CSS pixels, outside the masked areas.
  if (!snap.sensitive) return refuse('masked', 'The page did not report its sensitive fields, so no screenshot coordinate is used.');
  const imgCentre = { x: (target.box.x + target.box.width / 2) * req.frame.image.width, y: (target.box.y + target.box.height / 2) * req.frame.image.height };
  let centre: Point;
  try {
    centre = imageToViewport(imgCentre, req.frame);
  } catch (e) {
    return refuse('invalid_request', e instanceof Error ? e.message : 'The target is outside the screenshot.');
  }
  const masks = [...snap.sensitive.map((s) => s.box), ...snap.frames.filter((f) => f.access !== 'read').map((f) => f.box)];
  if (nearAny(centre, masks, opts.maskMargin)) {
    return refuse('masked', 'The target is in a sensitive field or an embedded frame that screenshots black out. The agent does not act there; ask the user to do it.');
  }

  // 6. DOM first, by position.
  const hits = visible.filter((e) => contains(e.box, centre));
  if (target.ref) {
    // A candidate already tied to a ref must still be that element, at that place.
    const same = hits.find((e) => e.ref === target.ref);
    if (!same) return refuse('stale_capture', `Element ${target.ref} is no longer where the screenshot showed it. Take a new screenshot.`);
  }
  if (hits.length) {
    const chain = nestedChain(hits);
    if (!chain) return refuse('ambiguous', `${hits.length} separate elements overlap the target on the page. Ask the user which one.`, [target]);
    const el = chain[chain.length - 1]!;
    if (el.sensitiveField) return refuse('masked', 'The target is a sensitive field. The agent does not act there; ask the user to do it.');
    if (el.disabled) return refuse('not_interactable', `The element at the target ("${el.name || el.role}") is disabled.`);
    if (ocrText && !DRAWING_SURFACES.has(el.tag.toLowerCase()) && contradictsText(el, req.query)) {
      return refuse('ambiguous', `The element at the target ("${el.name || el.role}") does not contain the text "${req.query}" read there. Ask the user which one.`, [target]);
    }
    if (byName.length >= contradictAt && !byName.some((e) => e.ref === el.ref)) {
      return refuse('ambiguous', `The screenshot points at "${el.name || el.role}", which is none of the ${byName.length} element(s) named "${req.query}". Ask the user which one.`, [target]);
    }
    if (!DRAWING_SURFACES.has(el.tag.toLowerCase())) return { status: 'ref', ref: el.ref, element: el, basis: 'dom_at_target', target };
    // A drawing surface: the place inside it matters, so only a point can hit it (step 7).
  }
  if (!hits.length && byName.length >= contradictAt) return refuse('ambiguous', `${byName.length} element(s) are named "${req.query}" and the screenshot points at none of them. Ask the user which one.`, [target]);

  // 7. No element there: a point, only when offered, always approved later.
  if (!req.consent.pointFallback) {
    return refuse('no_dom_element', hits.length ? 'The target is inside a drawn area (canvas, image or video), and clicking by position is not allowed for this request.' : 'No page element is at the target, and clicking by position is not allowed for this request.', [target]);
  }
  const v = req.frame.view;
  return {
    status: 'point',
    target,
    action: {
      type: 'clickAt',
      x: centre.x,
      y: centre.y,
      description: req.query.trim().slice(0, 200),
      expect: { documentId: v.documentId, scrollX: v.scrollX, scrollY: v.scrollY, viewportWidth: v.width, viewportHeight: v.height },
    },
  };
}
