import { describe, expect, it } from 'vitest';
import {
  checkFreshness,
  createFrame,
  deriveScale,
  imageToViewport,
  readImageSize,
  resolveScreenshotPoint,
  viewportRectToImage,
  type ScreenshotFrame,
  type ViewState,
} from '../../src/vision/screenshotFrame';

// Synthetic image headers only: no real screenshots in fixtures.
function b64(bytes: number[]): string {
  return btoa(String.fromCharCode(...bytes));
}
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const be16 = (n: number) => [(n >>> 8) & 255, n & 255];

function pngUrl(width: number, height: number): string {
  const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be32(13), 0x49, 0x48, 0x44, 0x52, ...be32(width), ...be32(height), 8, 6, 0, 0, 0, 0, 0, 0, 0];
  return `data:image/png;base64,${b64(bytes)}`;
}

function jpegUrl(width: number, height: number): string {
  const app0 = [0xff, 0xe0, ...be16(16), 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
  const dqt = [0xff, 0xdb, ...be16(4), 0, 0];
  const sof0 = [0xff, 0xc0, ...be16(17), 8, ...be16(height), ...be16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return `data:image/jpeg;base64,${b64([0xff, 0xd8, ...app0, ...dqt, ...sof0, 0xff, 0xd9])}`;
}

const view = (over: Partial<ViewState> = {}): ViewState => ({
  tabId: 7,
  url: 'https://example.test/page',
  documentId: 'doc-1',
  width: 1280,
  height: 720,
  scrollX: 0,
  scrollY: 400,
  devicePixelRatio: 2,
  ...over,
});

function frame(over: Partial<ViewState> = {}, capturedAt = 1_000): ScreenshotFrame {
  const v = view(over);
  const dpr = v.devicePixelRatio ?? 1;
  return createFrame({ dataUrl: pngUrl(Math.round(v.width * dpr), Math.round(v.height * dpr)), capturedAt }, v);
}

describe('readImageSize', () => {
  it('reads PNG and JPEG headers', () => {
    expect(readImageSize(pngUrl(2560, 1440))).toEqual({ width: 2560, height: 1440 });
    expect(readImageSize(jpegUrl(1366, 768))).toEqual({ width: 1366, height: 768 });
  });

  it('refuses unknown, truncated, mislabelled and absurd images', () => {
    expect(readImageSize('data:image/gif;base64,R0lGODlhAQABAAAAACw=')).toBeUndefined();
    expect(readImageSize('data:image/png;base64,AA')).toBeUndefined();
    expect(readImageSize(pngUrl(10, 10).replace('image/png', 'image/jpeg'))).toBeUndefined();
    expect(readImageSize(pngUrl(0, 10))).toBeUndefined();
    expect(readImageSize(pngUrl(100_000, 10))).toBeUndefined();
    expect(readImageSize('https://example.test/shot.png')).toBeUndefined();
    expect(readImageSize('data:image/png;base64,!!!')).toBeUndefined();
  });
});

describe('deriveScale', () => {
  it('accepts uniform scales that match devicePixelRatio, including fractional zoom', () => {
    expect(deriveScale({ width: 1280, height: 720 }, { width: 1280, height: 720, devicePixelRatio: 1 })).toEqual({ ok: true, scale: 1 });
    expect(deriveScale({ width: 2560, height: 1440 }, { width: 1280, height: 720, devicePixelRatio: 2 })).toEqual({ ok: true, scale: 2 });
    // 125% zoom on a 1x display: 1229 × 1.25 = 1536.25 device px, rounded by Chrome.
    const r = deriveScale({ width: 1536, height: 864 }, { width: 1229, height: 691, devicePixelRatio: 1.25 });
    expect(r.ok).toBe(true);
    // Without a known DPR the image ratio alone is used.
    expect(deriveScale({ width: 1920, height: 1080 }, { width: 1280, height: 720 })).toEqual({ ok: true, scale: 1.5 });
  });

  it('refuses non-uniform, mismatched or empty sizes', () => {
    expect(deriveScale({ width: 2560, height: 720 }, { width: 1280, height: 720 }).ok).toBe(false);
    const zoom = deriveScale({ width: 2560, height: 1440 }, { width: 1280, height: 720, devicePixelRatio: 1 });
    expect(zoom).toMatchObject({ ok: false });
    expect(deriveScale({ width: 0, height: 0 }, { width: 1280, height: 720 }).ok).toBe(false);
    expect(deriveScale({ width: 1280, height: 720 }, { width: Number.NaN, height: 720 }).ok).toBe(false);
    expect(deriveScale({ width: 1280, height: 720 }, { width: 1280, height: 720, devicePixelRatio: 0 }).ok).toBe(false);
  });
});

describe('createFrame', () => {
  it('records the view and scale', () => {
    const f = frame();
    expect(f.scale).toBe(2);
    expect(f.image).toEqual({ width: 2560, height: 1440 });
  });

  it('refuses unreadable images and a cropped capture', () => {
    expect(() => createFrame({ dataUrl: 'data:image/png;base64,AA', capturedAt: 0 }, view())).toThrow(expect.objectContaining({ code: 'INVALID_STATE', retryable: false }));
    expect(() => createFrame({ dataUrl: pngUrl(2560, 1000), capturedAt: 0 }, view())).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
  });
});

describe('checkFreshness', () => {
  const f = frame();
  it('is fresh for the same view within the age limit', () => {
    expect(checkFreshness(f, view(), 1_000 + 14_000)).toEqual({ fresh: true });
    // Sub-pixel scroll jitter is not a change.
    expect(checkFreshness(f, view({ scrollY: 400.3 }), 2_000)).toEqual({ fresh: true });
  });

  it.each([
    ['expired', view(), 1_000 + 15_001],
    ['future', view(), -5_000],
    ['tab_changed', view({ tabId: 8 }), 2_000],
    ['document_changed', view({ documentId: 'doc-2' }), 2_000],
    ['url_changed', view({ url: 'https://example.test/page#b' }), 2_000],
    ['zoom_changed', view({ devicePixelRatio: 2.5 }), 2_000],
    ['resized', view({ width: 1000 }), 2_000],
    ['scrolled', view({ scrollY: 900 }), 2_000],
  ] as const)('reports %s', (reason, current, now) => {
    const r = checkFreshness(f, current, now);
    expect(r).toMatchObject({ fresh: false, reason });
  });
});

describe('coordinate mapping', () => {
  it('maps image pixels to CSS pixels at any scale', () => {
    expect(imageToViewport({ x: 200, y: 100 }, frame())).toEqual({ x: 100, y: 50 });
    expect(imageToViewport({ x: 2559, y: 1439 }, frame())).toEqual({ x: 1279, y: 719 });
    const one = frame({ devicePixelRatio: 1 });
    expect(imageToViewport({ x: 640, y: 360 }, one)).toEqual({ x: 640, y: 360 });
    const z = createFrame({ dataUrl: pngUrl(1536, 864), capturedAt: 0 }, view({ width: 1229, height: 691, devicePixelRatio: 1.25 }));
    const p = imageToViewport({ x: 1535, y: 863 }, z);
    expect(p.x).toBeLessThan(1229);
    expect(p.y).toBeLessThan(691);
  });

  it('refuses points outside the image instead of clamping', () => {
    const f = frame();
    for (const pt of [{ x: -1, y: 0 }, { x: 2560, y: 0 }, { x: 0, y: 1440 }, { x: Number.NaN, y: 1 }, { x: Infinity, y: 1 }]) {
      expect(() => imageToViewport(pt, f)).toThrow(expect.objectContaining({ code: 'INVALID_ACTION' }));
    }
  });

  it('maps DOM boxes to image rectangles, clipped to the image', () => {
    const f = frame();
    expect(viewportRectToImage({ x: 10, y: 20, width: 30, height: 40 }, f)).toEqual({ x: 20, y: 40, width: 60, height: 80 });
    expect(viewportRectToImage({ x: 1270, y: 700, width: 100, height: 100 }, f)).toEqual({ x: 2540, y: 1400, width: 20, height: 40 });
    expect(viewportRectToImage({ x: 2000, y: 0, width: 10, height: 10 }, f)).toBeUndefined();
    expect(viewportRectToImage({ x: 0, y: 0, width: 0, height: 10 }, f)).toBeUndefined();
  });

  it('resolveScreenshotPoint refuses a stale frame with a retryable STALE_REF', () => {
    const f = frame();
    expect(resolveScreenshotPoint({ x: 20, y: 20 }, f, view(), 2_000)).toEqual({ x: 10, y: 10 });
    expect(() => resolveScreenshotPoint({ x: 20, y: 20 }, f, view({ scrollY: 0 }), 2_000)).toThrow(
      expect.objectContaining({ code: 'STALE_REF', retryable: true, details: { reason: 'scrolled' } }),
    );
  });
});
