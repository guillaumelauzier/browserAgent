import type { Page } from '@playwright/test';
import type { RawObservation } from '../../src/qa/findings/contract';
import type { FindingData, SnapshotData } from '../../src/qa/findings/group';
import { compareWithBudget, MIN_SAMPLES } from '../../src/qa/runtime/budgets';
import type { RuntimeSample, RuntimeTarget } from '../../src/qa/runtime/contract';
import { budgetObservation, sampleObservations, type OwnerVisualCheck, type RunContext } from '../../src/qa/runtime/observations';
import { expect, FIXTURE_OTHER, test } from './fixtures';
import { cancelCheck, check, findingsJson, loadRuntime, startSite, tabIdOf, type CheckInput, type Site } from './qaRuntimeSite';

// #352: the runtime checks on real Chromium, against a synthetic local page. A
// lab run on fixtures, not evidence about any live site.

const TARGETS: RuntimeTarget[] = [
  { component: 'sales-chart', selector: '#chart', kind: 'canvas', signal: { attribute: 'data-state', ready: 'ready', failed: 'failed' } },
  { component: 'product-scene', selector: '#scene', kind: 'canvas', webgl: true },
  { component: 'product-photo', selector: '#photo', kind: 'image' },
  { component: 'intro-video', selector: '#clip', kind: 'video', playing: true, captions: true },
  { component: 'new-badge', selector: '#badge', kind: 'other', stillWithReducedMotion: true },
];

let site: Site;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());
test.beforeEach(async ({ panel }) => {
  site.delay(0);
  await loadRuntime(panel);
});

const inputFor = (url: string, over: Partial<CheckInput> = {}): CheckInput => ({
  clearedUrl: url,
  build: 'fixture-1',
  profile: { name: 'cold', how: 'new browser profile' },
  durationMs: 2_000,
  targets: TARGETS,
  ...over,
});

/** Opens the gallery with one fault and starts the check as soon as the page exists. */
async function run(panel: Page, fault = '', over: Partial<CheckInput> = {}, during?: (page: Page) => Promise<unknown>): Promise<RuntimeSample> {
  const page = await panel.context().newPage();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const url = `${site.url}/gallery.html${fault ? `?fault=${fault}` : ''}`;
  await page.goto(url, { waitUntil: 'commit' });
  const running = check(panel, await tabIdOf(panel, url), inputFor(url, over));
  await during?.(page);
  const result = await running;
  await page.close();
  if (result.status !== 'complete') throw new Error(result.reason);
  return result.sample;
}

const context: RunContext = { projectKey: 'qp_00000000000000000000000000000352', runId: 'run-1', checkId: 'check-1', area: 'gallery-page', url: 'http://site.example.test/gallery.html', userState: 'anonymous', audience: { label: 'visitors', reach: 'all' } };

type Snapshot = SnapshotData & { json: string };
const snapshotOf = async (panel: Page, raw: RawObservation[]): Promise<Snapshot> => {
  const json = await findingsJson(panel, raw);
  return { ...(JSON.parse(json) as SnapshotData), json };
};
const findings = (panel: Page, sample: RuntimeSample, owner: OwnerVisualCheck[] = []) => snapshotOf(panel, sampleObservations(sample, TARGETS, context, owner));
const names = (list: readonly FindingData[]) => list.map((f) => `${f.component}/${f.rule}`).sort();

test('a clean page gives values and no finding of any kind', async ({ panel }) => {
  const sample = await run(panel, '', { watchPageErrors: true });
  const snapshot = await findings(panel, sample);
  expect({ defects: names(snapshot.defects), hypotheses: names(snapshot.hypotheses), untested: names(snapshot.untested) }).toEqual({ defects: [], hypotheses: [], untested: [] });
  expect(snapshot.observations.map((o) => o.rule).sort()).toEqual(
    ['canvas-draws', 'canvas-draws', 'captions-available', 'files-load', 'font-loads', 'image-loads', 'image-loads', 'no-uncaught-errors', 'stays-still', 'video-plays', 'webgl-context-recovers'].sort(),
  );
  expect(sample.values.map((v) => v.metric).sort()).toEqual(['blockingTime', 'fontLoad', 'layoutShift', 'lcp']);
  for (const v of sample.values) expect(v).toMatchObject({ label: 'lab observation', build: 'fixture-1', viewport: sample.viewport, window: sample.window, lowerBound: false });
  expect(sample.sources.filter((s) => !s.supported)).toEqual([]);
  expect(sample.missing.map((m) => m.metric)).toEqual(['interactionLatency']);
});

for (const [fault, finding] of [
  ['canvas-failed', 'sales-chart/canvas-draws'],
  ['context-lost', 'product-scene/webgl-context-recovers'],
  ['image', 'product-photo/image-loads'],
  ['font', 'gallery-page-fonts/font-loads'],
  ['video-error', 'intro-video/video-plays'],
  ['captions', 'intro-video/captions-available'],
  ['captions-file', 'intro-video/captions-available'],
  ['motion', 'new-badge/stays-still'],
  ['script-file', 'gallery-page/files-load'],
] as const) {
  test(`fault "${fault}" gives exactly one confirmed finding`, async ({ panel }) => {
    const snapshot = await findings(panel, await run(panel, fault));
    expect(names(snapshot.defects)).toEqual([finding]);
    expect(snapshot.defects[0]!.state).toBe('confirmed');
    expect(names(snapshot.hypotheses)).toEqual([]);
    expect(snapshot.json).not.toMatch(/synthetic-secret|127\.0\.0\.1/);
  });
}

test('a stalled video is a confirmed finding', async ({ panel }) => {
  const snapshot = await findings(panel, await run(panel, 'stall', { durationMs: 6_000 }));
  expect(names(snapshot.defects)).toEqual(['intro-video/video-plays']);
  expect(snapshot.defects[0]!.actual).toMatch(/had no data for \d+ ms/);
});

test('a WebGL context that comes back is a pass', async ({ panel }) => {
  const sample = await run(panel, 'context-recovers');
  expect(sample.contextEvents.map((e) => e.type)).toEqual(['lost', 'restored']);
  expect(names((await findings(panel, sample)).defects)).toEqual([]);
});

test('blank or unreadable pixels never confirm a failure; the owner’s look does', async ({ panel }) => {
  const blank = await run(panel, 'canvas-blank');
  expect(blank.targets[0]!.pixels).toBe('uniform');
  const guessed = await findings(panel, blank);
  expect(names(guessed.defects)).toEqual([]);
  expect(names(guessed.hypotheses)).toEqual(['sales-chart/canvas-draws']);

  const looked = await findings(panel, blank, [{ component: 'sales-chart', rule: 'canvas-draws', outcome: 'fail' }]);
  expect(names(looked.defects)).toEqual(['sales-chart/canvas-draws']);
  expect(looked.defects[0]!.fingerprint).toBe(guessed.hypotheses[0]!.fingerprint);

  const tainted = await run(panel, 'canvas-tainted');
  expect(tainted.targets[0]!.pixels).toBe('unreadable');
  const unread = await findings(panel, tainted);
  expect(names([...unread.defects, ...unread.hypotheses])).toEqual([]);
  expect(names(unread.untested)).toEqual(['sales-chart/canvas-draws']);
});

test('uncaught errors are unsupported by default and reported, redacted, when asked for', async ({ panel }) => {
  const off = await run(panel, 'errors');
  expect(off.errors).toEqual([]);
  expect(off.sources.find((s) => s.source === 'page-errors')).toMatchObject({ supported: false });
  expect(sampleObservations(off, TARGETS, context).some((o) => o.rule === 'no-uncaught-errors')).toBe(false);

  const on = await run(panel, 'errors', { watchPageErrors: true });
  expect(on.errors.map((e) => [e.type, e.message])).toEqual([
    ['TypeError', 'Uncaught TypeError: Cannot read the order of [email]'],
    ['RangeError', 'RangeError: Page 12 is out of range'],
  ]);
  expect(names((await findings(panel, on)).defects)).toEqual(['gallery-page/no-uncaught-errors']);
});

test('blocking time, layout shift and a slow click are measured and attributed', async ({ panel }) => {
  const value = (s: RuntimeSample, metric: string) => s.values.find((v) => v.metric === metric)!.value;
  expect(value(await run(panel, 'busy'), 'blockingTime')).toBeGreaterThanOrEqual(190);
  const shift = await run(panel, 'shift');
  expect(value(shift, 'layoutShift')).toBeGreaterThan(value(await run(panel), 'layoutShift') + 0.02);
  expect(shift.contributors.filter((c) => c.metric === 'layoutShift').map((c) => c.name)).toContain('sales-chart');
  const targets: RuntimeTarget[] = [{ component: 'more-button', selector: '#more', kind: 'other' }];
  const click = await run(panel, 'slow-click', { targets }, async (page) => {
    await page.waitForTimeout(600);
    await page.click('#more');
  });
  expect(value(click, 'interactionLatency')).toBeGreaterThanOrEqual(192);
  expect(click.contributors.filter((c) => c.metric === 'interactionLatency').map((c) => c.name)).toContain('more-button');
});

test('cold, warm and delayed loads against owner budgets', async ({ panel }) => {
  test.setTimeout(120_000);
  const DELAY = 400;
  const page = await panel.context().newPage();
  const cdp = await page.context().newCDPSession(page);
  const url = `${site.url}/gallery.html`;
  const collect = async (profile: RuntimeSample['profile'], before: () => Promise<unknown>) => {
    const samples: RuntimeSample[] = [];
    for (let i = 0; i < MIN_SAMPLES; i++) {
      await before();
      await page.goto(url, { waitUntil: 'commit' });
      const r = await check(panel, await tabIdOf(panel, url), inputFor(url, { profile, durationMs: 1_500 }));
      if (r.status !== 'complete') throw new Error(r.reason);
      samples.push(r.sample);
    }
    return samples;
  };
  const clear = () => cdp.send('Network.clearBrowserCache');
  const cold = await collect({ name: 'cold', how: 'browser cache cleared before each load' }, clear);
  const warm = await collect({ name: 'warm', how: 'loaded before, cache kept' }, () => page.goto('about:blank'));
  site.delay(DELAY);
  const slow = await collect({ name: 'slow-network', how: `${DELAY} ms delay per file in the test server` }, clear);
  const all = [...cold, ...warm, ...slow];
  expect(cold.every((s) => s.assets.cached === 0)).toBe(true);
  expect(warm.every((s) => s.assets.cached > 0)).toBe(true);

  // The limit lies between an undelayed and a delayed file, so the verdict does not depend on this machine's speed.
  const verdicts = (['cold', 'warm', 'slow-network'] as const).map((profile) => compareWithBudget({ metric: 'fontLoad', profile, limit: DELAY - 50 }, all));
  expect(verdicts.map((v) => v.verdict)).toEqual(['within', 'within', 'over']);
  expect(verdicts[2]!.likely).toEqual([expect.objectContaining({ name: 'font /assets/box.ttf', confidence: 'medium', samples: MIN_SAMPLES })]);
  expect(verdicts[2]!.explanation).toContain('The cause was not measured');

  const snapshot = await snapshotOf(panel, verdicts.map((v) => budgetObservation(v, all, context)!));
  expect(names(snapshot.defects)).toEqual(['gallery-page/budget-fontLoad-slow-network']);
});

test('the observer leaves nothing behind and stops when cancelled or when the page is left', async ({ panel }) => {
  const page = await panel.context().newPage();
  const url = `${site.url}/gallery.html`;
  await page.goto(url);
  const tabId = await tabIdOf(panel, url);
  const left = () =>
    panel.evaluate(async (id) => (await chrome.scripting.executeScript({ target: { tabId: id }, func: () => '__biaQaStop' in globalThis }))[0]!.result, tabId);

  const first = check(panel, tabId, inputFor(url, { durationMs: 1_500 }));
  await expect.poll(left).toBe(true);
  await expect(check(panel, tabId, inputFor(url))).rejects.toThrow(/Another runtime check/);
  expect((await first).status).toBe('complete');
  expect(await left()).toBe(false);

  const reloaded = check(panel, tabId, inputFor(url, { durationMs: 10_000 }));
  await expect.poll(left).toBe(true);
  await page.goto(`${site.url}/gallery.html?again`);
  expect(await reloaded).toMatchObject({ status: 'interrupted', reason: expect.stringMatching(/left or reloaded/) });
  expect(await left()).toBe(false);

  await page.goto(url);
  const cancelled = check(panel, tabId, inputFor(url, { durationMs: 20_000 }));
  await expect.poll(left).toBe(true);
  await cancelCheck(panel);
  expect(await cancelled).toMatchObject({ status: 'interrupted', reason: 'The check was cancelled.' });
  await expect.poll(left).toBe(false);
});

test('a page that was not cleared, or without access, is refused', async ({ panel }) => {
  const page = await panel.context().newPage();
  const url = `${site.url}/gallery.html`;
  await page.goto(url);
  const tabId = await tabIdOf(panel, url);
  await expect(check(panel, tabId, inputFor(`${site.url}/other.html`))).rejects.toThrow(/not show the page that was cleared/);
  // The e2e build has no permission for this address.
  const other = `${FIXTURE_OTHER}/contact.html`;
  await page.goto(other);
  await expect(check(panel, await tabIdOf(panel, other), inputFor(other))).rejects.toThrow(/no access to this page/);
});
