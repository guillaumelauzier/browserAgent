/** Visual checks (#350): rules, pixel comparison, baselines and the run's gates, without a browser. */
import { describe, expect, it, vi } from 'vitest';
import { IndexedDbBaselines, RETENTION, explainMissing, keyId, type StoredShot } from '../../src/qa/visual/baselines';
import { compareImages, elementsAt } from '../../src/qa/visual/diff';
import { extensionVisualPort } from '../../src/qa/visual/extensionPort';
import { configMismatch, visualMatrix } from '../../src/qa/visual/matrix';
import { canScrollClear, evaluate } from '../../src/qa/visual/rules';
import { runVisualChecks } from '../../src/qa/visual/runVisualChecks';
import type { BaselineKey, ElementFact, PageMeasure, RgbaImage, VisualBrowserPort, VisualRunRequest } from '../../src/qa/visual/types';
import type { QaScope, QaScopeAction } from '../../src/qa/types';
import { MemoryBaselines } from '../e2e/fixtures/qa-visual/memoryBaselines';
import { decodePng, encodePng, fill, nodePixels } from '../e2e/fixtures/qa-visual/png';

const W = 200;
const H = 160;
const canvas = (rgb: [number, number, number] = [255, 255, 255]): RgbaImage => {
  const img = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) };
  fill(img, { x: 0, y: 0, width: W, height: H }, rgb);
  return img;
};
const button = (over: Partial<ElementFact> = {}): ElementFact => ({ selector: '#buy', kind: 'control', role: 'button', name: 'Buy', rect: { x: 20, y: 20, width: 80, height: 30 }, hit: { tested: 9, blocked: 0, centre: false }, ...over });
const measured = (over: Partial<PageMeasure> = {}): PageMeasure => ({
  url: 'https://shop.example.test/cart', documentId: 'd1', viewport: { width: W, height: H, dpr: 1, clientWidth: W }, scroll: { x: 0, y: 0, maxY: 0 }, contentWidth: W,
  clipsX: false, rtl: false, locale: 'en', browser: 'Chrome 140', colorScheme: 'light', reducedMotion: false, fontsReady: true, modalOpen: false,
  elements: [button()], wide: [], truncated: 0, textOverlaps: [], bars: [], dialogs: [], anchors: [], shift: { supported: true, score: 0, sources: [], windowMs: 0 }, masks: [], maskProblems: [], frames: 0, ...over,
});
const KEY: BaselineKey = { environment: 'staging', page: 'https://shop.example.test/cart', revision: 'a', state: 'open', width: W, height: H, dpr: 1, browser: 'Chrome 140', colorScheme: 'light', reducedMotion: false, locale: 'en', longStrings: false };
const shot = (digest: string, capturedAt = 0, key = KEY): StoredShot => ({ id: keyId(key), key, digest, image: '', masks: [], painted: [], elements: [], defects: [], capturedAt });

function setup(over: { m?: () => PageMeasure; image?: () => RgbaImage; deny?: QaScopeAction[]; port?: Partial<VisualBrowserPort> } = {}) {
  const asked: string[] = [];
  const scope: QaScope = { check: async (r) => { asked.push(`${r.action} ${r.url}`); return over.deny?.includes(r.action) ? { ok: false, code: 'NO', reason: `${r.action} is off` } : { ok: true }; } };
  const m = over.m ?? (() => measured());
  const browser = { url: async () => 'https://shop.example.test/cart?id=1', measure: vi.fn(async () => m()), capture: vi.fn(async () => encodePng((over.image ?? canvas)())), ...over.port };
  const baselines = new MemoryBaselines();
  const request: VisualRunRequest = { runId: 'r1', capture: { allowed: true, runId: 'r1' }, baseline: { environment: 'staging', state: 'open', revision: 'a', against: 'a' } };
  const run = (r: Partial<VisualRunRequest> = {}, ports = {}) => runVisualChecks({ ...request, ...r }, { scope, browser, pixels: nodePixels, baselines, now: () => 5, ...ports });
  const approve = async () => { const [c] = baselines.candidates.values(); return baselines.approve({ key: c!.key, oldDigest: null, newDigest: c!.digest }, 1); };
  return { run, asked, browser, baselines, approve };
}
const baselineOf = (r: Awaited<ReturnType<typeof runVisualChecks>>) => r.results.find((x) => x.checkId === 'visual.baseline');

describe('pixel comparison', () => {
  it('counts scattered pixels as noise and groups a real change into one region', () => {
    const [a, b] = [canvas(), canvas()];
    for (const [x, y] of [[5, 5], [60, 40], [150, 120]] as const) fill(b, { x, y, width: 1, height: 1 }, [0, 0, 0]);
    expect(compareImages(a, b)).toEqual({ regions: [], noise: 3, changed: 3 });
    fill(b, { x: 80, y: 70, width: 40, height: 10 }, [0, 90, 0]);
    expect(compareImages(a, b)).toMatchObject({ noise: 3, regions: [{ rect: { x: 80, y: 70, width: 40, height: 10 }, pixels: 400 }] });
  });

  it('many single pixels side by side stay noise', () => {
    const [a, b] = [canvas(), canvas()];
    for (let x = 0; x < W; x += 5) for (let y = 0; y < H; y += 5) fill(b, { x, y, width: 1, height: 1 }, [0, 0, 0]);
    expect(compareImages(a, b)).toMatchObject({ regions: [], noise: 40 * 32 });
  });

  it('ignores a differently smoothed edge, but not a line that is gone', () => {
    const [a, b] = [canvas(), canvas()];
    for (const [img, grey] of [[a, 100], [b, 170]] as const) {
      fill(img, { x: 0, y: 0, width: 50, height: H }, [0, 0, 0]);
      fill(img, { x: 50, y: 0, width: 1, height: H }, [grey, grey, grey]);
    }
    expect(compareImages(a, b).regions).toEqual([]);
    fill(a, { x: 60, y: 100, width: 80, height: 1 }, [0, 0, 0]);
    expect(compareImages(a, b).regions).toHaveLength(1);
  });

  it('leaves masked areas out and maps a region to the smallest element holding it', () => {
    const [a, b] = [canvas(), canvas()];
    fill(b, { x: 20, y: 20, width: 30, height: 10 }, [0, 0, 0]);
    expect(compareImages(a, b, { masks: [{ x: 15, y: 15, width: 40, height: 20 }] }).changed).toBe(0);
    const at = elementsAt({ x: 20, y: 20, width: 30, height: 10 }, [{ id: 'card', rect: { x: 0, y: 0, width: 150, height: 100 } }, { id: 'button', rect: { x: 18, y: 18, width: 40, height: 14 } }, { id: 'far', rect: { x: 100, y: 100, width: 10, height: 10 } }]);
    expect(at.map((e) => e.id)).toEqual(['button', 'card']);
  });
});

describe('layout rules', () => {
  const only = (m: PageMeasure, checkId: string) => evaluate(m).filter((r) => r.checkId === checkId).map((r) => r.outcome);

  it('names every check, and passes a clean page', () => {
    const r = evaluate(measured());
    expect(new Set(r.map((x) => x.outcome))).toEqual(new Set(['pass']));
    expect(r).toHaveLength(9);
  });

  it('never reports unmeasured things as passing', () => {
    expect(only(measured({ elements: [button({ hit: undefined })] }), 'visual.hit-target')).toEqual(['untested']);
    expect(only(measured({ shift: { supported: false, score: 0, sources: [], windowMs: 0 } }), 'visual.layout-shift')).toEqual(['untested']);
    expect(only(measured({ frames: 1, truncated: 3 }), 'visual.coverage')).toEqual(['untested', 'untested']);
  });

  it('does not call text cut in a fallback font a defect', () => {
    const cut = [button({ clip: { x: 30, y: 0, by: '#box' } })];
    expect(only(measured({ elements: cut }), 'visual.clipped')).toEqual(['fail']);
    expect(only(measured({ elements: cut, fontsReady: false }), 'visual.clipped')).toEqual(['uncertain']);
  });

  it('a page that hides sideways overflow cuts content, but not a parked menu', () => {
    const at = (x: number, placed?: true) => measured({ clipsX: true, contentWidth: 400, elements: [button({ rect: { x, y: 20, width: 80, height: 30 }, ...(placed && { placed }) })] });
    expect(only(at(160), 'visual.clipped')).toEqual(['fail']);
    expect(only(at(210), 'visual.clipped')).toEqual(['fail']);
    expect(only(at(210, true), 'visual.clipped')).toEqual(['pass']);
  });

  it('a bar only hides what no scroll position frees', () => {
    const view = { height: 600, maxY: 1000 };
    expect(canScrollClear(500, 40, { top: 0, bottom: 64 }, view)).toBe(true);
    expect(canScrollClear(10, 40, { top: 0, bottom: 64 }, view)).toBe(false);
    expect(canScrollClear(1540, 40, { top: 530, bottom: 600 }, view)).toBe(false);
    expect(canScrollClear(1440, 40, { top: 530, bottom: 600 }, view)).toBe(true);
  });
});

describe('matrix', () => {
  it('covers the five widths in both orientations, dark, zoom, reduced motion and long texts', () => {
    const m = visualMatrix();
    for (const w of [320, 390, 768, 1024, 1440]) expect(new Set(m.filter((c) => c.width === w).map((c) => c.width > c.height))).toEqual(new Set([true, false]));
    expect(m.filter((c) => c.longStrings).map((c) => c.width)).toEqual([320, 390, 768, 1024, 1440]);
    for (const has of [m.some((c) => c.colorScheme === 'dark'), m.some((c) => c.reducedMotion), m.some((c) => c.zoom === 4)]) expect(has).toBe(true);
    expect(new Set(m.map((c) => c.id)).size).toBe(m.length);
  });

  it('believes only what the page measured', () => {
    const c = { id: 'x', width: 400, height: 320, zoom: 2 };
    expect(configMismatch(c, measured(), true)).toBeUndefined();
    expect(configMismatch(c, measured(), false)).toContain('zoom');
    expect(configMismatch({ ...c, zoom: 1 }, measured(), true)).toContain('200×160, not 400×320');
    expect(configMismatch({ id: 'd', width: W, height: H, colorScheme: 'dark' }, measured(), true)).toContain('light');
  });
});

describe('baseline store', () => {
  let n = 0;
  const open = (limits = RETENTION) => new IndexedDbBaselines(limits, `qa-visual-test-${n++}`);

  it('is only replaced by naming both digests, and survives reopening', async () => {
    const name = `qa-visual-test-${n++}`;
    const repo = new IndexedDbBaselines(RETENTION, name);
    await repo.saveCandidate(shot('one'), 0);
    expect(await repo.load(KEY)).toBeUndefined();
    expect(await repo.approve({ key: KEY, oldDigest: 'x', newDigest: 'one' }, 1)).toMatchObject({ ok: false, code: 'BASELINE_CHANGED' });
    expect(await repo.approve({ key: KEY, oldDigest: null, newDigest: 'two' }, 1)).toMatchObject({ ok: false, code: 'UNKNOWN_CANDIDATE' });
    expect(await repo.approve({ key: KEY, oldDigest: null, newDigest: 'one' }, 1)).toMatchObject({ ok: true });
    await repo.saveCandidate(shot('two'), 2);
    expect((await new IndexedDbBaselines(RETENTION, name).load(KEY))!.digest).toBe('one');
    expect(await repo.approve({ key: KEY, oldDigest: null, newDigest: 'two' }, 3)).toMatchObject({ ok: false, code: 'BASELINE_CHANGED' });
    expect(await repo.approve({ key: KEY, oldDigest: 'one', newDigest: 'two' }, 3)).toMatchObject({ ok: true });
    expect((await repo.load(KEY))!.history).toEqual([{ from: null, to: 'one', at: 1 }, { from: 'one', to: 'two', at: 3 }]);
    await repo.clear();
    expect(await repo.keys()).toEqual([]);
  });

  it('two approvals of the same baseline cannot both win', async () => {
    const repo = open();
    await repo.saveCandidate(shot('one'), 0);
    await repo.saveCandidate(shot('two'), 0);
    const r = await Promise.all(['one', 'two'].map((d) => repo.approve({ key: KEY, oldDigest: null, newDigest: d }, 1)));
    expect(r.filter((x) => x.ok)).toHaveLength(1);
  });

  it('keeps a limited number for a limited time', async () => {
    const repo = open({ baselines: 2, baselineMs: 100, candidates: 2, candidateMs: 50 });
    for (const [i, revision] of ['a', 'b', 'c'].entries()) {
      const key = { ...KEY, revision };
      await repo.saveCandidate(shot(revision, i, key), i);
      const r = await repo.approve({ key, oldDigest: null, newDigest: revision }, i);
      expect(r.ok && r.evicted.map((k) => k.revision)).toEqual(revision === 'c' ? ['a'] : []);
    }
    expect((await repo.prune(200)).length).toBe(2);
    for (const d of ['x', 'y', 'z']) await repo.saveCandidate(shot(d, d.charCodeAt(0)), 125);
    expect(await repo.approve({ key: KEY, oldDigest: null, newDigest: 'x' }, 125)).toMatchObject({ ok: false });
    expect(await repo.approve({ key: KEY, oldDigest: null, newDigest: 'z' }, 125)).toMatchObject({ ok: true });
  });

  it('every part of the key counts, and a near miss is explained', () => {
    for (const [k, v] of Object.entries({ environment: 'live', page: 'p', revision: 'b', state: 's', width: 1, height: 1, dpr: 2, browser: 'Chrome 141', colorScheme: 'dark', reducedMotion: true, locale: 'de', longStrings: true })) expect(keyId({ ...KEY, [k]: v }), k).not.toBe(keyId(KEY));
    expect(explainMissing({ ...KEY, browser: 'Chrome 141' }, [KEY])).toContain('browser Chrome 140 instead of Chrome 141');
  });
});

describe('run', () => {
  it('does nothing without a scope', async () => {
    const s = setup();
    const r = await s.run({}, { scope: undefined });
    expect(r.stopped).toContain('No project scope');
    expect(r.results.map((x) => x.outcome)).toEqual(['untested']);
    expect(s.browser.measure).not.toHaveBeenCalled();
    expect(s.browser.capture).not.toHaveBeenCalled();
  });

  it('takes no picture without permission for exactly this run, or when the scope refuses', async () => {
    for (const capture of [undefined, { allowed: true as const, runId: 'another' }]) {
      const s = setup();
      const r = await s.run({ capture });
      expect(baselineOf(r)).toMatchObject({ outcome: 'untested', message: expect.stringContaining('not allowed for this run') });
      expect(r.results.some((x) => x.checkId === 'visual.overflow' && x.outcome === 'pass')).toBe(true);
      expect(s.browser.capture).not.toHaveBeenCalled();
      expect(s.asked.some((a) => a.startsWith('capture'))).toBe(false);
    }
    const s = setup({ deny: ['capture'] });
    expect(baselineOf(await s.run())).toMatchObject({ outcome: 'untested', message: expect.stringContaining('capture is off') });
    expect(s.browser.capture).not.toHaveBeenCalled();
  });

  it('a page read outside the scope is dropped', async () => {
    const s = setup({ m: () => measured({ url: 'https://other.example.test/', elements: [button({ clip: { x: 30, y: 0, by: '#x' } })] }) });
    const scope: QaScope = { check: async (r) => (r.url.includes('other') ? { ok: false, code: 'NO', reason: 'other site' } : { ok: true }) };
    expect((await s.run({}, { scope })).results).toMatchObject([{ checkId: 'visual.configuration', outcome: 'untested' }]);
  });

  it('never makes or changes a baseline, also when the approved one is missing, different or damaged', async () => {
    let image = canvas();
    const s = setup({ image: () => image });
    expect(baselineOf(await s.run())?.outcome).toBe('untested');
    expect(s.baselines.baselines.size).toBe(0);
    await s.approve();
    expect(baselineOf(await s.run())?.outcome).toBe('pass');
    image = canvas([200, 200, 255]);
    expect((await s.run()).results.filter((r) => r.checkId === 'visual.changed-region')).toMatchObject([{ outcome: 'uncertain' }]);
    expect(baselineOf(await s.run({ baseline: { environment: 'staging', state: 'open', revision: 'b', against: 'z' } }))).toMatchObject({ outcome: 'untested', message: expect.stringContaining('version a instead of z') });
    const [b] = s.baselines.baselines.values();
    b!.image = encodePng(canvas([1, 2, 3]));
    expect(baselineOf(await s.run())).toMatchObject({ outcome: 'untested', message: expect.stringContaining('damaged') });
    expect(s.baselines.calls.filter((c) => c === 'approve')).toHaveLength(1);
  });

  it('calls a change a defect only when a new layout defect explains it', async () => {
    let m = measured();
    let image = canvas();
    const s = setup({ m: () => m, image: () => image });
    await s.run();
    await s.approve();
    image = canvas();
    fill(image, { x: 30, y: 25, width: 40, height: 10 }, [200, 0, 0]);
    expect((await s.run()).results.filter((r) => r.outcome === 'fail')).toEqual([]);
    m = measured({ elements: [button({ clip: { x: 40, y: 0, by: '#box' } })] });
    const r = await s.run();
    expect(r.results.filter((x) => x.outcome === 'fail').map((x) => [x.checkId, x.isNew])).toEqual([['visual.clipped', true], ['visual.changed-region', true]]);
  });

  it('a defect already in the approved version is not new and does not turn a change into a defect', async () => {
    let image = canvas();
    const s = setup({ m: () => measured({ elements: [button({ clip: { x: 40, y: 0, by: '#box' } })] }), image: () => image });
    await s.run();
    await s.approve();
    image = canvas();
    fill(image, { x: 30, y: 25, width: 40, height: 10 }, [0, 0, 200]);
    const r = await s.run();
    expect(r.results.find((x) => x.checkId === 'visual.clipped')).toMatchObject({ outcome: 'fail', isNew: false });
    expect(r.results.find((x) => x.checkId === 'visual.changed-region')?.outcome).toBe('uncertain');
  });

  const masks: PageMeasure['masks'] = [{ kind: 'password', rect: { x: 20, y: 60, width: 60, height: 20 }, selector: '#pw', reason: 'password field' }];
  const secret = () => { const i = canvas(); fill(i, { x: 30, y: 65, width: 20, height: 8 }, [10, 20, 30]); return i; };

  it('stores only the painted picture, and lists the mask', async () => {
    const s = setup({ m: () => measured({ masks }), image: secret });
    const r = await s.run();
    expect(r.configs[0]!.masks).toEqual(masks);
    const [c] = s.baselines.candidates.values();
    const img = decodePng(c!.image);
    for (let x = 16; x < 84; x++) expect([...img.data.slice((68 * W + x) * 4, (68 * W + x) * 4 + 3)]).toEqual([0, 0, 0]);
    expect([...img.data.slice(0, 3)]).toEqual([255, 255, 255]);
  });

  it('keeps nothing when the mask cannot be trusted', async () => {
    let k = 0;
    const cases: [string, Parameters<typeof setup>[0], object, string?][] = [
      ['a mask problem', { m: () => measured({ maskProblems: ['The mask "#x" matches nothing on this page.'] }) }, {}, 'No picture was taken'],
      ['a field that keeps moving', { m: () => measured({ masks: [{ ...masks[0]!, rect: { ...masks[0]!.rect, x: 20 + k++ } }] }) }, {}],
      ['a painter that misses', { m: () => measured({ masks }), image: secret }, { pixels: { ...nodePixels, redactor: { redact: async (d: string) => ({ dataUrl: d, covered: [] }) } } }, 'could not be painted over'],
      ['a painter that lies', { m: () => measured({ masks }), image: secret }, { pixels: { ...nodePixels, redactor: { redact: async (d: string, r: never[]) => ({ dataUrl: d, covered: r }) } } }],
      ['a picture of another size', { m: () => measured({ masks, viewport: { width: W, height: 300, dpr: 1, clientWidth: W } }), image: secret }, {}],
      ['web fonts still loading', { m: () => measured({ fontsReady: false }) }, {}],
    ];
    for (const [name, over, ports, why] of cases) {
      const s = setup(over);
      const r = await s.run({}, ports);
      expect(baselineOf(r)?.outcome, name).toBe('untested');
      if (why) expect(baselineOf(r)?.message, name).toContain(why);
      expect(s.baselines.candidates.size, name).toBe(0);
      expect(r.configs[0]!.candidate, name).toBeUndefined();
    }
  });

  it('an unchanged page that is mostly hidden stays a question', async () => {
    const s = setup({ m: () => measured({ masks: [{ ...masks[0]!, rect: { x: 0, y: 0, width: W, height: 100 } }] }) });
    await s.run();
    await s.approve();
    expect(baselineOf(await s.run())).toMatchObject({ outcome: 'uncertain', message: expect.stringContaining('hidden') });
  });

  it('refuses a mask that is black but transparent', async () => {
    const s = setup({ m: () => measured({ masks }), image: secret });
    const pixels = {
      ...nodePixels,
      redactor: {
        async redact(image: string, rects: Parameters<typeof nodePixels.redactor.redact>[1]) {
          const out = await nodePixels.redactor.redact(image, rects);
          const decoded = decodePng(out.dataUrl);
          const { x, y } = out.covered[0]!;
          decoded.data[(y * decoded.width + x) * 4 + 3] = 0;
          return { ...out, dataUrl: encodePng(decoded) };
        },
      },
    };
    const r = await s.run({}, { pixels });
    expect(baselineOf(r)?.outcome).toBe('untested');
    expect(s.baselines.candidates.size).toBe(0);
  });

  it('stops between steps when cancelled, and reports the rest as untested', async () => {
    const stop = new AbortController();
    const s = setup({ m: () => { stop.abort(); return measured(); } });
    const r = await s.run({ configs: ['current', { id: 'b', width: W, height: H }] }, { signal: stop.signal });
    expect(r.stopped).toContain('stopped');
    expect(r.results.map((x) => [x.configId, x.outcome])).toEqual([['current', 'untested'], ['b', 'untested']]);
    expect(s.browser.measure).toHaveBeenCalledTimes(1);
    expect(s.browser.capture).not.toHaveBeenCalled();
  });

  it('asks before scrolling, and does not scroll when refused', async () => {
    const scrollTo = vi.fn(async () => undefined);
    const s = setup({ deny: ['interact'], m: () => measured({ scroll: { x: 0, y: 0, maxY: 900 } }), port: { scrollTo } });
    const r = await s.run({ scroll: true });
    expect(scrollTo).not.toHaveBeenCalled();
    expect(r.results.find((x) => x.checkId === 'visual.coverage')).toMatchObject({ outcome: 'untested', message: expect.stringContaining('interact is off') });
    expect(r.results.some((x) => x.checkId === 'visual.overflow' && x.outcome === 'pass')).toBe(true);
  });

  it('keeps the layout results when the screenshot fails', async () => {
    const s = setup({ port: { capture: async () => { throw new Error('Only the active tab of a window can be captured.'); } } });
    const r = await s.run();
    expect(baselineOf(r)).toMatchObject({ outcome: 'untested', message: expect.stringContaining('active tab') });
    expect(r.results.some((x) => x.checkId === 'visual.overflow' && x.outcome === 'pass')).toBe(true);
  });
});

describe('live port', () => {
  it('reads nothing the browser policy refuses, and can neither resize nor scroll', async () => {
    const executeAction = vi.fn(async () => ({ success: false, error: { code: 'POLICY_BLOCKED', message: 'blocked site', retryable: false } }));
    const content = { request: vi.fn() };
    const port = extensionVisualPort({ executeAction: executeAction as never, content: content as never, tabId: 3 });
    await expect(port.measure({ observeMs: 0 })).rejects.toThrow('blocked site');
    await expect(port.capture!()).rejects.toThrow('blocked site');
    expect(content.request).not.toHaveBeenCalled();
    expect(port.configure).toBeUndefined();
    expect(port.scrollTo).toBeUndefined();
  });
});
