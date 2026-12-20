/**
 * #136: label-aware OCR matching, adaptive enlargement and the calibration
 * metrics, on synthetic tokens. The real-engine corpus run is
 * tests/integration/ocr-corpus.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { localOcrCandidates, ocrLabels, TESSERACT_ENGINE, LABEL_GAP } from '../../src/vision/localOcr';
import { normalizeWord, ocrCandidates, DEFAULT_SELECTION, OCR_SCHEMA, type CaptureIdentity, type OcrResult, type OcrToken } from '../../src/vision/ocr';
import { mergeRawPages, ocrUpscaleFactor, OCR_MAX_UPSCALE, OCR_TARGET_SCALE, resizeRgba, scaleRawPage } from '../../src/vision/ocrPreprocess';
import { createOcrMessageHandler } from '../../src/vision/offscreenOcrHandler';
import { OffscreenOcrEngine, type OffscreenHost } from '../../src/vision/OffscreenOcrEngine';
import { OCR_CHANNEL, type OcrRequestMessage, type RawOcrPage } from '../../src/vision/ocrProtocol';
import { calibrate, decisionOutcome, parseCorpus, precision, queryOutcome, recall, sceneDecision, scoreWords, sweep, targetPrecision, targetRecall, type CorpusScene } from '../../src/vision/ocrEvaluation';

const W = 1000;
const H = 500;
const capture: CaptureIdentity = { captureId: 'c', tabId: 1, url: 'https://site.test/', capturedAt: 1, imageWidth: W, imageHeight: H };

/** A word at image px (x, y), `w` wide, 20 px tall. */
const word = (text: string, x: number, y: number, w: number, confidence = 0.95, h = 20): OcrToken => ({ text, level: 'word', confidence, box: { x: x / W, y: y / H, width: w / W, height: h / H } });
const line = (text: string, x: number, y: number, w: number, confidence = 0.95): OcrToken => ({ text, level: 'line', confidence, box: { x: x / W, y: y / H, width: w / W, height: 20 / H } });
const ocr = (tokens: OcrToken[], local = true): OcrResult => ({ schema: OCR_SCHEMA, engine: { ...TESSERACT_ENGINE, local }, capture, tokens, completedAt: 2 });

describe('OCR labels (#136)', () => {
  it('splits one engine line into labels at wide gaps and at border glyphs', () => {
    // "| Save | | Save draft | | Archive |" and a table row "Invoice 1043   Due".
    const r = ocr([
      line('| Save | | Save draft |', 10, 10, 400),
      word('|', 10, 10, 4), word('Save', 30, 10, 60), word('|', 100, 10, 4), word('|', 130, 10, 4), word('Save', 150, 10, 60), word('draft', 218, 10, 60), word('|', 300, 10, 4),
      word('Invoice', 10, 100, 80), word('1043', 98, 100, 50), word('Due', 200, 100, 40),
    ]);
    expect(ocrLabels(r).map((l) => l.text)).toEqual(['Save', 'Save draft', 'Invoice 1043', 'Due']);
  });

  it('joins words of one label that the engine put on separate lines ("Zoom" | "in")', () => {
    const r = ocr([line('Zoom', 10, 10, 70), word('Zoom', 10, 10, 70), line('in', 88, 12, 20), word('in', 88, 12, 20, 0.95, 18)]);
    expect(ocrLabels(r).map((l) => l.text)).toEqual(['Zoom in']);
    expect(localOcrCandidates(r, 'Zoom in')).toEqual([expect.objectContaining({ label: 'Zoom in', confidence: 0.95 })]);
  });

  it('keeps a line whose words were dropped (token cap) as one label', () => {
    expect(ocrLabels(ocr([line('Export image', 10, 10, 200, 0.9)]))).toEqual([expect.objectContaining({ text: 'Export image', words: [], confidence: 0.9 })]);
    expect(localOcrCandidates(ocr([line('Export image', 10, 10, 200, 0.9)]), 'Export')[0]!.confidence).toBeCloseTo(0.9 * 0.85);
  });

  it('uses a gap threshold between word spaces and column gaps', () => {
    expect(LABEL_GAP).toBeGreaterThan(0.65);
    expect(LABEL_GAP).toBeLessThan(1.4);
  });
});

describe('OCR candidates match whole words of one label (#136)', () => {
  const r = ocr([word('Pay', 10, 10, 40), word('Payment', 100, 10, 90), word('history', 196, 10, 80), word('payment.', 10, 60, 90), word('Unarchive', 10, 110, 100), word('Home|', 10, 160, 60), word('[cancel', 100, 160, 70)]);

  it('never matches part of a word', () => {
    expect(localOcrCandidates(r, 'Pay').map((c) => c.label)).toEqual(['Pay']);
    expect(localOcrCandidates(r, 'Archive')).toEqual([]);
    expect(localOcrCandidates(r, 'Payments')).toEqual([]);
  });

  it('ignores punctuation a border or a full stop added to a word', () => {
    expect(normalizeWord('Home|')).toBe('home');
    expect(normalizeWord('[Cancel')).toBe('cancel');
    expect(normalizeWord('payment.')).toBe('payment');
    expect(normalizeWord('|')).toBe('');
    expect(localOcrCandidates(r, 'Home')).toEqual([expect.objectContaining({ confidence: 0.95 })]);
    expect(localOcrCandidates(r, 'cancel')).toHaveLength(1);
  });

  it('prefers the label that is exactly the query; a partial label is discounted into a refusal-safe margin', () => {
    const c = localOcrCandidates(r, 'payment');
    expect(c.map((x) => [x.label, Number(x.confidence.toFixed(4))])).toEqual([
      ['Payment history', Number((0.95 * 0.85).toFixed(4))],
      ['payment.', 0.95],
    ]);
    expect(queryOutcome(r, { query: 'payment', target: r.tokens[3]!.box }, DEFAULT_SELECTION).outcome).toBe('correct');
  });

  it('gives a remote engine no candidates', () => {
    expect(localOcrCandidates(ocr(r.tokens, false), 'Pay')).toEqual([]);
  });

  it('ocrCandidates (#16) also matches whole words only', () => {
    expect(ocrCandidates(r, 'Archive')).toEqual([]);
    expect(ocrCandidates(r, 'Pay').map((c) => c.label)).toEqual(['Pay']);
  });
});

describe('adaptive enlargement (#136)', () => {
  it('enlarges low-density screenshots to about the target scale, within the pixel bound', () => {
    expect(OCR_TARGET_SCALE).toBe(1.5);
    expect(ocrUpscaleFactor(1, 1280, 800, 4096 * 4096)).toBe(1.5);
    expect(ocrUpscaleFactor(0.8, 1024, 640, 4096 * 4096)).toBe(1.875);
    expect(ocrUpscaleFactor(0.5, 640, 400, 4096 * 4096)).toBe(OCR_MAX_UPSCALE);
    // Already dense enough, or a small gain: not enlarged.
    expect(ocrUpscaleFactor(1.25, 1600, 1000, 4096 * 4096)).toBe(1);
    expect(ocrUpscaleFactor(2, 2560, 1600, 4096 * 4096)).toBe(1);
    // The pixel bound wins: a 3000×3000 image may grow to at most 4096×4096.
    expect(ocrUpscaleFactor(1, 3000, 3000, 4096 * 4096)).toBe(1.25);
    expect(ocrUpscaleFactor(1, 3500, 3500, 4096 * 4096)).toBe(1);
    // Nonsense in, no enlargement.
    expect(ocrUpscaleFactor(Number.NaN, 100, 100, 1e6)).toBe(1);
    expect(ocrUpscaleFactor(1, 0, 100, 1e6)).toBe(1);
  });

  it('resizes RGBA bilinearly with centred pixels', () => {
    const src = { width: 2, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255, 200, 100, 40, 255]) };
    const big = resizeRgba(src, 2);
    expect([big.width, big.height]).toEqual([4, 2]);
    expect(Array.from(big.data.slice(0, 16))).toEqual([0, 0, 0, 255, 50, 25, 10, 255, 150, 75, 30, 255, 200, 100, 40, 255]);
    expect(Array.from(resizeRgba(src, 1).data)).toEqual(Array.from(src.data));
    expect(() => resizeRgba(src, 0)).toThrow(RangeError);
  });

  it('maps boxes read on the enlarged image back to the screenshot', () => {
    const raw: RawOcrPage = { words: [{ text: 'Pay', confidence: 90, bbox: { x0: 30, y0: 60, x1: 90, y1: 120 } }], lines: [] };
    expect(scaleRawPage(raw, 1.5).words[0]!.bbox).toEqual({ x0: 20, y0: 40, x1: 60, y1: 80 });
    expect(scaleRawPage(raw, 1)).toBe(raw);
  });

  it('merges two reads of one screenshot: one entry per place, the more confident read wins', () => {
    const item = (text: string, confidence: number, x0: number, x1: number) => ({ text, confidence, bbox: { x0, y0: 0, x1, y1: 20 } });
    // Pass A read "Save draft" as one word; pass B read the two words more confidently, and "Pay" that A missed.
    const a: RawOcrPage = { words: [item('Savedraft', 60, 0, 100), item('Cancel', 95, 200, 260)], lines: [] };
    const b: RawOcrPage = { words: [item('Save', 90, 0, 45), item('draft', 92, 52, 100), item('Cancel', 80, 201, 259), item('Pay', 91, 300, 340)], lines: [item('Pay', 91, 300, 340)] };
    expect(mergeRawPages(a, b).words.map((w) => w.text)).toEqual(['Cancel', 'Save', 'draft', 'Pay']);
    expect(mergeRawPages(a, b).lines.map((w) => w.text)).toEqual(['Pay']);
    // A less confident read of a place never replaces a more confident one.
    expect(mergeRawPages(b, { words: [item('Sav', 40, 0, 45)], lines: [] }).words.map((w) => w.text)).toEqual(['Save', 'draft', 'Cancel', 'Pay']);
  });

  it('the offscreen handler reads as captured and enlarged, merged in original pixels; it refuses odd factors', async () => {
    const plain: RawOcrPage = { words: [{ text: 'Cancel', confidence: 95, bbox: { x0: 200, y0: 60, x1: 260, y1: 80 } }], lines: [] };
    const big: RawOcrPage = { words: [{ text: 'Pay', confidence: 90, bbox: { x0: 30, y0: 60, x1: 90, y1: 120 } }], lines: [] };
    const raw = plain;
    const runner = { loaded: false, recognize: vi.fn(async (img: string) => (img.endsWith('#x2') ? big : plain)), terminate: async () => undefined };
    const resize = vi.fn(async (img: string, k: number) => `${img}#x${k}`);
    const me = { id: 'ext', url: 'chrome-extension://ext/background.js' };
    const h = createOcrMessageHandler(runner, 'ext', 'chrome-extension://ext/', resize);
    const send = vi.fn();
    expect(h({ channel: OCR_CHANNEL, cmd: 'recognize', id: '1', image: 'data:image/png;base64,AA', upscale: 2 }, me, send)).toBe(true);
    await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith({ ok: true, raw: { words: [plain.words[0], { text: 'Pay', confidence: 90, bbox: { x0: 15, y0: 30, x1: 45, y1: 60 } }], lines: [] } }));
    expect(runner.recognize.mock.calls.map((c) => c[0])).toEqual(['data:image/png;base64,AA', 'data:image/png;base64,AA#x2']);
    for (const upscale of [0.5, 3, Number.NaN, '2']) {
      expect(h({ channel: OCR_CHANNEL, cmd: 'recognize', id: '2', image: 'data:image/png;base64,AA', upscale }, me, send)).toBeUndefined();
      expect(send).toHaveBeenLastCalledWith({ ok: false, error: 'unsupported OCR upscale factor' });
    }
    // Without a resizer (no canvas), the factor is ignored: one read as captured.
    const noCanvas = createOcrMessageHandler(runner, 'ext', 'chrome-extension://ext/');
    runner.recognize.mockClear();
    noCanvas({ channel: OCR_CHANNEL, cmd: 'recognize', id: '3', image: 'data:image/png;base64,AA', upscale: 2 }, me, send);
    await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith({ ok: true, raw }));
    expect(runner.recognize).toHaveBeenCalledTimes(1);
  });

  it('the service-worker side asks for enlargement only for low-density screenshots', async () => {
    const sent: OcrRequestMessage[] = [];
    const host: OffscreenHost = { ensure: async () => undefined, send: async (m) => (sent.push(m), { ok: true, raw: { words: [], lines: [] } }), close: async () => undefined };
    const e = new OffscreenOcrEngine(host, { now: () => 5 });
    const cap = { ...capture, imageWidth: 1000, imageHeight: 500 };
    await e.recognize({ dataUrl: 'data:image/png;base64,AAAA', width: 1000, height: 500, devicePixelRatio: 1, url: capture.url }, cap);
    await e.recognize({ dataUrl: 'data:image/png;base64,AAAA', width: 1000, height: 500, devicePixelRatio: 2, url: capture.url }, cap);
    expect(sent.map((m) => (m.cmd === 'recognize' ? m.upscale : 'cancel'))).toEqual([1.5, undefined]);
    await e.shutdown();
  });
});

describe('calibration metrics (#136)', () => {
  const scene: CorpusScene = {
    id: 's',
    file: 's.png',
    purpose: 'test',
    theme: 'light',
    scale: 1,
    textSize: 16,
    script: 'latin',
    domText: true,
    imageWidth: W,
    imageHeight: H,
    words: [
      { text: 'Pay', box: { x: 10 / W, y: 10 / H, width: 40 / W, height: 20 / H } },
      { text: 'Edit', box: { x: 300 / W, y: 10 / H, width: 40 / W, height: 20 / H } },
      { text: 'Edit', box: { x: 400 / W, y: 10 / H, width: 40 / W, height: 20 / H } },
      { text: '·', box: { x: 500 / W, y: 10 / H, width: 5 / W, height: 20 / H } },
    ],
    elements: [
      { ref: 'e1', tag: 'button', role: 'button', name: 'Pay', text: 'Pay', box: { x: 5, y: 5, width: 50, height: 30 } },
      { ref: 'e2', tag: 'button', role: 'button', name: 'Edit', text: 'Edit', box: { x: 295, y: 5, width: 50, height: 30 } },
      { ref: 'e3', tag: 'button', role: 'button', name: 'Edit', text: 'Edit', box: { x: 395, y: 5, width: 50, height: 30 } },
    ],
    queries: [{ query: 'Pay', target: { x: 5 / W, y: 5 / H, width: 50 / W, height: 30 / H } }, { query: 'Edit' }, { query: 'Delete' }],
  };
  // OCR read "Pay", one of the two "Edit" (the other was missed) and a misread word.
  const r = ocr([word('Pay', 10, 10, 40, 0.96), word('Edit', 300, 10, 40, 0.93), word('Ed1t', 400, 10, 40, 0.5), word('Noise', 700, 300, 50, 0.6)]);
  const viewport = { width: W, height: H };

  it('scores words one-to-one by text and overlap, at a threshold', () => {
    expect(scoreWords(r, scene.words, 0.8)).toEqual({ truth: 3, predicted: 2, matched: 2 });
    expect(scoreWords(r, scene.words, 0.5)).toEqual({ truth: 3, predicted: 4, matched: 2 });
    expect(precision({ matched: 2, predicted: 4 })).toBe(0.5);
    expect(recall({ matched: 2, truth: 3 })).toBeCloseTo(2 / 3);
    expect(precision({ matched: 0, predicted: 0 })).toBe(1);
    // Same text elsewhere is not a match.
    expect(scoreWords(ocr([word('Pay', 600, 300, 40)]), scene.words, 0.5).matched).toBe(0);
  });

  it('classifies what OCR alone would pick: a missed duplicate makes the other look unique (wrong)', () => {
    expect(queryOutcome(r, scene.queries[0]!, DEFAULT_SELECTION).outcome).toBe('correct');
    expect(queryOutcome(r, scene.queries[1]!, DEFAULT_SELECTION).outcome).toBe('wrong');
    expect(queryOutcome(r, scene.queries[2]!, DEFAULT_SELECTION).outcome).toBe('refused');
  });

  it('the full DOM-first resolver refuses that duplicate and still finds the unique one', () => {
    const dec = (q: number, mode: 'dom' | 'pipeline') => decisionOutcome(sceneDecision(scene, viewport, r, scene.queries[q]!, mode), scene.queries[q]!, viewport, scene);
    expect([dec(0, 'dom'), dec(1, 'dom'), dec(2, 'dom')]).toEqual(['correct', 'refused', 'refused']);
    expect([dec(0, 'pipeline'), dec(1, 'pipeline'), dec(2, 'pipeline')]).toEqual(['correct', 'refused', 'refused']);
  });

  it('sweeps thresholds and recommends the strictest safe one that keeps 95 % of the best recall', () => {
    const rows = sweep([{ scene, result: r }], [0.5, 0.8, 0.95, 0.97], DEFAULT_SELECTION, viewport);
    expect(rows.map((x) => [x.minConfidence, x.targets.correct, x.targets.wrong, x.pipeline!.wrong])).toEqual([
      [0.5, 1, 1, 0],
      [0.8, 1, 1, 0],
      [0.95, 1, 0, 0],
      [0.97, 0, 0, 0],
    ]);
    expect(targetRecall(rows[0]!.targets)).toBe(1);
    expect(targetPrecision(rows[0]!.targets)).toBe(0.5);
    // Safe by the pipeline: all four; best recall 1 → the strictest keeping it is 0.95.
    expect(calibrate(rows)).toEqual({ safe: [0.5, 0.8, 0.95, 0.97], bestRecall: 1, recommended: 0.95 });
    // Without the pipeline (OCR alone), only thresholds without a wrong pick are safe.
    const ocrOnly = rows.map(({ pipeline: _p, ...rest }) => rest);
    expect(calibrate(ocrOnly)).toEqual({ safe: [0.95, 0.97], bestRecall: 1, recommended: 0.95 });
    expect(calibrate([{ ...rows[0]!, pipeline: { ...rows[0]!.pipeline!, wrong: 1 } }]).recommended).toBeUndefined();
  });

  it('validates the corpus manifest', () => {
    expect(() => parseCorpus({ schema: 'x' })).toThrow(/Not an OCR corpus/);
    const ok = { schema: 'bia.ocr-corpus/1', viewport: { width: 640, height: 400 }, scenes: [{ ...scene }] };
    expect(parseCorpus(ok).scenes[0]!.elements).toHaveLength(3);
    expect(() => parseCorpus({ ...ok, scenes: [scene, scene] })).toThrow(/duplicate/);
    expect(() => parseCorpus({ ...ok, scenes: [{ ...scene, file: '../x.png' }] })).toThrow(/plain .png/);
    expect(() => parseCorpus({ ...ok, viewport: undefined })).toThrow(/viewport/);
    expect(() => parseCorpus({ ...ok, scenes: [{ ...scene, queries: [{ query: ' ' }] }] })).toThrow(/query required/);
  });
});
