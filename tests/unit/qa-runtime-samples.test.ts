import { describe, expect, it } from 'vitest';
import { redactObservation } from '../../src/qa/findings/redact';
import { compareWithBudget, MIN_SAMPLES, quantile } from '../../src/qa/runtime/budgets';
import type { CapturedVideo, PageCapture, RuntimeTarget } from '../../src/qa/runtime/contract';
import { budgetObservation, sampleObservations } from '../../src/qa/runtime/observations';
import { sessionShift, toSample } from '../../src/qa/runtime/sample';
import { capture, PAGE_URL, PROFILE, RUN, sampleOf, valueOf } from '../fixtures/qa-runtime/capture';

const resource = (url: string, over: Partial<PageCapture['resources'][number]> = {}) => ({ url, initiator: 'img', at: 60, duration: 100, status: 200, cached: false, ...over });
const chart: RuntimeTarget = { component: 'sales-chart', selector: '#c', kind: 'canvas' };

describe('values', () => {
  it('sums layout shifts per session window', () => {
    const at = (t: number, value: number) => ({ at: t, value });
    expect(sessionShift([])).toEqual({ value: 0, from: 0, to: 0 });
    // A gap of 1 s starts a new session.
    expect(sessionShift([at(0, 0.1), at(900, 0.1), at(1_900, 0.15)]).value).toBeCloseTo(0.2);
    // A session ends after 5 s even without a gap.
    expect(sessionShift(Array.from({ length: 12 }, (_, i) => at(i * 500, 0.1))).value).toBeCloseTo(1);
  });

  it('counts only the part of a long task over 50 ms', () => {
    expect(valueOf(sampleOf({ longTasks: [{ at: 0, duration: 50 }, { at: 100, duration: 170 }] }), 'blockingTime')).toBe(120);
  });

  it('carries build, viewport, window, source and unit on every value', () => {
    for (const v of sampleOf().values) expect(v).toMatchObject({ label: 'lab observation', build: 'build-1', viewport: { width: 1280, height: 720 }, window: { fromMs: 0, toMs: 3_100 }, source: expect.any(String), unit: expect.any(String) });
  });

  it('says why a value is missing instead of giving zero', () => {
    const reasons = (s: ReturnType<typeof sampleOf>) => Object.fromEntries(s.missing.map((m) => [m.metric, m.reason]));
    expect(reasons(sampleOf())).toEqual({ interactionLatency: expect.stringMatching(/No interaction/), fontLoad: 'No font file was loaded.' });
    const none = sampleOf({ sources: [] });
    expect(none.values).toEqual([]);
    expect(reasons(none).lcp).toBe('This browser does not offer it.');
    expect(reasons(sampleOf({ hidden: true })).blockingTime).toMatch(/background/);
  });

  it('splits the largest paint into measured steps', () => {
    const s = sampleOf({ lcp: { at: 400, url: 'https://cdn.example.test/hero.jpg' }, resources: [resource('https://cdn.example.test/hero.jpg', { at: 90, duration: 200 })] });
    expect(s.steps).toEqual([
      { name: 'waiting for the server', ms: 50 },
      { name: 'before its file was requested', ms: 40 },
      { name: 'loading its file', ms: 200 },
      { name: 'from its file to the paint', ms: 110 },
    ]);
    expect(s.contributors).toContainEqual({ metric: 'lcp', name: 'image /hero.jpg (other site)', amount: 200 });
  });
});

describe('private data', () => {
  it('keeps no host, query, identifier or personal text', () => {
    const secret = 'https://user:pw@api.example.test/customers/avery-fictional/photo.png?token=synthetic-secret#frag';
    const s = toSample(
      capture({
        lcp: { at: 10, url: secret },
        resources: [resource(secret, { status: 404 }), resource('data:text/plain,synthetic-secret')],
        elementErrors: [{ tag: 'script', url: secret }],
        images: [{ url: secret, complete: true, width: 0 }],
        frames: [{ at: 0, duration: 90, scripts: [{ url: secret, duration: 80 }] }],
        fonts: [{ family: '"avery@example.com"', status: 'error' }],
        targets: [{ matches: 1, moving: 0, signal: 'avery@example.com' }],
      }),
      { errors: [{ kind: 'error', message: `Uncaught TypeError: no order for avery@example.com at ${secret}`, url: secret, line: 4 }], dropped: 0, startedAtMs: 1 },
      { url: `${PAGE_URL}&token=synthetic-secret`, build: 'build-1', profile: PROFILE, targets: [{ ...chart, signal: { attribute: 'data-x', ready: 'ok', failed: 'bad' } }], observedAt: 1 },
    );
    expect(JSON.stringify(s)).not.toMatch(/synthetic-secret|avery|example\.test|user:pw/i);
    expect(s.route).toBe('/gallery');
    expect(s.errors[0]).toMatchObject({ type: 'TypeError', line: 4 });
    expect(s.targets[0]!.signal).toBe('other');
  });

  it('does not take an error type from the page', () => {
    const s = toSample(capture(), { errors: [{ kind: 'error', message: 'AveryError: x', url: '', line: 0 }], dropped: 0, startedAtMs: 1 }, { url: PAGE_URL, build: 'b', profile: PROFILE, targets: [], observedAt: 1 });
    expect(s.errors[0]!.type).toBe('Error');
  });
});

describe('failed files', () => {
  it('keeps bounded, sanitized HTTP failures as request review evidence, separate from broken assets', async () => {
    const url = 'https://shop.example.test/api/availability?secret=fixture-private-value';
    const missing = 'https://shop.example.test/api/optional';
    const resources = [resource(url, { initiator: 'fetch', status: 503 }), resource(url, { initiator: 'fetch', status: 503 }),
      resource(missing, { initiator: 'xmlhttprequest', status: 404 }), resource(url, { initiator: 'fetch', status: 0 }),
      resource(url, { initiator: 'fetch', status: 200 })];
    const sample = sampleOf({ resources });
    expect(sample.assets.failed).toEqual([]);
    expect(sample.assets.seen).toBe(0);
    expect(sample.requestErrors?.map(({ asset, status }) => [asset.path, status])).toEqual([['/api/availability', 503], ['/api/optional', 404]]);
    const result = sampleObservations(sample, [], RUN).find(({ rule }) => rule === 'review-request-error')!;
    expect(result).toMatchObject({ basis: 'heuristic', confidence: 'low', failures: 1, impact: { blocksCriticalPath: false } });
    expect(JSON.stringify(await redactObservation(result))).not.toMatch(/fixture-private-value|shop\.example\.test/);
    const clean = sampleOf({ resources: resources.slice(-2) });
    expect(sampleObservations(clean, [], RUN).find(({ rule }) => rule === 'files-load')?.attempts).toBe(0);
    expect(sampleObservations(clean, [], RUN).some(({ rule }) => rule === 'review-request-error')).toBe(false);
  });

  it('reports each once and leaves requests, fonts and shown images to others', () => {
    const at = 'https://shop.example.test/';
    const s = sampleOf({
      resources: [resource(`${at}app.js`, { initiator: 'script', status: 500 }), resource(`${at}api/items`, { initiator: 'fetch', status: 404 }), resource(`${at}a.woff2`, { initiator: 'css', status: 404 }), resource(`${at}broken.png`, { status: 404 }), resource(`${at}background.png`, { initiator: 'css', status: 404 })],
      elementErrors: [{ tag: 'script', url: `${at}app.js` }, { tag: 'link', url: `${at}site.css` }],
      images: [{ url: `${at}broken.png`, complete: true, width: 0 }],
    });
    expect(s.assets.failed.map((a) => a.path)).toEqual(['/app.js', '/background.png', '/site.css']);
  });

  it('leaves out the icon the browser asks for by itself, and nothing else', () => {
    const icon = 'https://shop.example.test/favicon.ico';
    const own = sampleOf({ resources: [resource(icon, { initiator: 'other', status: 404 })] });
    expect(own.assets).toEqual({ seen: 0, cached: 0, failed: [] });
    const failures = (s: typeof own) => sampleObservations(s, [], RUN).find((o) => o.rule === 'files-load')!.failures;
    expect(failures(own)).toBe(0);

    for (const r of [resource(icon, { initiator: 'css', status: 404 }), resource(icon, { status: 404 }), resource('https://cdn.example.test/favicon.ico', { initiator: 'other', status: 404 }), resource('https://shop.example.test/shop/favicon.ico', { initiator: 'other', status: 404 })]) {
      expect(sampleOf({ resources: [r] }).assets.failed).toHaveLength(1);
    }
  });
});

describe('observations', () => {
  const outcome = (over: Partial<PageCapture>, target: RuntimeTarget, rule: string) => {
    const o = sampleObservations(sampleOf(over, [target]), [target], RUN).find((x) => x.component === target.component && x.rule === rule);
    return o && [o.basis, o.attempts, o.failures];
  };
  const pixels = (state: 'drawn' | 'uniform' | 'unreadable' | 'empty') => ({ targets: [{ matches: 1, moving: 0, pixels: state }] });

  it('never treats pixels as a definite failure', () => {
    expect(outcome(pixels('uniform'), chart, 'canvas-draws')).toEqual(['heuristic', 1, 1]);
    expect(outcome(pixels('empty'), chart, 'canvas-draws')).toEqual(['heuristic', 1, 1]);
    expect(outcome(pixels('drawn'), chart, 'canvas-draws')).toEqual(['heuristic', 1, 0]);
    expect(outcome(pixels('unreadable'), chart, 'canvas-draws')?.slice(1)).toEqual([0, 0]);
    expect(outcome(pixels('uniform'), { ...chart, webgl: true }, 'canvas-draws')?.slice(1)).toEqual([0, 0]);
  });

  it('needs time to recover before a lost context is a failure', () => {
    const webgl = { ...chart, webgl: true };
    const lost = (at: number) => ({ ...pixels('drawn'), contextEvents: [{ type: 'lost' as const, at, canvas: 0, target: 0 }] });
    expect(outcome(lost(1_000), webgl, 'webgl-context-recovers')).toEqual(['observed', 1, 1]);
    expect(outcome(lost(2_900), webgl, 'webgl-context-recovers')).toEqual(['observed', 0, 0]);
  });

  it('separates a stall from a video that automatic playback rules paused', () => {
    const target: RuntimeTarget = { component: 'intro-video', selector: 'video', kind: 'video', playing: true, captions: true };
    const video = (over: Partial<CapturedVideo>) => ({ targets: [{ matches: 1, moving: 0 }], videos: [{ target: 0, url: '', paused: false, ended: false, autoplay: false, readyState: 4, errorCode: 0, stalledMs: 0, progressed: false, captionTracks: 1, captionErrors: 0, ...over }] });
    expect(outcome(video({ progressed: true }), target, 'video-plays')).toEqual(['observed', 1, 0]);
    expect(outcome(video({ stalledMs: 2_000 }), target, 'video-plays')).toEqual(['observed', 1, 1]);
    expect(outcome(video({ paused: true }), target, 'video-plays')).toEqual(['heuristic', 1, 1]);
    expect(outcome(video({ readyState: 1 }), target, 'video-plays')).toEqual(['observed', 0, 0]);
    expect(outcome(video({ captionTracks: 0 }), target, 'captions-available')).toEqual(['observed', 1, 1]);
  });

  it('does not judge what it could not find, or motion that was not asked to stop', () => {
    const still: RuntimeTarget = { component: 'badge', selector: '#b', kind: 'other', stillWithReducedMotion: true };
    expect(outcome({ targets: [{ matches: 1, moving: 2 }] }, still, 'stays-still')?.slice(1)).toEqual([0, 0]);
    expect(outcome({ reducedMotion: true, targets: [{ matches: 1, moving: 2 }] }, still, 'stays-still')).toEqual(['observed', 1, 1]);
    for (const matches of [0, 2]) expect(outcome({ reducedMotion: true, targets: [{ matches, moving: 0 }] }, still, 'stays-still')?.slice(1)).toEqual([0, 0]);
  });

  it('is accepted by the findings model with its wording unchanged', () => {
    const targets: RuntimeTarget[] = [chart, { ...chart, component: 'scene', webgl: true }, { component: 'photo', selector: 'img', kind: 'image', signal: { attribute: 'data-s', ready: 'ok', failed: 'bad' } }, { component: 'clip', selector: 'video', kind: 'video', playing: true, captions: true, stillWithReducedMotion: true }];
    const sample = toSample(
      capture({ targets: targets.map(() => ({ matches: 1, moving: 0 })), images: [{ url: 'https://shop.example.test/a.png', complete: true, width: 1 }], fonts: [{ family: 'Box', status: 'loaded' }] }),
      { errors: [], dropped: 0, startedAtMs: 1 },
      { url: PAGE_URL, build: 'build-1', profile: PROFILE, targets, observedAt: 1 },
    );
    const raw = sampleObservations(sample, targets, RUN);
    expect(new Set(raw.map((o) => o.rule)).size).toBe(10);
    expect(new Set(raw.map((o) => o.id)).size).toBe(raw.length);
    for (const o of raw) {
      const r = redactObservation(o);
      expect(r.ok && [r.value.failureCondition, r.value.title, r.value.actual, r.value.evidence[0]]).toEqual([o.failureCondition, o.title, o.actual, o.evidence[0]]);
      expect(JSON.stringify(o.evidence)).toContain('Lab observation, not field data');
    }
  });
});

describe('budgets', () => {
  const lcp = (ats: number[], over: Partial<PageCapture> = {}, more = {}) => ats.map((at) => sampleOf({ lcp: { at, url: '' }, ...over }, [], more));
  const budget = { metric: 'lcp', profile: 'cold', limit: 1_000 } as const;

  it('interpolates quantiles', () => {
    expect([quantile([4, 1, 3, 2], 0.5), quantile([1, 2, 3, 4, 5], 0.25), quantile([7], 0.95)]).toEqual([2.5, 2, 7]);
  });

  it('decides only with enough samples on one side of the limit', () => {
    const verdict = (ats: number[]) => compareWithBudget(budget, lcp(ats)).verdict;
    expect(verdict([500, 510, 520, 530, 540])).toBe('within');
    expect(verdict([1_500, 1_510, 1_520, 1_530, 1_540])).toBe('over');
    expect(verdict([1_500, 1_510, 1_520, 1_530])).toBe('inconclusive');
    expect(verdict([800, 900, 1_050, 1_200, 1_300])).toBe('inconclusive');
    // One outlier does not change the verdict.
    expect(verdict([500, 510, 520, 530, 9_000])).toBe('within');
  });

  it('does not mix builds, profiles or load set-ups', () => {
    const slow = lcp([1, 2, 3, 4, 5], {}, { profile: { name: 'slow-network', how: 'delay in the test server' } });
    expect(compareWithBudget(budget, [...lcp([500, 510, 520]), ...slow])).toMatchObject({ verdict: 'inconclusive', samples: 3 });
    expect(compareWithBudget(budget, [...lcp([500, 510, 520]), ...lcp([500, 510], {}, { build: 'build-2' })]).reason).toMatch(/different builds/);
  });

  it('does not pass a value that may be too low', () => {
    const sources = capture().sources.map((s) => (s.source === 'longtask' ? { ...s, dropped: 4 } : s));
    const at = (duration: number) => lcp([1, 2, 3, 4, 5], { sources, longTasks: [{ at: 0, duration }] });
    const limit = { metric: 'blockingTime', profile: 'cold', limit: 100 } as const;
    expect(compareWithBudget(limit, at(100)).verdict).toBe('inconclusive');
    expect(compareWithBudget(limit, at(300)).verdict).toBe('over');
  });

  it('names slow steps and likely contributors, never a cause', () => {
    const frames = [{ at: 0, duration: 200, scripts: [{ url: 'https://shop.example.test/slider.js', duration: 180 }] }];
    const once = lcp([1], { longTasks: [{ at: 0, duration: 400 }], frames: [{ ...frames[0]!, scripts: [{ url: 'https://shop.example.test/chat.js', duration: 90 }] }] });
    const all = [...lcp([1, 2, 3, 4], { longTasks: [{ at: 0, duration: 400 }], frames }), ...once];
    const r = compareWithBudget({ metric: 'blockingTime', profile: 'cold', limit: 100 }, all);
    expect(r.likely.map((c) => [c.name, c.confidence])).toEqual([
      ['script /slider.js', 'medium'],
      ['script /chat.js', 'low'],
    ]);
    expect(r.explanation).toMatch(/^Lab observation.*Likely contributors.*The cause was not measured\.$/);
    expect(compareWithBudget(budget, lcp([1_500, 1_510, 1_520, 1_530, 1_540])).slowSteps[0]).toEqual({ name: 'from the first response to the paint', ms: 1_470 });
  });

  it('becomes a pass, a failure or an untested check', () => {
    const counts = (ats: number[]) => {
      const samples = lcp(ats);
      const o = budgetObservation(compareWithBudget(budget, samples), samples, RUN)!;
      const kept = redactObservation(o);
      expect(kept.ok && [kept.value.actual, kept.value.failureCondition]).toEqual([o.actual, o.failureCondition]);
      return [o.attempts, o.failures];
    };
    expect(counts(Array(MIN_SAMPLES).fill(500))).toEqual([1, 0]);
    expect(counts(Array(MIN_SAMPLES).fill(1_500))).toEqual([1, 1]);
    expect(counts([500])).toEqual([0, 0]);
    expect(budgetObservation(compareWithBudget(budget, []), [], RUN)).toBeUndefined();
  });
});
