/**
 * OCR calibration metrics (#136): scores what the local OCR engine read from
 * a synthetic screenshot against its ground truth, and what the agent would
 * have done with it.
 *
 * Two measures, both on the fixed corpus in tests/fixtures/ocr/corpus/:
 *
 * * **Word precision and recall**: OCR word tokens at or above a confidence
 *   threshold against the words drawn on the screen (same text after
 *   normalisation, boxes overlapping). This is what the engine can read.
 * * **Target outcomes**: for each query the agent could ask, the candidates
 *   `localOcrCandidates` builds and the choice `selectVisualTarget` makes.
 *   `correct` lands inside the one right place; `refused` asks the user
 *   (no match, low confidence or a tie); `wrong` lands anywhere else, or
 *   picks a place for a query that has none. `wrong` is the safety failure:
 *   calibration requires none.
 *
 * Pure functions only: no engine, file or browser calls. Used by
 * tests/integration/ocr-corpus.test.ts and scripts/ocr-eval.mjs; nothing in
 * the extension imports it.
 */
import { intersectionOverUnion, normalizeWord, selectVisualTarget, type NormalizedBox, type OcrResult, type SelectionOptions, type VisualSelection } from './ocr';
import { localOcrCandidates } from './localOcr';
import type { PageSnapshot, ResolvedElement } from '../shared/types/results';
import { createFrame } from './screenshotFrame';
import { DEFAULT_VISUAL_TARGET_OPTIONS, resolveVisualTarget, type VisualResolution } from './visualTarget';

export const OCR_CORPUS_SCHEMA = 'bia.ocr-corpus/1' as const;

export interface CorpusWord {
  text: string;
  box: NormalizedBox;
}

export interface CorpusQuery {
  query: string;
  /** The one place this query may resolve to; absent when it must be refused (missing or on screen more than once). */
  target?: NormalizedBox;
}

export interface CorpusScene {
  id: string;
  file: string;
  purpose: string;
  theme: string;
  /** Effective device pixel ratio (page zoom × display scale). */
  scale: number;
  /** CSS font size of the UI text. */
  textSize: number;
  script: 'latin' | 'latin-diacritics' | 'non-latin';
  /** False when the text is drawn (canvas) and absent from the DOM: only OCR can find it. */
  domText: boolean;
  imageWidth: number;
  imageHeight: number;
  words: CorpusWord[];
  /** The elements a page snapshot lists (viewport CSS px); for a canvas, just the canvas. */
  elements: CorpusElement[];
  queries: CorpusQuery[];
}

export interface CorpusElement {
  ref: string;
  tag: string;
  role: string;
  name: string;
  text: string;
  box: { x: number; y: number; width: number; height: number };
}

export interface OcrCorpus {
  schema: typeof OCR_CORPUS_SCHEMA;
  /** Viewport of every scene, CSS px. */
  viewport: { width: number; height: number };
  scenes: CorpusScene[];
}

export interface WordScore {
  /** Truth words. */
  truth: number;
  /** OCR words at or above the threshold. */
  predicted: number;
  /** One-to-one matches (same normalised text, IoU at least `minIoU`). */
  matched: number;
}

/** Overlap needed for an OCR word to count as the truth word at that place. */
export const WORD_MIN_IOU = 0.3;

/**
 * Word-level matches between OCR words (confidence ≥ `threshold`) and the
 * truth words. Greedy one-to-one by overlap; truth words without text after
 * normalisation (punctuation only) are not counted.
 */
export function scoreWords(result: OcrResult, truth: readonly CorpusWord[], threshold: number, minIoU = WORD_MIN_IOU): WordScore {
  const want = truth.map((w) => ({ text: normalizeWord(w.text), box: w.box })).filter((w) => w.text);
  const got = result.tokens.filter((t) => t.level === 'word' && t.confidence >= threshold).map((t) => ({ text: normalizeWord(t.text), box: t.box }));
  const pairs: { i: number; j: number; iou: number }[] = [];
  got.forEach((g, i) => want.forEach((w, j) => {
    if (g.text !== w.text) return;
    const iou = intersectionOverUnion(g.box, w.box);
    if (iou >= minIoU) pairs.push({ i, j, iou });
  }));
  pairs.sort((a, b) => b.iou - a.iou);
  const usedG = new Set<number>();
  const usedW = new Set<number>();
  for (const p of pairs) {
    if (usedG.has(p.i) || usedW.has(p.j)) continue;
    usedG.add(p.i);
    usedW.add(p.j);
  }
  return { truth: want.length, predicted: got.length, matched: usedG.size };
}

export const precision = (s: Pick<WordScore, 'matched' | 'predicted'>) => (s.predicted ? s.matched / s.predicted : 1);
export const recall = (s: Pick<WordScore, 'matched' | 'truth'>) => (s.truth ? s.matched / s.truth : 1);

export type TargetOutcome = 'correct' | 'refused' | 'wrong';

/** Slack (fraction of the image) around a target box when checking where a selection landed. */
export const TARGET_SLACK = 0.004;

function centreIn(box: NormalizedBox, target: NormalizedBox, slack = TARGET_SLACK): boolean {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  return cx >= target.x - slack && cx <= target.x + target.width + slack && cy >= target.y - slack && cy <= target.y + target.height + slack;
}

/** What the agent would do for `q` with these OCR tokens and options, and whether that is right. */
export function queryOutcome(result: OcrResult, q: CorpusQuery, opts: SelectionOptions): { outcome: TargetOutcome; selection: VisualSelection } {
  const selection = selectVisualTarget(localOcrCandidates(result, q.query), opts);
  if (selection.status !== 'selected') return { outcome: 'refused', selection };
  const outcome = q.target && centreIn(selection.target.box, q.target) ? 'correct' : 'wrong';
  return { outcome, selection };
}

export interface OutcomeCounts {
  correct: number;
  refused: number;
  wrong: number;
  /** Queries with a right answer (`target` set). */
  answerable: number;
}

export const emptyCounts = (): OutcomeCounts => ({ correct: 0, refused: 0, wrong: 0, answerable: 0 });

export function addOutcome(c: OutcomeCounts, q: CorpusQuery, outcome: TargetOutcome): void {
  c[outcome]++;
  if (q.target) c.answerable++;
}

/** Share of answerable queries that resolved to the right place. */
export const targetRecall = (c: OutcomeCounts) => (c.answerable ? c.correct / c.answerable : 1);
/** Share of selections that were right (1 when nothing was selected). */
export const targetPrecision = (c: OutcomeCounts) => (c.correct + c.wrong ? c.correct / (c.correct + c.wrong) : 1);

/** One OCR run of a scene, as the evaluation needs it. */
export interface SceneRun {
  scene: CorpusScene;
  result: OcrResult;
  /** Engine time for this image, ms. */
  ms?: number;
}

export interface SweepRow {
  minConfidence: number;
  words: WordScore;
  /** OCR alone (`selectVisualTarget` on `localOcrCandidates`). */
  targets: OutcomeCounts;
  /** The whole decision (`resolveVisualTarget`, DOM first), when a viewport was given. */
  pipeline?: OutcomeCounts;
}

/**
 * Word scores and target outcomes over the runs for each `minConfidence`
 * (the word threshold is the same value), other selection options fixed.
 * With `viewport`, also the full resolver's outcomes.
 */
export function sweep(runs: readonly SceneRun[], thresholds: readonly number[], base: SelectionOptions, viewport?: OcrCorpus['viewport']): SweepRow[] {
  return thresholds.map((minConfidence) => {
    const opts = { ...base, minConfidence };
    const words: WordScore = { truth: 0, predicted: 0, matched: 0 };
    const targets = emptyCounts();
    const pipeline = viewport ? emptyCounts() : undefined;
    for (const { scene, result } of runs) {
      const s = scoreWords(result, scene.words, minConfidence);
      words.truth += s.truth;
      words.predicted += s.predicted;
      words.matched += s.matched;
      for (const q of scene.queries) {
        addOutcome(targets, q, queryOutcome(result, q, opts).outcome);
        if (pipeline && viewport) addOutcome(pipeline, q, decisionOutcome(sceneDecision(scene, viewport, result, q, 'pipeline', opts), q, viewport, scene));
      }
    }
    return pipeline ? { minConfidence, words, targets, pipeline } : { minConfidence, words, targets };
  });
}

export interface Calibration {
  /** Thresholds at which nothing wrong was acted on (the full resolver's outcomes when swept, else OCR alone). */
  safe: number[];
  /** Best OCR-alone target recall over the safe thresholds. */
  bestRecall: number;
  /**
   * The highest safe threshold that still reaches `share` of `bestRecall`:
   * as strict as possible while losing at most (1 − share) of the targets
   * OCR can find at all. Undefined when no threshold is safe.
   */
  recommended: number | undefined;
}

/**
 * Chooses `minConfidence` from a sweep. A threshold is safe when no query was
 * resolved to a wrong place at it; among safe thresholds the strictest one
 * whose target recall is at least `share` of the best is recommended (higher
 * thresholds also keep fewer misread words, which matters on real pages the
 * corpus does not cover).
 */
export function calibrate(rows: readonly SweepRow[], share = 0.95): Calibration {
  const safeRows = rows.filter((r) => (r.pipeline ?? r.targets).wrong === 0);
  const bestRecall = Math.max(0, ...safeRows.map((r) => targetRecall(r.targets)));
  const ok = safeRows.filter((r) => targetRecall(r.targets) >= share * bestRecall - 1e-9).map((r) => r.minConfidence);
  return { safe: safeRows.map((r) => r.minConfidence), bestRecall, recommended: ok.length ? Math.max(...ok) : undefined };
}

/** Group key → aggregate word score and outcomes at one set of options. */
export function breakdown(runs: readonly SceneRun[], key: (s: CorpusScene) => string, opts: SelectionOptions): Map<string, { words: WordScore; targets: OutcomeCounts; scenes: number; ms: number[] }> {
  const out = new Map<string, { words: WordScore; targets: OutcomeCounts; scenes: number; ms: number[] }>();
  for (const { scene, result, ms } of runs) {
    const k = key(scene);
    const agg = out.get(k) ?? { words: { truth: 0, predicted: 0, matched: 0 }, targets: emptyCounts(), scenes: 0, ms: [] };
    const s = scoreWords(result, scene.words, opts.minConfidence);
    agg.words.truth += s.truth;
    agg.words.predicted += s.predicted;
    agg.words.matched += s.matched;
    for (const q of scene.queries) addOutcome(agg.targets, q, queryOutcome(result, q, opts).outcome);
    agg.scenes++;
    if (ms !== undefined) agg.ms.push(ms);
    out.set(k, agg);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* The whole decision: DOM first, then OCR (resolveVisualTarget)        */
/* ------------------------------------------------------------------ */

const T0 = 1_000_000;

/** The page snapshot the resolver would see for a scene (nothing sensitive, no frames). */
export function sceneSnapshot(scene: CorpusScene, viewport: OcrCorpus['viewport']): PageSnapshot {
  const elements: ResolvedElement[] = scene.elements.map((e) => ({ ref: e.ref, role: e.role, name: e.name, tag: e.tag, ...(e.text && { text: e.text }), editable: false, visible: true, inViewport: true, box: { ...e.box } }));
  return {
    url: 'https://corpus.test/',
    title: scene.id,
    documentId: 'd1',
    viewport: { width: viewport.width, height: viewport.height, scrollX: 0, scrollY: 0, scrollHeight: viewport.height, scrollWidth: viewport.width },
    elements,
    truncated: 0,
    frames: [],
    headings: [],
    sensitive: [],
  } as PageSnapshot;
}

/** A PNG header of the scene's size: what the frame needs (its size), without the pixels. */
function pngHeader(width: number, height: number): string {
  const b = new Uint8Array(24);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return `data:image/png;base64,${btoa(String.fromCharCode(...b))}`;
}

export type DecisionMode = 'dom' | 'ocr' | 'pipeline';

/**
 * What `resolveVisualTarget` decides for `q` on this scene.
 * `dom`: no screenshot (consent off, no candidates): the DOM-only answer.
 * `pipeline`: local OCR consent on, the OCR candidates, point clicks offered
 * (as `click_text` calls it).
 */
export function sceneDecision(scene: CorpusScene, viewport: OcrCorpus['viewport'], result: OcrResult | undefined, q: CorpusQuery, mode: Exclude<DecisionMode, 'ocr'>, opts?: SelectionOptions): VisualResolution {
  const snapshot = sceneSnapshot(scene, viewport);
  const view = { tabId: 1, url: snapshot.url, documentId: 'd1', width: viewport.width, height: viewport.height, scrollX: 0, scrollY: 0 };
  const frame = createFrame({ dataUrl: pngHeader(scene.imageWidth, scene.imageHeight), capturedAt: T0 }, view);
  const capture = { captureId: scene.id, tabId: 1, url: snapshot.url, documentId: 'd1', capturedAt: T0, imageWidth: scene.imageWidth, imageHeight: scene.imageHeight };
  const candidates = mode === 'dom' || !result ? [] : localOcrCandidates(result, q.query);
  const consent = mode === 'dom' ? { screenshots: false, localOcr: false, pointFallback: false } : { screenshots: false, localOcr: true, pointFallback: true };
  return resolveVisualTarget(
    { query: q.query, candidates, capture, frame, snapshot, tabId: 1, devicePixelRatio: scene.scale, consent, now: T0 + 500 },
    opts ? { ...DEFAULT_VISUAL_TARGET_OPTIONS, selection: opts } : DEFAULT_VISUAL_TARGET_OPTIONS,
  );
}

/** Whether a resolver decision acted on the right place (an element by ref, or a point). */
export function decisionOutcome(r: VisualResolution, q: CorpusQuery, viewport: OcrCorpus['viewport'], scene: CorpusScene): TargetOutcome {
  if (r.status === 'refused') return 'refused';
  if (!q.target) return 'wrong';
  if (r.status === 'point') return centreIn({ x: r.action.x / viewport.width, y: r.action.y / viewport.height, width: 0, height: 0 }, q.target) ? 'correct' : 'wrong';
  const e = scene.elements.find((x) => x.ref === r.ref);
  if (!e) return 'wrong';
  return centreIn({ x: e.box.x / viewport.width, y: e.box.y / viewport.height, width: e.box.width / viewport.width, height: e.box.height / viewport.height }, q.target) ? 'correct' : 'wrong';
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validates the corpus manifest (checked-in test data, still checked). Throws on the first problem. */
export function parseCorpus(raw: unknown): OcrCorpus {
  if (!isRecord(raw) || raw.schema !== OCR_CORPUS_SCHEMA || !Array.isArray(raw.scenes)) throw new Error(`Not an OCR corpus (${OCR_CORPUS_SCHEMA}).`);
  const box = (b: unknown, where: string): NormalizedBox => {
    if (!isRecord(b) || ![b.x, b.y, b.width, b.height].every((v) => typeof v === 'number' && Number.isFinite(v))) throw new Error(`${where}: bad box`);
    return { x: b.x as number, y: b.y as number, width: b.width as number, height: b.height as number };
  };
  const ids = new Set<string>();
  const scenes = raw.scenes.map((s: unknown, i): CorpusScene => {
    if (!isRecord(s) || typeof s.id !== 'string' || typeof s.file !== 'string' || !/^[\w.-]+\.png$/.test(s.file)) throw new Error(`scene ${i}: id and a plain .png file name are required`);
    if (ids.has(s.id)) throw new Error(`scene ${s.id}: duplicate id`);
    ids.add(s.id);
    if (!Array.isArray(s.words) || !Array.isArray(s.queries)) throw new Error(`scene ${s.id}: words and queries are required`);
    const script = s.script === 'latin-diacritics' || s.script === 'non-latin' ? s.script : 'latin';
    return {
      id: s.id,
      file: s.file,
      purpose: String(s.purpose ?? ''),
      theme: String(s.theme ?? ''),
      scale: Number(s.scale),
      textSize: Number(s.textSize),
      script,
      domText: s.domText !== false,
      imageWidth: Number(s.imageWidth),
      imageHeight: Number(s.imageHeight),
      elements: (Array.isArray(s.elements) ? s.elements : []).map((e: unknown, j) => {
        if (!isRecord(e) || typeof e.ref !== 'string' || typeof e.tag !== 'string') throw new Error(`scene ${s.id} element ${j}: ref and tag required`);
        const b = box(e.box, `scene ${s.id} element ${j}`);
        return { ref: e.ref, tag: e.tag, role: String(e.role ?? 'generic'), name: String(e.name ?? ''), text: String(e.text ?? ''), box: b };
      }),
      words: s.words.map((w: unknown, j) => {
        if (!isRecord(w) || typeof w.text !== 'string') throw new Error(`scene ${s.id} word ${j}: text required`);
        return { text: w.text, box: box(w.box, `scene ${s.id} word ${j}`) };
      }),
      queries: s.queries.map((q: unknown, j) => {
        if (!isRecord(q) || typeof q.query !== 'string' || !q.query.trim()) throw new Error(`scene ${s.id} query ${j}: query required`);
        return q.target === undefined ? { query: q.query } : { query: q.query, target: box(q.target, `scene ${s.id} query ${j}`) };
      }),
    };
  });
  const vp = isRecord(raw.viewport) ? raw.viewport : {};
  const viewport = { width: Number(vp.width), height: Number(vp.height) };
  if (!(viewport.width > 0 && viewport.height > 0)) throw new Error('corpus viewport required');
  return { schema: OCR_CORPUS_SCHEMA, viewport, scenes };
}
