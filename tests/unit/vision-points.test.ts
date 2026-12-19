import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLICK_AT_TOOL, isIdempotent, parseDecision, toolsFor, ToolArgumentError } from '../../src/agent/tools/browserTools';
import { pointToAction } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { withPixelEvidence } from '../../src/browser/BrowserController';
import { PageController } from '../../src/browser/content-side/PageController';
import { classifyAction, type PolicyContext } from '../../src/security/policy/SecurityPolicy';
import type { ClickAtAction } from '../../src/shared/types/actions';
import type { ContentRequest, ContentRequestBody, Envelope, PerformResult } from '../../src/shared/types/messages';
import type { ResolvedElement } from '../../src/shared/types/results';
import type { PageLook } from '../../src/vision/PageVisualizer';
import { cropAround, imageToViewport, insideAny, regionDiff, type RegionSample } from '../../src/vision/points';
import { call } from '../agent/helpers';

function sample(fill: (i: number) => number, size = 4): RegionSample {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let p = 0; p < size * size; p++) {
    const v = fill(p);
    data.set([v, v, v, 255], p * 4);
  }
  return { width: size, height: size, data };
}

describe('point helpers', () => {
  it('crops around a point, kept inside the viewport', () => {
    expect(cropAround({ x: 500, y: 400 }, { width: 1000, height: 800 }, { width: 100, height: 60 })).toEqual({ x: 450, y: 370, width: 100, height: 60 });
    expect(cropAround({ x: 5, y: 795 }, { width: 1000, height: 800 }, { width: 100, height: 60 })).toEqual({ x: 0, y: 740, width: 100, height: 60 });
    expect(cropAround({ x: 5, y: 5 }, { width: 50, height: 40 }, { width: 100, height: 60 })).toEqual({ x: 0, y: 0, width: 50, height: 40 });
  });

  it('maps image pixels to CSS pixels', () => {
    expect(imageToViewport({ x: 640, y: 512 }, { width: 1280, height: 1024 }, { width: 1000, height: 800 })).toEqual({ x: 500, y: 400 });
  });

  it('detects a changed region, ignores noise and mismatched samples', () => {
    const grey = sample(() => 128);
    expect(regionDiff(grey, sample(() => 128))).toEqual({ changed: false, fraction: 0 });
    expect(regionDiff(grey, sample(() => 140)).changed).toBe(false); // below the channel threshold
    expect(regionDiff(grey, sample((p) => (p === 0 ? 255 : 128))).fraction).toBeCloseTo(1 / 16);
    expect(regionDiff(grey, sample(() => 0)).changed).toBe(true);
    expect(regionDiff(grey, sample(() => 0, 2)).changed).toBe(false);
  });

  it('tests points against masks with a margin', () => {
    const masks = [{ x: 10, y: 10, width: 20, height: 20 }];
    expect(insideAny({ x: 15, y: 15 }, masks)).toBe(true);
    expect(insideAny({ x: 31, y: 15 }, masks)).toBe(false);
    expect(insideAny({ x: 31, y: 15 }, masks, 2)).toBe(true);
  });
});

describe('pixel evidence for point clicks', () => {
  const none = { status: 'no_observable_change' as const, evidence: ['click dispatched but the page did not visibly react'] };
  it('upgrades "no observable change" when the pixels changed', () => {
    const v = withPixelEvidence(none, sample(() => 0), sample(() => 255));
    expect(v).toEqual({ status: 'verified', evidence: ['pixels around the point changed (100% differ)'] });
  });
  it('keeps the page verdict and says so when pixels did not change or could not be compared', () => {
    expect(withPixelEvidence(none, sample(() => 9), sample(() => 9))).toEqual({ status: 'no_observable_change', evidence: [...none.evidence, 'pixels around the point did not change (0% differ)'] });
    expect(withPixelEvidence(none, undefined, undefined).evidence).toContain('pixels around the point could not be compared');
    const dom = { status: 'verified' as const, evidence: ['1 node(s) added, 0 removed'] };
    expect(withPixelEvidence(dom, sample(() => 0), sample(() => 255))).toEqual({ status: 'verified', evidence: ['1 node(s) added, 0 removed', 'pixels around the point changed (100% differ)'] });
  });
});

const POINT: ClickAtAction = {
  type: 'clickAt',
  x: 500,
  y: 400,
  description: 'the red square',
  expect: { documentId: 'd1', scrollX: 0, scrollY: 0, viewportWidth: 1000, viewportHeight: 800 },
};

describe('policy for point clicks', () => {
  const base: PolicyContext = { url: 'https://example.com/', initiator: 'agent', mode: 'autonomous', domainPolicy: { mode: 'open', allow: [], block: [] } };
  const el = (p: Partial<ResolvedElement>): ResolvedElement => ({ ref: 'e1', role: 'generic', name: '', tag: 'canvas', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 1, height: 1 }, ...p });

  it('always needs approval, even in autonomous mode and for the user', () => {
    for (const initiator of ['agent', 'user'] as const) {
      const d = classifyAction(POINT, { ...base, initiator, target: el({}) });
      expect(d).toMatchObject({ level: 'sensitive', requiresApproval: true });
    }
  });

  it('is blocked on sensitive fields and manual-only sites; keeps consequential labels', () => {
    expect(classifyAction(POINT, { ...base, target: el({ tag: 'input', sensitiveField: 'password' }) }).level).toBe('blocked');
    expect(classifyAction(POINT, { ...base, url: 'https://www.linkedin.com/in/x' }).level).toBe('blocked');
    const d = classifyAction(POINT, { ...base, target: el({ tag: 'button', role: 'button', name: 'Delete' }) });
    expect(d.reasons.join(' ')).toMatch(/consequential action \("Delete"\)/);
  });
});

describe('click_at tool', () => {
  it('is offered only with a screenshot attached, in act steps', () => {
    expect(toolsFor('act', { vision: true }).map((t) => t.name)).not.toContain('click_at');
    expect(toolsFor('act', { vision: true, screenshot: true }).map((t) => t.name)).toContain('click_at');
    expect(toolsFor('condition', { vision: true, screenshot: true }).map((t) => t.name)).not.toContain('click_at');
  });

  it('parses integer image coordinates and a description', () => {
    const tools = [CLICK_AT_TOOL];
    expect(parseDecision(call('click_at', { x: 10, y: 20, description: ' red square ', reason: 'it is the target' }), tools)).toEqual({
      kind: 'point',
      x: 10,
      y: 20,
      description: 'red square',
      reason: 'it is the target',
    });
    expect(() => parseDecision(call('click_at', { x: 1.5, y: 2, description: 'a' }), tools)).toThrow(ToolArgumentError);
    expect(() => parseDecision(call('click_at', { x: 1, y: 2 }), tools)).toThrow(/description/);
    expect(isIdempotent(POINT)).toBe(false);
  });
});

describe('pointToAction', () => {
  const look: PageLook = {
    image: 'data:image/jpeg;base64,X',
    width: 1280,
    height: 1024,
    url: 'https://site.test/',
    refs: [],
    maskedFields: 1,
    maskedFrames: 0,
    masks: [{ x: 100, y: 100, width: 200, height: 40 }],
    view: { documentId: 'd9', width: 1000, height: 800, scrollX: 0, scrollY: 40 },
    capturedAt: 1_000,
  };
  const d = (x: number, y: number) => ({ kind: 'point' as const, x, y, description: 'dot' });

  it('converts to CSS pixels of the view the screenshot showed', () => {
    expect(pointToAction(d(640, 512), look)).toEqual({
      action: { type: 'clickAt', x: 500, y: 400, description: 'dot', expect: { documentId: 'd9', scrollX: 0, scrollY: 40, viewportWidth: 1000, viewportHeight: 800 } },
    });
    expect(pointToAction(d(1279, 1023), look)).toMatchObject({ action: { x: 999, y: 799 } });
  });

  it('refuses without a screenshot, outside the image and inside masks', () => {
    expect(pointToAction(d(1, 1), undefined)).toMatchObject({ refused: expect.stringMatching(/look_at_page first/) });
    expect(pointToAction(d(1280, 5), look)).toMatchObject({ refused: expect.stringMatching(/outside/) });
    expect(pointToAction(d(150, 120), look)).toMatchObject({ refused: expect.stringMatching(/blacked-out/) });
    expect(pointToAction(d(301, 120), look)).toMatchObject({ refused: expect.stringMatching(/blacked-out/) }); // within the margin
  });
});

describe('PageController point clicks', () => {
  let pc: PageController;
  let hit: Element | null;
  const original = document.elementFromPoint;

  beforeEach(() => {
    document.body.innerHTML = `<canvas id="c" width="300" height="150"></canvas><iframe id="f"></iframe>`;
    pc = new PageController(document, { settleQuietMs: 20, settleMaxMs: 200 });
    hit = document.getElementById('c');
    document.elementFromPoint = () => hit;
  });
  afterEach(() => {
    document.elementFromPoint = original;
  });

  const req = (r: ContentRequestBody) => pc.handle({ channel: 'bia', ...r } as ContentRequest);
  const expectNow = () => ({ documentId: pc.inspector.documentId, scrollX: 0, scrollY: 0, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight });

  it('hit-tests read-only, then clicks with the coordinates', async () => {
    const seen: { x: number; y: number }[] = [];
    hit!.addEventListener('click', (e) => seen.push({ x: (e as MouseEvent).clientX, y: (e as MouseEvent).clientY }));
    const t = await req({ type: 'hitTest', x: 40, y: 30, expect: expectNow() });
    expect(t).toMatchObject({ ok: true, data: { tag: 'canvas' } });
    expect(seen).toEqual([]);

    const r = (await req({ type: 'perform', action: { ...POINT, x: 40, y: 30, expect: expectNow() }, timeoutMs: 2000 } as never)) as Envelope<PerformResult>;
    expect(r.ok && r.data.verification.status).toBe('no_observable_change'); // the canvas only repaints; pixels decide
    expect(seen).toEqual([{ x: 40, y: 30 }]);
  });

  it('refuses a changed page, an outside point and frames', async () => {
    const stale = await req({ type: 'hitTest', x: 1, y: 1, expect: { ...expectNow(), documentId: 'other' } });
    expect(stale).toMatchObject({ ok: false, error: { code: 'STALE_REF', message: expect.stringMatching(/reloaded or replaced/) } });
    const resized = await req({ type: 'hitTest', x: 1, y: 1, expect: { ...expectNow(), viewportWidth: 1 } });
    expect(resized).toMatchObject({ ok: false, error: { code: 'STALE_REF', message: expect.stringMatching(/resized/) } });
    const outside = await req({ type: 'hitTest', x: window.innerWidth, y: 1, expect: expectNow() });
    expect(outside).toMatchObject({ ok: false, error: { code: 'INVALID_ACTION' } });
    hit = document.getElementById('f');
    const frame = await req({ type: 'hitTest', x: 1, y: 1, expect: expectNow() });
    expect(frame).toMatchObject({ ok: false, error: { code: 'TARGET_NOT_INTERACTABLE' } });
  });
});
