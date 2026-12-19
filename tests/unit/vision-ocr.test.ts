import { describe, expect, it } from 'vitest';
import {
  boxProblem,
  fromImagePixels,
  intersectionOverUnion,
  OCR_SCHEMA,
  ocrCandidates,
  selectVisualTarget,
  toImagePixels,
  validateOcrResult,
  type CaptureIdentity,
  type VisualCandidate,
} from '../../src/vision/ocr';

const capture: CaptureIdentity = { captureId: 'cap-1', tabId: 7, url: 'https://example.test/form', documentId: 'doc-1', capturedAt: 1000, imageWidth: 2000, imageHeight: 1000 };
const token = (text: string, box: unknown, confidence: unknown = 0.95) => ({ text, box, confidence, level: 'word' });
const result = (over: Record<string, unknown> = {}) => ({
  schema: OCR_SCHEMA,
  engine: { name: 'synthetic-ocr', version: '1.2.3', local: true },
  capture,
  completedAt: 1200,
  tokens: [token('Continue', { x: 0.4, y: 0.8, width: 0.1, height: 0.03 })],
  ...over,
});

describe('OCR result contract (#16)', () => {
  it('accepts a well-formed result for the expected capture', () => {
    const v = validateOcrResult(result(), capture);
    expect(v).toEqual({
      ok: true,
      dropped: [],
      result: {
        schema: OCR_SCHEMA,
        engine: { name: 'synthetic-ocr', version: '1.2.3', local: true },
        capture,
        completedAt: 1200,
        tokens: [{ text: 'Continue', box: { x: 0.4, y: 0.8, width: 0.1, height: 0.03 }, confidence: 0.95, level: 'word' }],
      },
    });
  });

  it.each([
    [{ schema: 'other/1' }, /unknown schema/],
    [{ engine: { name: 'x', local: true } }, /engine name, version/],
    [{ engine: { name: 'x', version: '1' } }, /engine name, version/],
    [{ capture: { ...capture, captureId: 'cap-2' } }, /another screenshot/],
    [{ capture: { ...capture, tabId: 8 } }, /another tab or page/],
    [{ capture: { ...capture, url: 'https://example.test/other' } }, /another tab or page/],
    [{ capture: { ...capture, documentId: 'doc-2' } }, /reloaded or navigated/],
    [{ capture: { ...capture, imageWidth: 1000 } }, /another size/],
    [{ capture: { captureId: 'cap-1' } }, /capture identity is incomplete/],
    [{ completedAt: 999 }, /before the capture/],
    [{ tokens: 'Continue' }, /tokens must be a list/],
  ])('rejects a bad header %#', (over, error) => {
    const v = validateOcrResult(result(over), capture);
    expect(v.ok).toBe(false);
    expect(!v.ok && v.error).toMatch(error);
  });

  it('rejects non-objects and too many tokens', () => {
    expect(validateOcrResult(null, capture).ok).toBe(false);
    expect(validateOcrResult(result({ tokens: Array.from({ length: 3 }, () => token('a', { x: 0, y: 0, width: 0.1, height: 0.1 })) }), capture, { maxTokens: 2, maxTextLength: 10, edgeTolerance: 0, minSide: 0.001 }).ok).toBe(false);
  });

  it('drops malformed geometry and confidence instead of repairing them', () => {
    const v = validateOcrResult(
      result({
        tokens: [
          token('ok', { x: 0.1, y: 0.1, width: 0.1, height: 0.05 }),
          token('pixels', { x: 800, y: 400, width: 200, height: 30 }),
          token('negative', { x: -0.2, y: 0.1, width: 0.1, height: 0.1 }),
          token('flat', { x: 0.1, y: 0.1, width: 0, height: 0.1 }),
          token('nan', { x: Number.NaN, y: 0.1, width: 0.1, height: 0.1 }),
          token('nobox', undefined),
          token('percent', { x: 0.1, y: 0.1, width: 0.1, height: 0.1 }, 87),
          token('negconf', { x: 0.1, y: 0.1, width: 0.1, height: 0.1 }, -0.1),
          token('   ', { x: 0.1, y: 0.1, width: 0.1, height: 0.1 }),
          token('edge', { x: 0.9, y: 0.9, width: 0.1005, height: 0.1 }), // rounding past the edge is tolerated
          'not a token',
        ],
      }),
      capture,
    );
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.result.tokens.map((t) => t.text)).toEqual(['ok', 'edge']);
    expect(v.dropped.map((d) => [d.index, d.reason])).toEqual([
      [1, 'box lies outside the image (expected 0..1)'],
      [2, 'box lies outside the image (expected 0..1)'],
      [3, 'box has no area'],
      [4, 'box values must be finite numbers'],
      [5, 'no box'],
      [6, 'confidence must be between 0 and 1'],
      [7, 'confidence must be between 0 and 1'],
      [8, 'empty text'],
      [10, 'not an object'],
    ]);
  });

  it('converts between normalised boxes and image pixels', () => {
    expect(toImagePixels({ x: 0.5, y: 0.25, width: 0.1, height: 0.1 }, capture)).toEqual({ x: 1000, y: 250, width: 200, height: 100 });
    expect(fromImagePixels({ x: 1000, y: 250, width: 200, height: 100 }, capture)).toEqual({ x: 0.5, y: 0.25, width: 0.1, height: 0.1 });
    expect(() => fromImagePixels({ x: 0, y: 0, width: 1, height: 1 }, { imageWidth: 0, imageHeight: 10 })).toThrow(RangeError);
    expect(boxProblem({ x: 0, y: 0, width: 1, height: 1 })).toBeUndefined();
  });
});

describe('visual target selection (#16)', () => {
  const cand = (label: string, x: number, confidence: number, extra: Partial<VisualCandidate> = {}): VisualCandidate => ({ label, box: { x, y: 0.5, width: 0.1, height: 0.04 }, confidence, source: 'ocr', ...extra });

  it('selects a single confident target', () => {
    expect(selectVisualTarget([cand('Continue', 0.4, 0.93), cand('Continue later', 0.7, 0.6)])).toMatchObject({ status: 'selected', target: { label: 'Continue', confidence: 0.93 } });
  });

  it('refuses low confidence', () => {
    expect(selectVisualTarget([cand('Contimue', 0.4, 0.62)])).toMatchObject({ status: 'low_confidence', best: { label: 'Contimue' }, reason: expect.stringContaining('below 0.8') });
  });

  it('refuses ties between different places, but not the same place seen twice', () => {
    const tie = selectVisualTarget([cand('Delete', 0.1, 0.95), cand('Delete', 0.6, 0.9)]);
    expect(tie).toMatchObject({ status: 'ambiguous', reason: expect.stringContaining('2 places') });
    expect(tie.status === 'ambiguous' && tie.candidates.map((c) => c.box.x)).toEqual([0.1, 0.6]);
    // OCR and DOM found the same button: one target.
    expect(selectVisualTarget([cand('Delete', 0.1, 0.95), cand('Delete', 0.105, 0.93, { source: 'dom', ref: 'e4' })])).toMatchObject({ status: 'selected' });
    expect(intersectionOverUnion({ x: 0, y: 0, width: 1, height: 1 }, { x: 2, y: 2, width: 1, height: 1 })).toBe(0);
  });

  it('ignores candidates with malformed geometry or confidence', () => {
    expect(selectVisualTarget([cand('A', 5, 0.99), { ...cand('B', 0.1, 0.9), confidence: Number.NaN }])).toEqual({ status: 'none', reason: 'Nothing on the screenshot matches.' });
    expect(selectVisualTarget([cand('A', 5, 0.99), cand('B', 0.1, 0.9)])).toMatchObject({ status: 'selected', target: { label: 'B' } });
    expect(selectVisualTarget([])).toMatchObject({ status: 'none' });
  });

  it('turns OCR tokens into candidates, discounting partial matches', () => {
    const v = validateOcrResult(
      result({ tokens: [token('Continue', { x: 0.1, y: 0.1, width: 0.1, height: 0.05 }, 0.9), token('Continue later', { x: 0.5, y: 0.1, width: 0.2, height: 0.05 }, 0.9), token('Back', { x: 0.8, y: 0.1, width: 0.1, height: 0.05 })] }),
      capture,
    );
    if (!v.ok) throw new Error(v.error);
    const c = ocrCandidates(v.result, ' CONTINUE ');
    expect(c.map((x) => [x.label, Number(x.confidence.toFixed(3))])).toEqual([
      ['Continue', 0.9],
      ['Continue later', 0.765],
    ]);
    expect(selectVisualTarget(c)).toMatchObject({ status: 'selected', target: { label: 'Continue' } });
    expect(ocrCandidates(v.result, '')).toEqual([]);
  });
});
