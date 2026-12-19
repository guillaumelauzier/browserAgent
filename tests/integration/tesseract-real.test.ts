// @vitest-environment node
/**
 * The bundled OCR engine for real (#3): Tesseract.js 7 with the packaged
 * English data (@tesseract.js-data/eng, 4.0.0_best_int), run in Node on a
 * synthetic PNG with known text (tests/fixtures/ocr/synthetic-buttons.png,
 * rendered by tests/fixtures/ocr/render-fixture.mjs). Same runner, mapping
 * and validation as the extension; only the worker/core come from the Node
 * build of the package instead of the extension's ocr/ folder. No network:
 * every file is read from node_modules.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createTesseractRunner } from '../../src/vision/ocrRunner';
import { LOCAL_VALIDATION_LIMITS, localOcrCandidates, rawToOcrResult } from '../../src/vision/localOcr';
import { validateOcrResult, type CaptureIdentity } from '../../src/vision/ocr';
import { readImageSize } from '../../src/vision/screenshotFrame';

const root = resolve(import.meta.dirname, '../..');
const png = `data:image/png;base64,${readFileSync(resolve(root, 'tests/fixtures/ocr/synthetic-buttons.png')).toString('base64')}`;
const runner = createTesseractRunner({ langPath: resolve(root, 'node_modules/@tesseract.js-data/eng/4.0.0_best_int') });
afterAll(() => runner.terminate());

describe('Tesseract.js on a synthetic image (real engine, Node)', () => {
  it('reads the known words with boxes where they were drawn, and yields one clear candidate', async () => {
    const size = readImageSize(png)!;
    expect(size).toEqual({ width: 520, height: 180 });
    const capture: CaptureIdentity = { captureId: 'synthetic', tabId: 1, url: 'https://example.test/', capturedAt: 1, imageWidth: size.width, imageHeight: size.height };
    const raw = await runner.recognize(png);
    const v = validateOcrResult(rawToOcrResult(raw, capture, 2), capture, LOCAL_VALIDATION_LIMITS);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const words = v.result.tokens.filter((t) => t.level === 'word').map((t) => t.text);
    expect(words).toEqual(expect.arrayContaining(['Synthetic', 'Pay', 'Cancel', '0000']));

    const pay = localOcrCandidates(v.result, 'Pay');
    expect(pay).toHaveLength(1);
    expect(pay[0]!.confidence).toBeGreaterThan(0.8);
    // "Pay" was drawn in the left box (x 30..~255 px at scale 1), right of "Synthetic", on the button row (y ~96..150).
    const cx = (pay[0]!.box.x + pay[0]!.box.width / 2) * size.width;
    const cy = (pay[0]!.box.y + pay[0]!.box.height / 2) * size.height;
    expect(cx).toBeGreaterThan(170);
    expect(cx).toBeLessThan(255);
    expect(cy).toBeGreaterThan(100);
    expect(cy).toBeLessThan(145);

    // "Synthetic" is on screen twice (heading and button): two candidates, which the resolver refuses as ambiguous.
    expect(localOcrCandidates(v.result, 'Synthetic')).toHaveLength(2);

    // Text that is not there gives nothing to click.
    expect(localOcrCandidates(v.result, 'Delete account')).toEqual([]);
  }, 60_000);
});
