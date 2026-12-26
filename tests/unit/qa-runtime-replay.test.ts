// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectConfig, ProjectProfile } from '../../src/projects/types';
import { decide } from '../../src/qa/retest/outcome';
import { audiencePin } from '../../src/qa/retest/pins';
import { checkProject } from '../../src/qa/retest/project';
import { measureReplay } from '../../src/qa/retest/RetestService';
import { RUNTIME_TEST_VERSION, STATE_NOT_CHECKED, type ReplayItem, type ReplayRequest } from '../../src/qa/retest/runner';
import { RuntimeReplay, notReplayable, problemOf, readPageFacts, verdict, type PageFacts, type RuntimeReplayDeps } from '../../src/qa/retest/runtimeReplay';
import { failingItems } from '../../src/qa/retest/selection';
import { buildSnapshot } from '../../src/qa/findings/group';
import { redactObservation } from '../../src/qa/findings/redact';
import type { PageCapture, RuntimeSample } from '../../src/qa/runtime/contract';
import { sampleObservations } from '../../src/qa/runtime/observations';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, ErrorCode } from '../../src/shared/types/results';
import { PROJECT } from '../fixtures/qa/observations';
import { sampleOf } from '../fixtures/qa-runtime/capture';

const ORIGIN = 'https://staging.example.test';
const URL_ = `${ORIGIN}/gallery`;
const SETUP = checkProject(PROJECT, { name: 'Synthetic shop', environment: 'staging', origin: ORIGIN, audienceId: 'buyers', audienceVersion: '2', testVersion: RUNTIME_TEST_VERSION, marker: 'build', checksPerRun: 10, runsPerDay: 5, everyHours: 0, onBuild: false });
const CONDITIONS = { environment: 'staging', origin: ORIGIN, audienceId: 'buyers', audienceVersion: '2', testVersion: RUNTIME_TEST_VERSION, locale: 'en-GB', buildConfirmed: true };

const image = (state: 'shown' | 'broken' | 'loading'): PageCapture['images'][number] => ({ url: `${ORIGIN}/assets/a.svg`, complete: state !== 'loading', width: state === 'shown' ? 10 : 0 });
const video = (over: Partial<PageCapture['videos'][number]> = {}): PageCapture['videos'][number] => ({ url: `${ORIGIN}/assets/a.webm`, paused: false, ended: false, autoplay: true, readyState: 4, errorCode: 0, stalledMs: 0, progressed: true, captionTracks: 1, captionErrors: 0, ...over });
const file = (status: number): PageCapture['resources'][number] => ({ url: `${ORIGIN}/assets/app.css`, initiator: 'link', at: 1, duration: 1, status, cached: false });
const BROKEN: Partial<PageCapture> = { images: [image('broken')] };
const GOOD: Partial<PageCapture> = { images: [image('shown')] };

/** The findings of a bad page, made by the adapter of #352 itself. */
async function itemsOf(capture: Partial<PageCapture>, over: { userState?: string; url?: string } = {}): Promise<ReplayItem[]> {
  const ctx = { projectKey: PROJECT, runId: 'run-1', checkId: 'c', area: 'gallery-page', url: URL_, userState: STATE_NOT_CHECKED, audience: { label: 'visitors', reach: 'unknown' as const }, locale: 'en-GB', ...over };
  const kept = sampleObservations(sampleOf(capture, [], { build: 'build-41' }), [], ctx).flatMap((o) => {
    const r = redactObservation(o);
    return r.ok ? [r.value] : [];
  });
  return (await buildSnapshot(kept)).defects.flatMap((f) => failingItems(f, CONDITIONS));
}
const [ITEM] = await itemsOf(BROKEN);
const pins = { ...ITEM!.before, build: 'build-42' };
const request = (over: Partial<ReplayRequest> = {}): ReplayRequest => ({ origin: ORIGIN, marker: 'build', item: ITEM!, pins, attempts: 2, mayChange: false, ...over });

const config: ProjectConfig = {
  name: 'Synthetic shop', roles: [], worksheets: [], icp: [{ id: 'buyers', version: '2' }], limits: { maxPages: 20, maxActions: 40, maxMinutes: 10, maxModelCalls: 0 },
  environments: [{ id: 'staging', label: 'Staging', kind: 'staging', sites: [{ origin: ORIGIN }], excludedPaths: ['/admin'], allow: ['observe', 'navigate'] }],
};
const profile = (over: Partial<ProjectConfig> = {}): ProjectProfile => ({ schemaVersion: 1, id: 'prj_1', revision: 1, active: true, config: { ...config, ...over }, createdAt: 0, updatedAt: 0 });
const env = (over: Partial<ProjectConfig['environments'][number]>) => [profile({ environments: [{ ...config.environments[0]!, ...over }] })];

const FACTS: PageFacts = { build: 'build-42', signIn: false, viewport: { width: 1280, height: 720 }, locale: 'en-GB' };

/** A browser with one synthetic site. `log` holds what was done, in order. */
function browser(over: Partial<RuntimeReplayDeps> & { capture?: Partial<PageCapture>; land?: string; change?: (s: RuntimeSample) => void } = {}) {
  const { capture = GOOD, land, change, ...deps } = over;
  const log: string[] = [];
  let tab = 0;
  let url = 'about:blank';
  const d: RuntimeReplayDeps = {
    execute: async (a) => {
      log.push(`${a.type} ${(a as { url: string }).url}`);
      url = land ?? (a as { url: string }).url;
      return { success: true } as ActionResult;
    },
    openTab: async (active) => (log.push(`open ${active ? 'front' : 'back'}`), ++tab),
    closeTab: async (id) => void log.push(`close ${id}`),
    tabUrl: async () => url,
    pageStatus: async () => ({ kind: 'ok', status: 200 }),
    facts: async () => (log.push('read'), FACTS),
    challenged: async () => false,
    check: async (input) => {
      log.push('check');
      const sample = { ...sampleOf(capture), observedAt: Date.now() };
      change?.(sample);
      expect(input.clearedUrl).toBe(url);
      return { status: 'complete', sample, agent: { totalMs: 1 } };
    },
    profiles: async () => [profile()],
    hasAccess: async () => true,
    otherWork: () => undefined,
    cancelApprovals: () => void log.push('decline'),
    ...deps,
  };
  return { runner: new RuntimeReplay(d), log, opened: () => log.filter((l) => l.startsWith('open') || l.startsWith('navigate')) };
}
/** The outcome the service would decide. */
const outcome = async (b: ReturnType<typeof browser>, r = request(), signal = new AbortController().signal) => {
  const result = await b.runner.replay(r, signal);
  const none = { fixed: false, passes: 0, failures: 0 };
  return { result, ...decide({ ...measureReplay(r, result, 0), earlier: none }) };
};
const failed = (code: ErrorCode): ActionResult => ({ success: false, error: { code, message: 'synthetic', retryable: false } }) as ActionResult;

describe('a replay', () => {
  it('passes with evidence from after each attempt, each in a tab of its own that is closed', async () => {
    const b = browser();
    const r = await outcome(b);
    expect(r.outcome).toBe('fixed');
    expect(r.result.ran).toEqual({ environment: 'staging', locale: 'en-GB', viewport: '1280x720', audience: audiencePin(CONDITIONS, 'visitors'), userState: STATE_NOT_CHECKED, testVersion: RUNTIME_TEST_VERSION });
    expect(r.result.attempts.every((a) => a.evidence[0]!.observedAt >= a.actedAt)).toBe(true);
    const once = (n: number) => ['open front', `navigate ${URL_}`, 'read', 'check', 'read', `close ${n}`];
    expect(b.log).toEqual([...once(1), ...once(2)]);
  });
  it('fails when the check fails', async () => {
    const r = await outcome(browser({ capture: BROKEN }));
    expect(r.outcome).toBe('still-failing');
    expect(r.result.attempts.map((a) => a.passed)).toEqual([false, false]);
  });

  type Case = [string, Parameters<typeof browser>[0], string];
  const cases: Case[] = [
    ['login page', { land: `${ORIGIN}/login` }, 'login-wall'],
    ['sign-in form on the page', { facts: async () => ({ ...FACTS, signIn: true }) }, 'login-wall'],
    ['status 401', { pageStatus: async () => ({ kind: 'ok', status: 401 }) }, 'login-wall'],
    ['status 404', { pageStatus: async () => ({ kind: 'ok', status: 404 }) }, 'missing-route'],
    ['another page', { land: `${ORIGIN}/home` }, 'missing-route'],
    ['status 503', { pageStatus: async () => ({ kind: 'ok', status: 503 }) }, 'not-read'],
    ['unknown status', { pageStatus: async () => ({ kind: 'ok' }) }, 'not-read'],
    ['browser error page', { pageStatus: async () => ({ kind: 'error_page' }) }, 'not-read'],
    ['no access', { pageStatus: async () => ({ kind: 'no_access', detail: '' }) }, 'refused'],
    ['human verification', { challenged: async () => true }, 'not-read'],
    ['verification state unknown', { challenged: async () => Promise.reject(new Error('synthetic')) }, 'not-read'],
    ['another origin', { land: 'https://other.example.test/gallery' }, 'wrong-origin'],
    ['another port', { land: `${ORIGIN}:8443/gallery` }, 'wrong-origin'],
    ['page left before it was read', { facts: async () => null }, 'not-read'],
    ['check cut short', { check: async () => ({ status: 'interrupted', reason: '', agent: { totalMs: 1 } }) }, 'interrupted'],
    ['page in the background', { capture: { ...GOOD, hidden: true } }, 'not-read'],
    ['an image still loading', { capture: { images: [image('shown'), image('loading')] } }, 'not-read'],
    ['no image left', { capture: { images: [] } }, 'not-read'],
    ['policy', { execute: async () => failed('POLICY_BLOCKED') }, 'refused'],
    ['a person said no', { execute: async () => failed('APPROVAL_REJECTED') }, 'refused'],
    ['page did not load', { execute: async () => failed('TIMEOUT') }, 'not-read'],
    ['tab closed by somebody', { tabUrl: async () => Promise.reject(Object.assign(new Error('gone'), {})) }, 'not-read'],
    ['scope cannot be read', { profiles: async () => Promise.reject(new Error('synthetic')) }, 'refused'],
    ['other work in the browser', { otherWork: () => 'An agent task is running.' }, 'interrupted'],
  ];
  it.each(cases)('%s is %s', async (_name, over, problem) => {
    const b = browser(over);
    const r = await outcome(b);
    expect(r.result.problem).toBe(problem);
    expect(r.outcome).toBe('not-verified');
    expect(r.result.attempts).toEqual([]);
    expect(b.log.filter((l) => l.startsWith('open')).length).toBe(b.log.filter((l) => l.startsWith('close')).length);
  });
  it('maps the errors of the browser layer', () => {
    expect((['PERMISSION_REQUIRED', 'APPROVAL_STALE', 'RESTRICTED_PAGE', 'TAB_NOT_FOUND', 'INVALID_STATE', 'INTERNAL', undefined] as const).map(problemOf)).toEqual(['refused', 'refused', 'refused', 'interrupted', 'interrupted', 'not-read', 'not-read']);
  });

  it('reads nothing of a page on another origin', async () => {
    const b = browser({ land: 'https://other.example.test/gallery' });
    await outcome(b);
    expect(b.log).toEqual(['open front', `navigate ${URL_}`, 'close 1']);
  });

  const conditions: [string, Partial<PageFacts>, string][] = [
    ['locale', { locale: 'fr-FR' }, 'The locale is different.'],
    ['viewport', { viewport: { width: 800, height: 600 } }, 'The viewport is different.'],
  ];
  it.each(conditions)('reports the %s it measured, not the wanted one', async (name, over, reason) => {
    const r = await outcome(browser({ facts: async () => ({ ...FACTS, ...over }), change: (s) => (s.viewport = { ...FACTS.viewport, ...over.viewport }) }));
    expect(r).toMatchObject({ outcome: 'changed-baseline', reason });
    expect(name in r.result.ran).toBe(true);
  });
  it('does not know a condition that changed between attempts', async () => {
    let n = 0;
    const r = await outcome(browser({ facts: async () => ({ ...FACTS, locale: n++ < 2 ? 'en-GB' : 'fr-FR' }) }));
    expect(r).toMatchObject({ outcome: 'changed-baseline', reason: 'The locale is not known.' });
  });
  it.each([
    ['environment', env({ id: 'live', label: 'Live', kind: 'production' }), 'The environment is different.'],
    ['audience', [profile({ icp: [{ id: 'buyers', version: '3' }] })], 'The audience is not known.'],
  ])('takes the %s from the project, not from the request', async (_n, profiles, reason) => {
    expect(await outcome(browser({ profiles: async () => profiles }))).toMatchObject({ outcome: 'changed-baseline', reason });
  });
});

describe('the build', () => {
  it.each([['another one', 'build-41'], ['none', undefined]])('%s on the page: the check is not even made', async (_n, build) => {
    const { build: _b, ...rest } = FACTS;
    const b = browser({ facts: async () => ({ ...rest, ...(build && { build }) }) });
    expect(await outcome(b)).toMatchObject({ outcome: 'not-verified', reason: 'The page did not confirm the build.' });
    expect(b.log).not.toContain('check');
  });
  it('that changes while the page is watched is not confirmed', async () => {
    let n = 0;
    expect(await outcome(browser({ facts: async () => ({ ...FACTS, build: n++ % 2 ? 'build-43' : 'build-42' }) }))).toMatchObject({ outcome: 'not-verified', reason: 'The page did not confirm the build.' });
  });
  it('is read from the start page in the background, and only inside the scope', async () => {
    const signal = new AbortController().signal;
    const b = browser();
    expect(await b.runner.readBuild({ origin: ORIGIN, marker: 'build' }, signal)).toBe('build-42');
    expect(b.log).toEqual(['open back', `navigate ${ORIGIN}/`, 'read', 'close 1']);
    const no = browser({ profiles: async () => [] });
    expect(await no.runner.readBuild({ origin: ORIGIN, marker: 'build' }, signal)).toBeUndefined();
    expect(no.log).toEqual([]);
    expect(await browser({ land: 'https://other.example.test/' }).runner.readBuild({ origin: ORIGIN, marker: 'build' }, signal)).toBeUndefined();
  });

  const page = (html: string) => ((document.head.innerHTML = html), readPageFacts(location.origin, 'build'));
  afterEach(() => void (document.head.innerHTML = document.body.innerHTML = ''));
  it('comes from exactly one meta tag of the page, on the approved origin', () => {
    expect(page('<meta name="build" content=" build-42 ">')).toMatchObject({ build: 'build-42', signIn: false, locale: navigator.language });
    expect(page('<meta name="Build" content="build-42">')!.build).toBeUndefined();
    expect(page('<meta name="build" content="build-42"><meta name="build" content="build-41">')!.build).toBeUndefined();
    expect(page('<meta name="build" content="">')!.build).toBeUndefined();
    expect(readPageFacts('https://other.example.test', 'build')).toBeNull();
  });
  it('a password field that can be seen is a sign-in form', () => {
    document.body.innerHTML = '<input type="password">';
    expect(readPageFacts(location.origin, 'build')!.signIn).toBe(true);
  });
});

describe('the scope', () => {
  const refused: [string, ProjectProfile[], Partial<ReplayRequest>][] = [
    ['no project', [], {}],
    ['an inactive project', [{ ...profile(), active: false }], {}],
    ['another site', env({ sites: [{ origin: 'https://other.example.test' }] }), {}],
    ['opening pages not allowed', env({ allow: ['observe'] }), {}],
    ['an excluded page', env({ excludedPaths: ['/gallery'] }), {}],
    ['a site only the retest setup names', [profile()], { origin: 'https://other.example.test' }],
    ['a manual-only site', [profile()], { origin: 'https://www.linkedin.com' }],
  ];
  it.each(refused)('%s: refused, and nothing opens', async (_name, profiles, over) => {
    const b = browser({ profiles: async () => profiles });
    const r = await outcome(b, request(over));
    expect(r.result.problem).toBe('refused');
    expect(r.outcome).toBe('not-verified');
    expect(b.log).toEqual([]);
  });
  it('a finding that cannot be replayed is not opened even when asked', async () => {
    const b = browser();
    expect((await outcome(b, request({ item: { ...ITEM!, route: '/product/:id' } }))).result.problem).toBe('refused');
    expect(b.log).toEqual([]);
  });
  it('is asked again before the page is read, before it is read again and before the next attempt', async () => {
    for (const [allowed, log] of [[1, ['open front', `navigate ${URL_}`, 'close 1']], [2, ['open front', `navigate ${URL_}`, 'read', 'check', 'close 1']], [3, ['open front', `navigate ${URL_}`, 'read', 'check', 'read', 'close 1']]] as const) {
      let n = 0;
      const b = browser({ profiles: async () => (n++ < allowed ? [profile()] : []) });
      const r = await outcome(b);
      expect(r.result.problem).toBe('refused');
      expect(r.outcome).toBe('not-verified');
      expect(b.log).toEqual(log);
    }
  });
});

describe('stopping', () => {
  const during = async (step: 'before' | 'open' | 'navigate' | 'read' | 'check') => {
    const abort = new AbortController();
    const hang = () => (abort.abort(), new Promise<never>(() => undefined));
    const log: string[] = [];
    const b = browser({
      closeTab: async (id) => void log.push(`close ${id}`),
      cancelApprovals: () => void log.push('decline'),
      ...(step === 'open' && { openTab: async () => (abort.abort(), 1) }),
      ...(step === 'navigate' && { execute: async (a: BrowserAction) => (log.push(a.type), abort.abort(), failed('APPROVAL_REJECTED')) }),
      ...(step === 'read' && { facts: async () => (abort.abort(), FACTS) }),
      ...(step === 'check' && { check: async () => (void hang(), { status: 'interrupted' as const, reason: '', agent: { totalMs: 1 } }) }),
    });
    if (step === 'before') abort.abort();
    const r = await outcome(b, request(), abort.signal);
    return { r, log, b };
  };
  it.each([
    ['before', []],
    ['open', ['close 1']],
    ['navigate', ['navigate', 'decline', 'close 1']],
    ['read', ['close 1']],
    ['check', ['close 1']],
  ] as const)('%s: the tab is closed once and nothing else is done', async (step, log) => {
    const s = await during(step);
    expect(s.r.result).toMatchObject({ problem: 'interrupted', attempts: [] });
    expect(s.log).toEqual(log);
    expect(s.b.log.filter((l) => l === 'check')).toEqual([]);
    if (step === 'before' || step === 'open') expect(s.b.log).toEqual([]);
  });
  it('closes the tab at once, without waiting for the page', async () => {
    const abort = new AbortController();
    const closeTab = vi.fn(async () => undefined);
    let arrived!: () => void;
    const inCheck = new Promise<void>((r) => (arrived = r));
    const b = browser({ closeTab, check: () => (arrived(), new Promise(() => undefined)) });
    void b.runner.replay(request(), abort.signal);
    await inCheck;
    expect(closeTab).not.toHaveBeenCalled();
    abort.abort();
    expect(closeTab).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe('what can be replayed', () => {
  it('the four checks that need no declared part, with the wording of the runtime check', async () => {
    const items = await itemsOf({ images: [image('broken')], videos: [video({ errorCode: 4, progressed: false })], fonts: [{ family: 'Synthetic', status: 'error' }], resources: [file(404)] });
    expect(items.map((i) => i.rule).sort()).toEqual(['files-load', 'font-loads', 'image-loads', 'video-plays']);
    expect(items.map(notReplayable)).toEqual([undefined, undefined, undefined, undefined]);
    // Each is recognised again in a later sample, as a failure and as a pass.
    const bad = { images: [image('broken')], videos: [video({ errorCode: 4, progressed: false })], fonts: [{ family: 'Synthetic', status: 'error' }], resources: [file(404)] };
    const good = { images: [image('shown')], videos: [video()], fonts: [{ family: 'Synthetic', status: 'loaded' }], resources: [file(200)] };
    for (const item of items) {
      const r = { item, pins: { ...item.before, build: 'build-42' } };
      expect([item.rule, (await outcome(browser({ capture: bad }), request(r))).outcome]).toEqual([item.rule, 'still-failing']);
      expect([item.rule, (await outcome(browser({ capture: good }), request(r))).outcome]).toEqual([item.rule, 'fixed']);
    }
  });
  it.each<[string, Partial<ReplayItem>, string]>([
    ['a declared part', { component: 'hero-image' }, 'which part of the page'],
    ['a canvas', { rule: 'canvas-draws', component: 'hero-canvas' }, 'which part of the page'],
    ['script errors', { rule: 'no-uncaught-errors', component: 'gallery-page' }, 'before the check started'],
    ['another check', { rule: 'save-persists', component: 'checkout-form' }, 'definition of another check'],
    ['the same rule name from another check', { expected: 'The picture is nice' }, 'which part of the page'],
    ['the same files rule from another check', { rule: 'files-load', component: 'x' }, 'Only runtime checks'],
    ['the same expectation with another way to accept it', { acceptanceTest: 'The image is sharp' }, 'which part of the page'],
    ['an inherited name', { rule: 'constructor' }, 'Only runtime checks'],
    ['an address pattern', { route: '/product/:id' }, 'only a pattern'],
    ['an unknown address', { route: '(unknown route)' }, 'only a pattern'],
    ['a cut address', { route: `/${Array.from({ length: 12 }, () => 'a').join('/')}` }, 'only a pattern'],
    ['a signed-in state', { before: { ...ITEM!.before, userState: 'signed in as editor' } }, 'does not check who is signed in'],
  ])('not %s', (_n, over, why) => {
    expect(notReplayable({ ...ITEM!, ...over })).toContain(why);
  });
  it('a check that made no attempt gives no answer', () => {
    const sample = sampleOf(GOOD);
    const ctx = { projectKey: PROJECT, runId: 'r', checkId: 'c', area: 'x', url: URL_, userState: 'x', audience: { label: 'x', reach: 'unknown' as const } };
    const seen = sampleObservations(sample, [], ctx);
    expect(verdict(ITEM!, sample, seen)).toBe('pass');
    expect(verdict(ITEM!, sample, seen.map((o) => ({ ...o, attempts: 0 })))).toBeUndefined();
    expect(verdict(ITEM!, sample, seen.map((o) => ({ ...o, basis: 'heuristic' as const })))).toBeUndefined();
  });
  it('a video that did not play next to one that did gives no answer', async () => {
    const [item] = await itemsOf({ videos: [video({ errorCode: 4, progressed: false })] });
    const sample = sampleOf({ videos: [video(), video({ progressed: false, paused: true })] });
    const ctx = { projectKey: PROJECT, runId: 'r', checkId: 'c', area: 'x', url: URL_, userState: 'x', audience: { label: 'x', reach: 'unknown' as const } };
    expect(verdict(item!, sample, sampleObservations(sample, [], ctx))).toBeUndefined();
  });
});

describe('the review before a start', () => {
  const review = (over: Parameters<typeof browser>[0] = {}, p: Partial<typeof SETUP> = {}, items = [ITEM!]) => browser(over).runner.review({ ...SETUP, ...p }, items);
  it('opens nothing and gives the limits of the project', async () => {
    const b = browser();
    expect(await b.runner.review(SETUP, [ITEM!, { ...ITEM!, route: '/admin' }])).toEqual({ refused: [undefined, expect.stringContaining('/admin')], limits: { pages: 20, actions: 40, ms: 600_000 } });
    expect(b.log).toEqual([]);
  });
  it.each<[string, Parameters<typeof browser>[0], Partial<typeof SETUP>, string]>([
    ['no project', { profiles: async () => [] }, {}, 'not a site of any active project'],
    ['another test version', {}, { testVersion: 't1' }, 'runtime-1'],
    ['another environment', {}, { environment: 'preview' }, 'calls this environment "Staging"'],
    ['another audience version', {}, { audienceVersion: '3' }, 'no customer profile "buyers"'],
    ['no access', { hasAccess: async () => false }, {}, 'may not read this site'],
  ])('%s is a reason not to start', async (_n, over, p, why) => {
    expect((await review(over, p)).problem).toContain(why);
  });
});
