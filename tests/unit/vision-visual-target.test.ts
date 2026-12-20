import { describe, expect, it } from 'vitest';
import type { PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { OCR_SCHEMA, ocrCandidates, validateOcrResult, type CaptureIdentity, type VisualCandidate } from '../../src/vision/ocr';
import type { ScreenshotFrame } from '../../src/vision/screenshotFrame';
import { resolveVisualTarget, visualRefusalError, type VisualTargetRequest } from '../../src/vision/visualTarget';

// Synthetic page: 640×400 CSS px viewport captured at devicePixelRatio 2 (1280×800 image).
const T0 = 10_000;
const frame: ScreenshotFrame = {
  view: { tabId: 7, url: 'https://example.test/app', documentId: 'doc-1', width: 640, height: 400, scrollX: 0, scrollY: 120, devicePixelRatio: 2 },
  image: { width: 1280, height: 800 },
  scale: 2,
  capturedAt: T0,
};
const capture: CaptureIdentity = { captureId: 'cap-1', tabId: 7, url: 'https://example.test/app', documentId: 'doc-1', capturedAt: T0, imageWidth: 1280, imageHeight: 800 };

const el = (over: Partial<ResolvedElement> & Pick<ResolvedElement, 'ref' | 'box'>): ResolvedElement => ({ role: 'button', name: '', tag: 'button', editable: false, visible: true, inViewport: true, ...over });

const snapshot = (over: Partial<PageSnapshot> = {}): PageSnapshot => ({
  url: 'https://example.test/app',
  title: 'Synthetic app',
  documentId: 'doc-1',
  viewport: { width: 640, height: 400, scrollX: 0, scrollY: 120, scrollHeight: 2000, scrollWidth: 640 },
  elements: [],
  truncated: 0,
  frames: [],
  headings: [],
  sensitive: [],
  ...over,
});

/** A candidate centred on a CSS-px point of the viewport, 40×20 CSS px. */
const at = (x: number, y: number, confidence = 0.95, over: Partial<VisualCandidate> = {}): VisualCandidate => ({
  label: 'Export',
  box: { x: (x - 20) / 640, y: (y - 10) / 400, width: 40 / 640, height: 20 / 400 },
  confidence,
  source: 'ocr',
  ...over,
});

const request = (over: Partial<VisualTargetRequest> = {}): VisualTargetRequest => ({
  query: 'Export',
  candidates: [at(300, 200)],
  capture,
  frame,
  snapshot: snapshot(),
  tabId: 7,
  devicePixelRatio: 2,
  consent: { screenshots: true, pointFallback: false },
  now: T0 + 2_000,
  ...over,
});

// Unnamed icon button under the "Export" text, plus an unrelated button.
const iconButton = el({ ref: 'e4', box: { x: 270, y: 185, width: 60, height: 30 }, icon: 'download' });
const other = el({ ref: 'e5', name: 'Cancel', box: { x: 400, y: 185, width: 60, height: 30 } });

describe('resolveVisualTarget: DOM first', () => {
  it('uses a unique element named like the query without reading the screenshot, even with consent off', () => {
    const named = el({ ref: 'e2', name: 'Export', box: { x: 10, y: 10, width: 60, height: 20 } });
    const r = resolveVisualTarget(request({ snapshot: snapshot({ elements: [named, other] }), consent: { screenshots: false, pointFallback: false }, candidates: [] }));
    expect(r).toMatchObject({ status: 'ref', ref: 'e2', basis: 'dom_text' });
  });

  it('maps the screenshot target to the element under it (scaling 2×) and acts by ref', () => {
    const r = resolveVisualTarget(request({ snapshot: snapshot({ elements: [iconButton, other] }) }));
    expect(r).toMatchObject({ status: 'ref', ref: 'e4', basis: 'dom_at_target', target: { label: 'Export' } });
  });

  it('picks the innermost element of a nested chain (card link containing a button)', () => {
    const card = el({ ref: 'e1', role: 'link', tag: 'a', name: 'Report card', box: { x: 200, y: 150, width: 300, height: 120 } });
    const r = resolveVisualTarget(request({ snapshot: snapshot({ elements: [card, iconButton] }) }));
    expect(r).toMatchObject({ status: 'ref', ref: 'e4' });
  });

  it('works from a validated OCR result end to end', () => {
    const raw = {
      schema: OCR_SCHEMA,
      engine: { name: 'synthetic-ocr', version: '0.0.1', local: true },
      capture,
      completedAt: T0 + 500,
      tokens: [{ text: 'Export', level: 'word', confidence: 0.93, box: { x: 280 / 640, y: 190 / 400, width: 40 / 640, height: 20 / 400 } }],
    };
    const v = validateOcrResult(raw, capture);
    if (!v.ok) throw new Error(v.error);
    const r = resolveVisualTarget(request({ candidates: ocrCandidates(v.result, 'export'), snapshot: snapshot({ elements: [iconButton] }) }));
    expect(r).toMatchObject({ status: 'ref', ref: 'e4' });
  });
});

describe('resolveVisualTarget: denied consent cannot click', () => {
  it('refuses anything read from the screenshot when sharing is off', () => {
    const r = resolveVisualTarget(request({ snapshot: snapshot({ elements: [iconButton] }), consent: { screenshots: false, pointFallback: true } }));
    expect(r).toMatchObject({ status: 'refused', reason: 'consent_denied' });
    if (r.status !== 'refused') throw new Error('expected refusal');
    expect(visualRefusalError(r)).toMatchObject({ code: 'CONSENT_REQUIRED', retryable: false });
  });

  it('does not let the screenshot break a tie between DOM elements without consent', () => {
    const a = el({ ref: 'e1', name: 'Export', box: { x: 10, y: 10, width: 60, height: 20 } });
    const b = el({ ref: 'e2', name: 'Export', box: { x: 270, y: 185, width: 60, height: 30 } });
    const r = resolveVisualTarget(request({ snapshot: snapshot({ elements: [a, b] }), consent: { screenshots: false, pointFallback: false } }));
    expect(r).toMatchObject({ status: 'refused', reason: 'consent_denied', message: expect.stringContaining('2 elements') });
  });
});

describe('resolveVisualTarget: stale captures cannot click', () => {
  const elements = [iconButton];
  it.each([
    ['scrolled', snapshot({ elements, viewport: { width: 640, height: 400, scrollX: 0, scrollY: 300, scrollHeight: 2000, scrollWidth: 640 } }), T0 + 2_000, 2],
    ['reloaded', snapshot({ elements, documentId: 'doc-2' }), T0 + 2_000, 2],
    ['resized', snapshot({ elements, viewport: { width: 800, height: 400, scrollX: 0, scrollY: 120, scrollHeight: 2000, scrollWidth: 800 } }), T0 + 2_000, 2],
    ['zoomed', snapshot({ elements }), T0 + 2_000, 1.5],
    ['expired', snapshot({ elements }), T0 + 60_000, 2],
  ] as const)('refuses when the page %s since the capture', (_name, snap, now, dpr) => {
    const r = resolveVisualTarget(request({ snapshot: snap, now, devicePixelRatio: dpr, consent: { screenshots: true, pointFallback: true } }));
    expect(r).toMatchObject({ status: 'refused', reason: 'stale_capture' });
    if (r.status !== 'refused') throw new Error('expected refusal');
    expect(visualRefusalError(r)).toMatchObject({ code: 'STALE_REF', retryable: true });
  });

  it('refuses candidates read from another capture than the frame', () => {
    for (const c of [{ ...capture, imageWidth: 640, imageHeight: 400 }, { ...capture, documentId: 'doc-0' }, { ...capture, capturedAt: T0 - 5_000 }, { ...capture, tabId: 8 }]) {
      expect(resolveVisualTarget(request({ capture: c, snapshot: snapshot({ elements }) }))).toMatchObject({ status: 'refused', reason: 'capture_mismatch' });
    }
  });

  it('refuses a ref-tagged candidate whose element moved away', () => {
    const moved = { ...iconButton, box: { x: 10, y: 10, width: 60, height: 30 } };
    const r = resolveVisualTarget(request({ candidates: [at(300, 200, 0.95, { source: 'dom', ref: 'e4' })], snapshot: snapshot({ elements: [moved] }) }));
    expect(r).toMatchObject({ status: 'refused', reason: 'stale_capture' });
  });
});

describe('resolveVisualTarget: ambiguous matches cannot click', () => {
  it('refuses near ties on the screenshot', () => {
    const r = resolveVisualTarget(request({ candidates: [at(300, 200, 0.95), at(100, 300, 0.9)], snapshot: snapshot({ elements: [iconButton] }), consent: { screenshots: true, pointFallback: true } }));
    expect(r).toMatchObject({ status: 'refused', reason: 'ambiguous', candidates: [expect.anything(), expect.anything()] });
    if (r.status !== 'refused') throw new Error('expected refusal');
    expect(visualRefusalError(r).code).toBe('AMBIGUOUS_TARGET');
  });

  it('refuses low confidence and no match', () => {
    expect(resolveVisualTarget(request({ candidates: [at(300, 200, 0.6)] }))).toMatchObject({ status: 'refused', reason: 'low_confidence' });
    expect(resolveVisualTarget(request({ candidates: [] }))).toMatchObject({ status: 'refused', reason: 'no_match' });
  });

  it('refuses overlapping unrelated elements under the target', () => {
    const overlay = el({ ref: 'e9', name: 'Promo', box: { x: 290, y: 150, width: 200, height: 100 } });
    const r = resolveVisualTarget(request({ snapshot: snapshot({ elements: [iconButton, overlay] }) }));
    expect(r).toMatchObject({ status: 'refused', reason: 'ambiguous' });
  });

  it('refuses when the screenshot contradicts the DOM name matches', () => {
    const a = el({ ref: 'e1', name: 'Export', box: { x: 10, y: 10, width: 60, height: 20 } });
    const b = el({ ref: 'e2', name: 'Export', box: { x: 500, y: 10, width: 60, height: 20 } });
    const onIcon = resolveVisualTarget(request({ snapshot: snapshot({ elements: [a, b, iconButton] }) }));
    expect(onIcon).toMatchObject({ status: 'refused', reason: 'ambiguous' });
    const onNothing = resolveVisualTarget(request({ snapshot: snapshot({ elements: [a, b] }), consent: { screenshots: true, pointFallback: true } }));
    expect(onNothing).toMatchObject({ status: 'refused', reason: 'ambiguous' });
  });

  it('lets a vision candidate pick one of several DOM name matches', () => {
    const a = el({ ref: 'e1', name: 'Export', box: { x: 10, y: 10, width: 60, height: 20 } });
    const b = el({ ref: 'e2', name: 'Export', box: { x: 270, y: 185, width: 60, height: 30 } });
    const vision = { ...at(300, 200), source: 'vision' as const };
    expect(resolveVisualTarget(request({ snapshot: snapshot({ elements: [a, b] }), candidates: [vision] }))).toMatchObject({ status: 'ref', ref: 'e2', basis: 'dom_at_target' });
  });

  it('never lets OCR text pick one of several elements named like the query (#136: a copy OCR missed would look unique)', () => {
    const a = el({ ref: 'e1', name: 'Export', box: { x: 10, y: 10, width: 60, height: 20 } });
    const b = el({ ref: 'e2', name: 'Export', box: { x: 270, y: 185, width: 60, height: 30 } });
    // OCR read only the second "Export": one clear candidate, still refused.
    const r = resolveVisualTarget(request({ snapshot: snapshot({ elements: [a, b] }) }));
    expect(r).toMatchObject({ status: 'refused', reason: 'ambiguous' });
    if (r.status === 'refused') expect(visualRefusalError(r).code).toBe('AMBIGUOUS_TARGET');
  });

  it('refuses OCR text whose element says something else (#136: "Löschen" read as "Loschen")', () => {
    const del = el({ ref: 'e5', name: 'Löschen', text: 'Löschen', box: { x: 270, y: 185, width: 60, height: 30 } });
    expect(resolveVisualTarget(request({ query: 'Loschen', snapshot: snapshot({ elements: [del] }) }))).toMatchObject({ status: 'refused', reason: 'ambiguous' });
    // The same element is fine when its name contains the query as whole words.
    const save = el({ ref: 'e6', name: 'Save draft', box: { x: 270, y: 185, width: 60, height: 30 } });
    expect(resolveVisualTarget(request({ query: 'draft', snapshot: snapshot({ elements: [save] }) }))).toMatchObject({ status: 'ref', ref: 'e6' });
    // An unnamed wrapper or a drawing surface gives no evidence against the reading.
    const wrap = el({ ref: 'e7', name: '', role: 'generic', tag: 'div', box: { x: 270, y: 185, width: 60, height: 30 } });
    expect(resolveVisualTarget(request({ query: 'Loschen', snapshot: snapshot({ elements: [wrap] }) }))).toMatchObject({ status: 'ref', ref: 'e7' });
    const img = el({ ref: 'e8', name: 'Banner', role: 'img', tag: 'img', box: { x: 270, y: 185, width: 60, height: 30 } });
    expect(resolveVisualTarget(request({ query: 'Loschen', snapshot: snapshot({ elements: [img] }), consent: { screenshots: true, pointFallback: true } }))).toMatchObject({ status: 'point' });
  });
});

describe('resolveVisualTarget: masked areas and disabled elements', () => {
  it('refuses targets on sensitive fields and unread frames, and when the sensitive list is missing', () => {
    const pw = el({ ref: 'e3', role: 'textbox', tag: 'input', sensitiveField: 'password', box: { x: 270, y: 185, width: 60, height: 30 } });
    expect(resolveVisualTarget(request({ snapshot: snapshot({ elements: [pw], sensitive: [{ kind: 'password', box: pw.box }] }) }))).toMatchObject({ status: 'refused', reason: 'masked' });
    const frameSnap = snapshot({ frames: [{ src: 'https://pay.example.test/', box: { x: 250, y: 150, width: 200, height: 120 }, sameOrigin: false, access: 'no_permission' }] });
    expect(resolveVisualTarget(request({ snapshot: frameSnap, consent: { screenshots: true, pointFallback: true } }))).toMatchObject({ status: 'refused', reason: 'masked' });
    const noList = snapshot({ elements: [iconButton] });
    delete noList.sensitive;
    expect(resolveVisualTarget(request({ snapshot: noList }))).toMatchObject({ status: 'refused', reason: 'masked' });
  });

  it('refuses a disabled element at the target instead of clicking around it', () => {
    const r = resolveVisualTarget(request({ snapshot: snapshot({ elements: [{ ...iconButton, disabled: true }] }), consent: { screenshots: true, pointFallback: true } }));
    expect(r).toMatchObject({ status: 'refused', reason: 'not_interactable' });
  });
});

describe('resolveVisualTarget: coordinate fallback', () => {
  it('without point consent, a target with no DOM element is refused', () => {
    expect(resolveVisualTarget(request())).toMatchObject({ status: 'refused', reason: 'no_dom_element' });
  });

  it('with point consent, builds a clickAt for the captured view in CSS pixels (still approved downstream)', () => {
    const r = resolveVisualTarget(request({ consent: { screenshots: true, pointFallback: true } }));
    expect(r).toEqual({
      status: 'point',
      target: expect.objectContaining({ label: 'Export' }),
      action: { type: 'clickAt', x: 300, y: 200, description: 'Export', expect: { documentId: 'doc-1', scrollX: 0, scrollY: 120, viewportWidth: 640, viewportHeight: 400 } },
    });
  });

  it('a target on a drawing surface (canvas) is a point, never a ref click on its centre', () => {
    const canvas = el({ ref: 'e9', role: 'generic', tag: 'canvas', box: { x: 100, y: 100, width: 400, height: 200 } });
    const snap = snapshot({ elements: [canvas] });
    expect(resolveVisualTarget(request({ snapshot: snap }))).toMatchObject({ status: 'refused', reason: 'no_dom_element', message: expect.stringMatching(/drawn area/) });
    expect(resolveVisualTarget(request({ snapshot: snap, consent: { screenshots: true, pointFallback: true } }))).toMatchObject({ status: 'point', action: { type: 'clickAt', x: 300, y: 200 } });
  });

  it('refuses an empty or oversized query', () => {
    expect(resolveVisualTarget(request({ query: '  ' }))).toMatchObject({ status: 'refused', reason: 'invalid_request' });
    expect(resolveVisualTarget(request({ query: 'x'.repeat(201) }))).toMatchObject({ status: 'refused', reason: 'invalid_request' });
  });
});

describe('resolveVisualTarget: a point the agent chose (click_at, pointIsEvidence)', () => {
  const named = el({ ref: 'e2', name: 'Export', box: { x: 10, y: 10, width: 60, height: 20 } });

  it('does not replace the point with a same-named element elsewhere, and refuses the contradiction', () => {
    expect(resolveVisualTarget(request({ pointIsEvidence: true, snapshot: snapshot({ elements: [named, iconButton] }) }))).toMatchObject({ status: 'refused', reason: 'ambiguous' });
    // Nothing under the point either: still a contradiction, even with point consent.
    expect(resolveVisualTarget(request({ pointIsEvidence: true, snapshot: snapshot({ elements: [named] }), consent: { screenshots: true, pointFallback: true } }))).toMatchObject({ status: 'refused', reason: 'ambiguous' });
  });

  it('needs screenshot consent even when an element is named like the description', () => {
    expect(resolveVisualTarget(request({ pointIsEvidence: true, snapshot: snapshot({ elements: [named] }), consent: { screenshots: false, pointFallback: true } }))).toMatchObject({ status: 'refused', reason: 'consent_denied' });
  });

  it('uses the element under the point when it is the one named like the description', () => {
    const exportBtn = el({ ref: 'e4', name: 'Export', box: iconButton.box });
    expect(resolveVisualTarget(request({ pointIsEvidence: true, snapshot: snapshot({ elements: [exportBtn, other] }) }))).toMatchObject({ status: 'ref', ref: 'e4', basis: 'dom_at_target' });
  });
});
