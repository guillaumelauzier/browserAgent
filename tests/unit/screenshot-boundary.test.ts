import { describe, expect, it, vi } from 'vitest';
import { withScreenshotConsentOrigin } from '../../src/background/router';
import type { ResolvedElement } from '../../src/shared/types/results';
import type { PrivacySettings } from '../../src/shared/types/settings';
import { planRedaction, prepareScreenshotTransfer, transferConsent, uncovered, type Redactor, type TransferRequest } from '../../src/vision/screenshotBoundary';

const PROVIDER = 'https://vision.example.test';
const RAW = 'data:image/png;base64,UkFXLVNDUkVFTlNIT1Q=';
const REDACTED = 'data:image/png;base64,UkVEQUNURUQ=';
const consented: PrivacySettings = { allowExternalModelText: true, allowExternalModelScreenshots: true, screenshotConsentOrigin: PROVIDER };

const el = (p: Partial<ResolvedElement>): ResolvedElement => ({ ref: 'e', role: 'textbox', name: '', tag: 'input', editable: true, visible: true, inViewport: true, box: { x: 100, y: 50, width: 200, height: 30 }, ...p });

function request(over: Partial<TransferRequest> = {}): TransferRequest {
  return {
    shot: { dataUrl: RAW, tabId: 3, url: 'https://shop.example.test/checkout', capturedAt: 1000, imageWidth: 2000, imageHeight: 1200 },
    view: { tabId: 3, url: 'https://shop.example.test/checkout', width: 1000, height: 600 },
    elements: [el({ ref: 'pw', type: 'password', sensitiveField: 'password' }), el({ ref: 'name', type: 'text', box: { x: 100, y: 120, width: 200, height: 30 } })],
    provider: { origin: PROVIDER, supportsVision: true },
    domainPolicy: { mode: 'open', allow: [], block: [] },
    privacy: () => consented,
    now: 2000,
    ...over,
  };
}

/** Paints what it is asked to (synthetic: records the rectangles). */
const painter = (): Redactor & { calls: number } => {
  const r = {
    calls: 0,
    async redact(_d: string, rects: readonly { x: number; y: number; width: number; height: number }[]) {
      r.calls++;
      return { dataUrl: REDACTED, covered: [...rects] };
    },
  };
  return r;
};

describe('screenshot transfer consent (#15)', () => {
  it('is separate from capture and bound to the provider origin', () => {
    expect(transferConsent(consented, PROVIDER)).toEqual({ ok: true });
    expect(transferConsent({ ...consented, allowExternalModelScreenshots: false }, PROVIDER)).toMatchObject({ ok: false, code: 'NO_CONSENT', reason: expect.stringContaining('stays on this computer') });
    expect(transferConsent(consented, 'https://other.example.test')).toMatchObject({ ok: false, code: 'CONSENT_ORIGIN_MISMATCH' });
    // A pre-#15 boolean without an origin is not consent for any provider.
    expect(transferConsent({ allowExternalModelText: true, allowExternalModelScreenshots: true }, PROVIDER)).toMatchObject({ ok: false, code: 'CONSENT_ORIGIN_MISMATCH' });
    expect(transferConsent(consented, undefined)).toMatchObject({ ok: false, code: 'NO_VISION_PROVIDER' });
  });

  it('records the provider origin when the user turns screenshots on, and the UI cannot forge it', async () => {
    const providers = { getConfig: async () => ({ baseUrl: 'https://vision.example.test/v1', model: 'm', supportsVision: true, timeoutMs: 1000 }) };
    expect(await withScreenshotConsentOrigin({ privacy: { allowExternalModelScreenshots: true, screenshotConsentOrigin: 'https://evil.test' } }, providers)).toEqual({
      privacy: { allowExternalModelScreenshots: true, screenshotConsentOrigin: PROVIDER },
    });
    expect(await withScreenshotConsentOrigin({ privacy: { allowExternalModelScreenshots: false } }, providers)).toEqual({ privacy: { allowExternalModelScreenshots: false, screenshotConsentOrigin: undefined } });
    expect(await withScreenshotConsentOrigin({ privacy: { screenshotConsentOrigin: 'https://evil.test' } }, providers)).toEqual({ privacy: {} });
    expect(await withScreenshotConsentOrigin({ executionMode: 'assisted' }, providers)).toEqual({ executionMode: 'assisted' });
    await expect(withScreenshotConsentOrigin({ privacy: { allowExternalModelScreenshots: true } }, { getConfig: async () => ({ baseUrl: '', model: '', supportsVision: false, timeoutMs: 1 }) })).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED' });
  });
});

describe('redaction plan (#15)', () => {
  it('covers sensitive and contact fields, scaled to image pixels, padded and clamped', () => {
    const regions = planRedaction({ imageWidth: 2000, imageHeight: 1200 }, { width: 1000, height: 600 }, [
      el({ sensitiveField: 'password' }),
      el({ sensitiveField: 'payment', box: { x: 0, y: 0, width: 50, height: 20 } }),
      el({ type: 'email', box: { x: 990, y: 590, width: 50, height: 50 } }),
      el({ type: 'text' }),
      el({ sensitiveField: 'otp', visible: false }),
      el({ sensitiveField: 'otp', box: { x: 2000, y: 2000, width: 10, height: 10 } }),
    ], [{ x: 500, y: 300, width: 10, height: 10 }]);
    expect(regions).toEqual([
      { kind: 'password', rect: { x: 192, y: 92, width: 416, height: 76 } },
      { kind: 'payment', rect: { x: 0, y: 0, width: 108, height: 48 } },
      { kind: 'contact', rect: { x: 1972, y: 1172, width: 28, height: 28 } },
      { kind: 'extra', rect: { x: 992, y: 592, width: 36, height: 36 } },
    ]);
    expect(uncovered(regions, [{ x: 0, y: 0, width: 2000, height: 1200 }])).toEqual([]);
    expect(uncovered(regions, [regions[0]!.rect])).toHaveLength(3);
  });
});

describe('prepareScreenshotTransfer (#15)', () => {
  it('sends only the redacted image to the consented provider', async () => {
    const r = painter();
    const out = await prepareScreenshotTransfer(request(), r);
    expect(out).toMatchObject({ ok: true, dataUrl: REDACTED, origin: PROVIDER, redacted: [{ kind: 'password' }] });
    expect(JSON.stringify(out)).not.toContain(RAW);
  });

  it('passes a page without sensitive regions through unchanged, without calling the redactor', async () => {
    const r = painter();
    const out = await prepareScreenshotTransfer(request({ elements: [el({ type: 'text' })] }), r);
    expect(out).toMatchObject({ ok: true, dataUrl: RAW, redacted: [] });
    expect(r.calls).toBe(0);
  });

  it.each([
    ['consent off', { privacy: () => ({ ...consented, allowExternalModelScreenshots: false }) }, 'NO_CONSENT'],
    ['consent for another provider', { provider: { origin: 'https://other.example.test', supportsVision: true } }, 'CONSENT_ORIGIN_MISMATCH'],
    ['provider without vision', { provider: { origin: PROVIDER, supportsVision: false } }, 'NO_VISION_PROVIDER'],
    ['blocked domain', { domainPolicy: { mode: 'open' as const, allow: [], block: ['shop.example.test'] } }, 'PAGE_NOT_ALLOWED'],
    ['manual-only site', { shot: { dataUrl: RAW, tabId: 3, url: 'https://www.linkedin.com/feed', capturedAt: 1000, imageWidth: 2000, imageHeight: 1200 } }, 'PAGE_NOT_ALLOWED'],
    ['old capture', { now: 1000 + 60_000 }, 'STALE_CAPTURE'],
    ['page changed', { view: { tabId: 3, url: 'https://shop.example.test/done', width: 1000, height: 600 } }, 'STALE_CAPTURE'],
    ['not an image', { shot: { dataUrl: 'data:text/html,<b>x</b>', tabId: 3, url: 'https://shop.example.test/checkout', capturedAt: 1000, imageWidth: 2000, imageHeight: 1200 } }, 'MALFORMED_CAPTURE'],
  ])('fails closed: %s', async (_name, over, code) => {
    const r = painter();
    const out = await prepareScreenshotTransfer(request(over as Partial<TransferRequest>), r);
    expect(out).toMatchObject({ ok: false, code });
    expect(JSON.stringify(out)).not.toContain('base64');
  });

  it('fails closed when redaction throws, misses a region, or returns the original image', async () => {
    const throws: Redactor = { redact: async () => Promise.reject(new Error('canvas unavailable')) };
    expect(await prepareScreenshotTransfer(request(), throws)).toMatchObject({ ok: false, code: 'REDACTION_FAILED', reason: expect.stringContaining('canvas unavailable') });
    const partial: Redactor = { redact: async () => ({ dataUrl: REDACTED, covered: [{ x: 0, y: 0, width: 10, height: 10 }] }) };
    expect(await prepareScreenshotTransfer(request(), partial)).toMatchObject({ ok: false, code: 'REDACTION_FAILED', reason: expect.stringContaining('1 sensitive area') });
    const noop: Redactor = { redact: async (d, rects) => ({ dataUrl: d, covered: [...rects] }) };
    expect(await prepareScreenshotTransfer(request(), noop)).toMatchObject({ ok: false, code: 'REDACTION_FAILED', reason: expect.stringContaining('unchanged') });
  });

  it('honours consent revoked while redacting', async () => {
    let allowed = true;
    const privacy = vi.fn(() => ({ ...consented, allowExternalModelScreenshots: allowed }));
    const revoking: Redactor = {
      redact: async (_d, rects) => {
        allowed = false; // the user turns sharing off meanwhile
        return { dataUrl: REDACTED, covered: [...rects] };
      },
    };
    expect(await prepareScreenshotTransfer(request({ privacy }), revoking)).toMatchObject({ ok: false, code: 'CONSENT_REVOKED' });
    expect(privacy).toHaveBeenCalledTimes(2);
  });
});
