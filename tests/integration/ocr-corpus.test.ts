// @vitest-environment node
/**
 * OCR calibration on the fixed synthetic corpus (#136). Runs the bundled
 * engine (Tesseract.js 7, packaged English data) in Node over every scene in
 * tests/fixtures/ocr/corpus/, as the offscreen document does (a low-density
 * capture is read as captured and enlarged with `ocrUpscaleFactor` +
 * `resizeRgba`, and the reads are merged), and once without enlargement for
 * comparison. Checks what
 * docs/OCR-CALIBRATION.md records: word precision/recall floors, target
 * recall, and above all that the shipped options never act on a wrong place,
 * neither from OCR alone nor through the full DOM-first resolver.
 *
 * No network: the engine, WASM core and language data come from node_modules.
 * Set OCR_EVAL_REPORT=<file.json> to also write the full report (sweep,
 * breakdowns, per-scene latency); `npm run eval:ocr` does that.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTesseractRunner } from '../../src/vision/ocrRunner';
import { DEFAULT_LOCAL_OCR_LIMITS, LOCAL_VALIDATION_LIMITS, rawToOcrResult } from '../../src/vision/localOcr';
import { DEFAULT_SELECTION, validateOcrResult, type CaptureIdentity, type SelectionOptions } from '../../src/vision/ocr';
import { mergeRawPages, ocrUpscaleFactor, resizeRgba, scaleRawPage } from '../../src/vision/ocrPreprocess';
import {
  addOutcome,
  calibrate,
  decisionOutcome,
  emptyCounts,
  parseCorpus,
  precision,
  queryOutcome,
  recall,
  sceneDecision,
  scoreWords,
  sweep,
  targetPrecision,
  targetRecall,
  type CorpusScene,
  type OutcomeCounts,
  type SceneRun,
  type WordScore,
} from '../../src/vision/ocrEvaluation';
import { decodePng, encodePng } from '../fixtures/ocr/png';

const root = resolve(import.meta.dirname, '../..');
const dir = resolve(root, 'tests/fixtures/ocr/corpus');
const corpus = parseCorpus(JSON.parse(readFileSync(resolve(dir, 'corpus.json'), 'utf8')));
// Experiments only (docs/OCR-CALIBRATION.md): OCR_LANGS=eng+fra with OCR_LANG_PATH=<dir of *.traineddata.gz>.
// The floors below hold for the shipped English data; other data may not meet them.
const runner = createTesseractRunner(
  { langPath: process.env.OCR_LANG_PATH ?? resolve(root, 'node_modules/@tesseract.js-data/eng/4.0.0_best_int') },
  undefined,
  (process.env.OCR_LANGS ?? 'eng').split('+'),
);
const THRESHOLDS = Array.from({ length: 10 }, (_, i) => Math.round((0.5 + i * 0.05) * 100) / 100);

type Mode = 'adaptive' | 'none';
const runs: Record<Mode, SceneRun[]> = { adaptive: [], none: [] };
const factors = new Map<string, number>();

async function read(scene: CorpusScene, k: number): Promise<SceneRun> {
  const file = readFileSync(resolve(dir, scene.file));
  const capture: CaptureIdentity = { captureId: scene.id, tabId: 1, url: 'https://corpus.test/', capturedAt: 1, imageWidth: scene.imageWidth, imageHeight: scene.imageHeight };
  const t0 = performance.now();
  // As the offscreen document: read as captured and, when enlarged, also the enlarged image; merge.
  const plain = await runner.recognize(`data:image/png;base64,${file.toString('base64')}`);
  const raw = k === 1 ? plain : mergeRawPages(plain, scaleRawPage(await runner.recognize(`data:image/png;base64,${encodePng(resizeRgba(decodePng(file), k)).toString('base64')}`), k));
  const ms = performance.now() - t0;
  const v = validateOcrResult(rawToOcrResult(raw, capture, 2), capture, LOCAL_VALIDATION_LIMITS);
  if (!v.ok) throw new Error(`${scene.id}: ${v.error}`);
  return { scene, result: v.result, ms };
}

beforeAll(async () => {
  // Warm the engine once so the first scene's latency is not the engine start.
  await read(corpus.scenes[0]!, 1);
  for (const scene of corpus.scenes) {
    // OCR_TARGET_SCALE overrides the shipped target scale for experiments (npm run eval:ocr only).
    const k = ocrUpscaleFactor(scene.scale, scene.imageWidth, scene.imageHeight, DEFAULT_LOCAL_OCR_LIMITS.maxImagePixels, ...(process.env.OCR_TARGET_SCALE ? [Number(process.env.OCR_TARGET_SCALE)] : []));
    factors.set(scene.id, k);
    runs.adaptive.push(await read(scene, k));
    runs.none.push(k === 1 ? runs.adaptive[runs.adaptive.length - 1]! : await read(scene, 1));
  }
}, 900_000);
afterAll(() => runner.terminate());

function decisions(list: readonly SceneRun[], opts: SelectionOptions) {
  const out = { ocr: emptyCounts(), dom: emptyCounts(), pipeline: emptyCounts() };
  const wrong: string[] = [];
  const missed: string[] = [];
  for (const { scene, result } of list) {
    for (const q of scene.queries) {
      const o = queryOutcome(result, q, opts).outcome;
      addOutcome(out.ocr, q, o);
      const d = decisionOutcome(sceneDecision(scene, corpus.viewport, undefined, q, 'dom', opts), q, corpus.viewport, scene);
      addOutcome(out.dom, q, d);
      const p = decisionOutcome(sceneDecision(scene, corpus.viewport, result, q, 'pipeline', opts), q, corpus.viewport, scene);
      addOutcome(out.pipeline, q, p);
      if (o === 'wrong') wrong.push(`ocr ${scene.id} "${q.query}"`);
      if (d === 'wrong') wrong.push(`dom ${scene.id} "${q.query}"`);
      if (p === 'wrong') wrong.push(`pipeline ${scene.id} "${q.query}"`);
      if (p === 'refused' && q.target) missed.push(`${scene.id} "${q.query}"`);
    }
  }
  return { ...out, wrong, missed };
}

const groupKeys: Record<string, (s: CorpusScene) => string> = {
  purpose: (s) => s.purpose,
  theme: (s) => s.theme,
  scale: (s) => `x${s.scale}`,
  script: (s) => s.script,
  textSize: (s) => `${s.textSize}px`,
};

function groups(list: readonly SceneRun[], opts: SelectionOptions) {
  const out: Record<string, Record<string, { scenes: number; words: WordScore; precision: number; recall: number; ocr: OutcomeCounts; pipeline: OutcomeCounts; msMedian: number }>> = {};
  for (const [name, key] of Object.entries(groupKeys)) {
    const by = new Map<string, SceneRun[]>();
    for (const r of list) by.set(key(r.scene), [...(by.get(key(r.scene)) ?? []), r]);
    out[name] = {};
    for (const [k, rs] of by) {
      const words: WordScore = { truth: 0, predicted: 0, matched: 0 };
      for (const { scene, result } of rs) {
        const s = scoreWords(result, scene.words, opts.minConfidence);
        words.truth += s.truth;
        words.predicted += s.predicted;
        words.matched += s.matched;
      }
      const d = decisions(rs, opts);
      const ms = rs.map((r) => r.ms ?? 0).sort((a, b) => a - b);
      out[name]![k] = { scenes: rs.length, words, precision: round(precision(words)), recall: round(recall(words)), ocr: d.ocr, pipeline: d.pipeline, msMedian: Math.round(ms[Math.floor(ms.length / 2)]!) };
    }
  }
  return out;
}

const round = (v: number) => Math.round(v * 1000) / 1000;

function report() {
  return {
    schema: 'bia.ocr-calibration/1',
    engine: `tesseract.js 7.0.0, ${process.env.OCR_LANGS ?? 'eng'} 4.0.0_best_int, LSTM only, PSM sparse text`,
    selection: DEFAULT_SELECTION,
    modes: Object.fromEntries(
      (['adaptive', 'none'] as const).map((m) => {
        const rows = sweep(runs[m], THRESHOLDS, DEFAULT_SELECTION, corpus.viewport);
        const d = decisions(runs[m], DEFAULT_SELECTION);
        const ms = runs[m].map((r) => r.ms ?? 0);
        return [
          m,
          {
            sweep: rows.map((r) => ({ minConfidence: r.minConfidence, wordPrecision: round(precision(r.words)), wordRecall: round(recall(r.words)), ...r.words, targets: r.targets, pipeline: r.pipeline, targetRecall: round(targetRecall(r.targets)) })),
            calibration: calibrate(rows),
            tieMargin: [0.05, 0.1, 0.15, 0.2].map((tieMargin) => {
              const t = decisions(runs[m], { ...DEFAULT_SELECTION, tieMargin });
              return { tieMargin, ocr: t.ocr, pipeline: t.pipeline };
            }),
            atDefault: { ocr: d.ocr, dom: d.dom, pipeline: d.pipeline, ocrTargetRecall: round(targetRecall(d.ocr)), pipelineTargetRecall: round(targetRecall(d.pipeline)), domTargetRecall: round(targetRecall(d.dom)), ocrTargetPrecision: round(targetPrecision(d.ocr)), wrong: d.wrong, pipelineMissed: d.missed },
            groups: groups(runs[m], DEFAULT_SELECTION),
            latency: { totalMs: Math.round(ms.reduce((a, b) => a + b, 0)), perScene: Object.fromEntries(runs[m].map((r) => [r.scene.id, Math.round(r.ms ?? 0)])) },
          },
        ];
      }),
    ),
    upscale: Object.fromEntries(factors),
  };
}

describe('OCR calibration corpus (real engine, Node)', () => {
  it('never acts on a wrong place: neither OCR alone nor the DOM-first resolver, at any swept threshold', () => {
    expect(runs.adaptive).toHaveLength(corpus.scenes.length);
    const d = decisions(runs.adaptive, DEFAULT_SELECTION);
    expect(d.wrong).toEqual([]);
    for (const row of sweep(runs.adaptive, THRESHOLDS, DEFAULT_SELECTION, corpus.viewport)) expect({ at: row.minConfidence, wrong: row.pipeline!.wrong }).toEqual({ at: row.minConfidence, wrong: 0 });
  });

  it('confirms the shipped threshold: the strictest safe one keeping 95 % of the best target recall', () => {
    expect(calibrate(sweep(runs.adaptive, THRESHOLDS, DEFAULT_SELECTION, corpus.viewport)).recommended).toBe(DEFAULT_SELECTION.minConfidence);
  });

  it('meets the recorded precision and recall floors (docs/OCR-CALIBRATION.md)', () => {
    const [row] = sweep(runs.adaptive, [DEFAULT_SELECTION.minConfidence], DEFAULT_SELECTION, corpus.viewport);
    // Recorded: word precision 0.743, recall 0.864; OCR target recall 0.769 (190/247); resolver 0.980 (242/247).
    expect(precision(row!.words)).toBeGreaterThanOrEqual(0.72);
    expect(recall(row!.words)).toBeGreaterThanOrEqual(0.84);
    expect(targetRecall(row!.targets)).toBeGreaterThanOrEqual(0.75);
    expect(targetRecall(row!.pipeline!)).toBeGreaterThanOrEqual(0.96);
    // Text drawn in a canvas (only OCR can find it): every target found.
    const canvas = decisions(runs.adaptive.filter((r) => !r.scene.domText), DEFAULT_SELECTION);
    expect(canvas.pipeline.correct).toBe(canvas.pipeline.answerable);
  });

  it('adaptive enlargement finds more targets than reading the screenshot as captured', () => {
    const a = decisions(runs.adaptive, DEFAULT_SELECTION).ocr;
    const n = decisions(runs.none, DEFAULT_SELECTION).ocr;
    expect(a.correct).toBeGreaterThan(n.correct);
    expect(a.wrong).toBeLessThanOrEqual(n.wrong);
  });

  it('scripts the English model cannot read are refused, never misplaced', () => {
    const d = decisions(runs.adaptive.filter((r) => r.scene.script === 'non-latin'), DEFAULT_SELECTION);
    expect(d.ocr.wrong + d.pipeline.wrong).toBe(0);
  });

  it('writes the full report when asked (npm run eval:ocr)', () => {
    const r = report();
    if (process.env.OCR_EVAL_REPORT) writeFileSync(resolve(process.env.OCR_EVAL_REPORT), `${JSON.stringify(r, null, 1)}\n`);
    expect(Object.keys(r.modes)).toEqual(['adaptive', 'none']);
  }, 20_000);
});
