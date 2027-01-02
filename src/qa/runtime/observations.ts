/**
 * Runtime samples and budget results as observations for the findings model
 * (#354). This is the adapter boundary: the shared contracts of #337, #344 and
 * #349 are not merged, so what the caller knows about the run is
 * {@link RunContext}, here and nowhere else.
 *
 * `observed` needs a definite signal: the browser or the site said so, or the
 * owner looked. Blank pixels are a `heuristic`. A check without an answer has
 * 0 attempts. Checks that passed are returned too.
 */
import type { RawObservation, Severity } from '../findings/contract';
import type { BudgetResult } from './budgets';
import { LIMITS, METRICS, type RuntimeSample, type RuntimeTarget } from './contract';
import { assetName } from './sample';

export interface RunContext {
  projectKey: string;
  runId: string;
  /** Unique within the run: observation IDs start with it. */
  checkId: string;
  /** Stable name of the page, such as `gallery-page`, for what belongs to no declared part. */
  area: string;
  /** Address of the page; only its route template is kept. */
  url: string;
  userState: string;
  audience: RawObservation['audience'];
  locale?: string;
}

/** A visual check the owner approved and answered. Decides what pixels cannot. */
export interface OwnerVisualCheck {
  component: string;
  rule: 'canvas-draws' | 'component-ready' | 'stays-still';
  outcome: 'pass' | 'fail';
}

interface Rule {
  title: string;
  /** Part of the fingerprint: one wording per rule, for passes as well. */
  failure: string;
  expected: string;
  severity: Severity;
  why: string;
  accessibility?: boolean;
}

const RULES = {
  'canvas-draws': { title: 'Canvas shows nothing', failure: 'The canvas is on the page but shows nothing', expected: 'The canvas shows its drawing', severity: 'high', why: 'Visitors see an empty area' },
  'component-ready': { title: 'Component reports a failure', failure: 'The component reports that it failed', expected: 'The component reports that it is ready', severity: 'high', why: 'The site itself says the component does not work' },
  'webgl-context-recovers': { title: 'Graphics context is lost', failure: 'The WebGL context was lost and did not come back', expected: 'The WebGL context stays or is restored', severity: 'high', why: 'The drawing disappears until the page is reloaded' },
  'image-loads': { title: 'Image is broken', failure: 'The image did not load', expected: 'The image is shown', severity: 'medium', why: 'Content is missing' },
  'font-loads': { title: 'Web font is missing', failure: 'A web font did not load', expected: 'Every font the page uses loads', severity: 'low', why: 'Text is readable in a fallback font' },
  'video-plays': { title: 'Video does not play', failure: 'The video does not play although it should', expected: 'The video plays without a long stop', severity: 'medium', why: 'Content is missing' },
  'captions-available': { title: 'Video has no captions', failure: 'The video has no working captions', expected: 'The video offers captions or subtitles', severity: 'high', why: 'People who cannot hear the video miss its content', accessibility: true },
  'stays-still': { title: 'Movement ignores reduced motion', failure: 'The component keeps moving although reduced motion is preferred', expected: 'Nothing keeps moving when reduced motion is preferred', severity: 'medium', why: 'Movement can make people unwell', accessibility: true },
  'files-load': { title: 'Page files are missing', failure: 'A file the page needs did not load', expected: 'Every script, style and other page file loads', severity: 'high', why: 'Parts of the page may not work' },
  'review-request-error': { title: 'Review HTTP errors from page requests', failure: 'A fetch or XHR request returned an HTTP error', expected: 'Requests needed by the journey return the expected response', severity: 'medium', why: 'A failed request may interrupt the journey' },
  'no-uncaught-errors': { title: 'Script errors are not caught', failure: 'A script error is not caught', expected: 'No uncaught script error', severity: 'medium', why: 'The script stops at the error' },
} as const satisfies Record<string, Rule>;
type RuleName = keyof typeof RULES;

type Outcome = { result: 'pass' | 'fail' | 'unknown'; actual: string; basis?: 'observed' | 'heuristic' };
const pass = (actual: string): Outcome => ({ result: 'pass', actual });
const fail = (actual: string): Outcome => ({ result: 'fail', actual });
const guess = (actual: string): Outcome => ({ result: 'fail', actual, basis: 'heuristic' });
const unknown = (actual: string): Outcome => ({ result: 'unknown', actual });

const HIDDEN = 'The page was in the background during the check.';
const listed = (names: readonly string[]) => names.slice(0, 10).join(', ') + (names.length > 10 ? ` and ${names.length - 10} more` : '');

function canvasOutcome(sample: RuntimeSample, i: number, target: RuntimeTarget): Outcome {
  const t = sample.targets[i]!;
  if (t.signal === 'failed') return fail('The site’s own signal says the canvas failed.');
  if (t.signal === 'ready') return pass('The site’s own signal says the canvas is ready.');
  if (sample.hidden) return unknown(HIDDEN);
  switch (t.pixels) {
    case 'drawn':
      return { ...pass('The canvas has pixels of different colours.'), basis: 'heuristic' };
    case 'empty':
      return guess('The canvas has no width or height. This alone does not prove a failure.');
    case 'uniform':
      return target.webgl ? unknown('The canvas read as one colour, which is normal for a WebGL canvas. A site signal or a visual check by the owner is needed.') : guess('All sampled pixels have one colour. This alone does not prove a failure.');
    case 'unreadable':
      return unknown('The browser does not let the pixels be read, because the canvas holds content from another site.');
    default:
      return unknown('The element is not a canvas.');
  }
}

function contextOutcome(sample: RuntimeSample, events: RuntimeSample['contextEvents']): Outcome {
  const last = events.at(-1);
  if (!last) return pass('No loss of the context was seen during the check.');
  if (last.type === 'restored') return pass('The context was lost and came back during the check. Whether the drawing came back too was not measured here.');
  return sample.window.toMs - last.at >= LIMITS.recoverMs ? fail('The browser reported the loss of the context and no recovery.') : unknown('The context was lost just before the check ended.');
}

function imageOutcome(images: RuntimeSample['images']): Outcome {
  const names = (state: string) => images.filter((i) => i.state === state).map((i) => assetName(i.asset));
  if (names('broken').length) return fail(`Finished loading without a picture: ${listed(names('broken'))}.`);
  if (!images.length) return unknown('No image was found.');
  return names('loading').length ? unknown('At least one image was still loading when the check ended.') : pass('Every observed image has a picture.');
}

function videoOutcome(sample: RuntimeSample, v: RuntimeSample['videos'][number] | undefined, expected: boolean): Outcome | undefined {
  if (!v) return expected ? unknown('No video was found.') : undefined;
  if (v.errorCode) return fail(`The browser reported media error ${v.errorCode}.`);
  if (v.stalledMs >= LIMITS.stallMs) return fail(`Playback had no data for ${Math.round(v.stalledMs)} ms while it should have been playing.`);
  if (v.progressed || v.ended) return pass('The video played during the check.');
  if (!expected) return undefined;
  if (sample.hidden) return unknown(HIDDEN);
  if (v.readyState >= 3 && v.paused) return guess('The video has data but is paused. The browser’s rules for automatic playback can cause this.');
  return unknown('The check was too short to tell whether the video plays.');
}

function captionsOutcome(v: RuntimeSample['videos'][number] | undefined): Outcome {
  if (!v) return unknown('No video was found.');
  if (!v.captionTracks) return fail('The video has no captions or subtitles track.');
  return v.captionErrors >= v.captionTracks ? fail('The captions file did not load.') : pass('The video has a captions or subtitles track. Its text was not checked.');
}

function motionOutcome(sample: RuntimeSample, i: number, target: RuntimeTarget): Outcome {
  if (!sample.reducedMotion) return unknown('The browser did not ask for reduced motion during this check.');
  const video = sample.videos.some((v) => v.target === i && v.progressed && !v.paused);
  const { moving } = sample.targets[i]!;
  if (moving || video) return fail(moving ? `${moving} animations were still running at the end of the check.` : 'The video was still playing at the end of the check.');
  return target.kind === 'canvas' ? unknown('Movement drawn on a canvas cannot be seen by this check. A visual check by the owner is needed.') : pass('No animation was running at the end of the check.');
}

function filesOutcome(sample: RuntimeSample): Outcome {
  const { failed, seen } = sample.assets;
  if (failed.length) return fail(`Did not load: ${listed(failed.map(assetName))}.`);
  const timing = sample.sources.find((s) => s.source === 'resource');
  return !timing?.supported || timing.dropped || !seen ? unknown('Resource timing was missing or incomplete.') : pass(`None of ${seen} observed files reported a failure.`);
}

export const contextText = (s: RuntimeSample) => {
  const unsupported = s.sources.filter((x) => !x.supported).map((x) => x.source);
  const dropped = s.sources.filter((x) => x.dropped).map((x) => `${x.source} (${x.dropped})`);
  const measured = s.values.map((v) => `${METRICS[v.metric].label}: ${v.lowerBound ? 'at least ' : ''}${v.value}${v.unit === 'ms' ? ' ms' : ''}`);
  return [
    `Lab observation, not field data. Window ${Math.round(s.window.fromMs)} to ${Math.round(s.window.toMs)} ms after navigation.`,
    `${s.profile.name} load: ${s.profile.how}.`,
    measured.length ? `Page measurements: ${measured.join(', ')}.` : '',
    unsupported.length ? `Not supported or not asked for: ${unsupported.join(', ')}.` : '',
    dropped.length ? `Entries not kept: ${dropped.join(', ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
};

export function sampleObservations(sample: RuntimeSample, targets: readonly RuntimeTarget[], ctx: RunContext, ownerChecks: readonly OwnerVisualCheck[] = []): RawObservation[] {
  const out: RawObservation[] = [];
  const emit = (component: string, name: RuleName, outcome: Outcome | undefined, critical = false) => {
    const owner = ownerChecks.find((c) => c.component === component && c.rule === name);
    const o: Outcome | undefined = owner ? (owner.outcome === 'fail' ? fail('The owner looked and says it failed.') : pass('The owner looked and says it works.')) : outcome;
    if (!o) return;
    const rule: Rule = RULES[name];
    const basis = o.basis ?? 'observed';
    out.push({
      id: `${ctx.checkId}-${out.length + 1}`,
      runId: ctx.runId,
      projectKey: ctx.projectKey,
      basis,
      component,
      rule: name,
      failureCondition: rule.failure,
      title: rule.title,
      build: sample.build,
      url: ctx.url,
      viewport: sample.viewport,
      ...(ctx.locale ? { locale: ctx.locale } : {}),
      userState: ctx.userState,
      expected: rule.expected,
      actual: o.actual,
      steps: ['Open the page', `Watch it until ${Math.round(sample.window.toMs)} ms after navigation`],
      attempts: o.result === 'unknown' ? 0 : 1,
      failures: o.result === 'fail' ? 1 : 0,
      audience: ctx.audience,
      severity: { level: rule.severity, rationale: rule.why },
      impact: { blocksCriticalPath: critical, accessibilityBarrier: rule.accessibility ?? false },
      confidence: basis === 'heuristic' ? 'low' : 'high',
      acceptanceTest: `${rule.expected} in a repeated check of the same page`,
      observedAt: sample.observedAt,
      evidence: [{ kind: 'text', ref: 'runtime-context', text: contextText(sample) }],
    });
  };

  targets.forEach((target, i) => {
    const { component, kind, critical } = target;
    const matches = sample.targets[i]?.matches ?? 0;
    const found = matches === 1;
    const missing = unknown(matches ? 'More than one element matches the declared part.' : 'The declared part was not found on the page.');
    const check = (name: RuleName, judge: () => Outcome | undefined) => emit(component, name, found ? judge() : missing, critical);
    const video = sample.videos.find((v) => v.target === i);
    if (kind === 'canvas') {
      check('canvas-draws', () => canvasOutcome(sample, i, target));
      if (target.webgl) check('webgl-context-recovers', () => contextOutcome(sample, sample.contextEvents.filter((e) => e.target === i)));
    } else if (target.signal) {
      const { signal } = sample.targets[i] ?? {};
      check('component-ready', () => (signal === 'failed' ? fail('The site’s own signal says it failed.') : signal === 'ready' ? pass('The site’s own signal says it is ready.') : unknown('The site’s own signal gave no answer.')));
    }
    if (kind === 'image') check('image-loads', () => imageOutcome(sample.images.filter((x) => x.target === i)));
    if (kind === 'video') check('video-plays', () => videoOutcome(sample, video, target.playing ?? false));
    if (target.captions) check('captions-available', () => captionsOutcome(video));
    if (target.stillWithReducedMotion) check('stays-still', () => motionOutcome(sample, i, target));
  });

  const declared = (i: number | undefined, kind: RuntimeTarget['kind']) => i !== undefined && targets[i]?.kind === kind;
  const images = sample.images.filter((i) => !declared(i.target, 'image'));
  if (images.length) emit('undeclared-images', 'image-loads', imageOutcome(images));
  const videos = sample.videos.filter((v) => !declared(v.target, 'video')).map((v) => videoOutcome(sample, v, false));
  emit('undeclared-videos', 'video-plays', videos.find((o) => o?.result === 'fail') ?? videos.find((o) => o));
  const loose = sample.contextEvents.filter((e) => !declared(e.target, 'canvas'));
  const canvases = [...new Set(loose.map((e) => e.canvas))].map((c) => contextOutcome(sample, loose.filter((e) => e.canvas === c)));
  emit('undeclared-canvases', 'webgl-context-recovers', canvases.find((o) => o.result === 'fail') ?? canvases[0]);

  const brokenFonts = sample.fonts.filter((f) => f.status === 'error');
  if (sample.fonts.length) {
    const loading = sample.fonts.some((f) => f.status === 'loading');
    emit(`${ctx.area}-fonts`, 'font-loads', brokenFonts.length ? fail(`Did not load: ${listed(brokenFonts.map((f) => f.family))}.`) : loading ? unknown('A font was still loading when the check ended.') : pass('Every font the page used has loaded.'));
  }
  emit(ctx.area, 'files-load', filesOutcome(sample));
  if (sample.requestErrors?.length) {
    const requests = sample.requestErrors.map(({ asset, status }) => `${assetName(asset)} returned HTTP ${status}`);
    emit(ctx.area, 'review-request-error', guess(`${listed(requests)}. Check whether these responses were expected and whether the intended journey works.`));
  }
  if (sample.sources.some((s) => s.source === 'page-errors' && s.supported)) {
    const errors = sample.errors.map((e) => `${e.type}${e.file ? ` in ${e.file}, line ${e.line}` : ''}: ${e.message}`);
    const dropped = sample.sources.find((s) => s.source === 'page-errors')?.dropped;
    emit(ctx.area, 'no-uncaught-errors', errors.length ? fail(`${errors.length} errors. First: ${errors[0]}`) : dropped ? unknown('Some error entries were unavailable.') : pass('No uncaught error was reported during the check.'));
  }
  return out;
}

/** One budget result. `samples` are the ones it was made from. */
export function budgetObservation(result: BudgetResult, samples: readonly RuntimeSample[], ctx: RunContext): RawObservation | undefined {
  const last = samples.filter((s) => s.profile.name === result.budget.profile).at(-1);
  if (!last) return undefined;
  const { metric, profile, limit } = result.budget;
  const { label, unit } = METRICS[metric];
  const goal = `The median ${label} on a ${profile} load stays within ${limit}${unit === 'ms' ? ' ms' : ''}`;
  return {
    id: `${ctx.checkId}-${metric}-${profile}`,
    runId: ctx.runId,
    projectKey: ctx.projectKey,
    basis: 'observed',
    component: ctx.area,
    rule: `budget-${metric}-${profile}`,
    failureCondition: `The ${label} is over the owner’s budget on a ${profile} load in the lab`,
    title: `Lab: ${label} over budget (${profile} load)`,
    build: last.build,
    url: ctx.url,
    viewport: last.viewport,
    ...(ctx.locale ? { locale: ctx.locale } : {}),
    userState: ctx.userState,
    expected: goal,
    actual: result.explanation,
    steps: [`Load the page ${result.samples} times (${profile}: ${last.profile.how})`, 'Compare the median with the owner’s budget'],
    attempts: result.verdict === 'inconclusive' ? 0 : 1,
    failures: result.verdict === 'over' ? 1 : 0,
    audience: ctx.audience,
    severity: { level: 'medium', rationale: 'The page is slower or less stable than the owner allows' },
    impact: { blocksCriticalPath: false, accessibilityBarrier: false },
    confidence: 'medium',
    acceptanceTest: `${goal} in a repeated lab check`,
    observedAt: last.observedAt,
    evidence: [{ kind: 'text', ref: 'runtime-context', text: contextText(last) }],
  };
}
