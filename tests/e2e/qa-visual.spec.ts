/**
 * Visual checks (#350) on synthetic pages in real Chromium: the browser
 * matrix, seeded defects next to clean look-alikes, and approved pictures.
 * The last test runs the live path of the built extension.
 */
import { writeFileSync } from 'node:fs';
import type { BrowserContext, Page } from '@playwright/test';
import { allSitesBuild, expect, FIXTURE, test } from './fixtures';
import { visualMatrix } from '../../src/qa/visual/matrix';
import { runVisualChecks } from '../../src/qa/visual/runVisualChecks';
import type { VisualReport, VisualRunRequest } from '../../src/qa/visual/types';
import type { QaScope } from '../../src/qa/types';
import { MemoryBaselines } from './fixtures/qa-visual/memoryBaselines';
import { decodePng, encodePng, fill, nodePixels } from './fixtures/qa-visual/png';
import { HELD_OUT, HELD_OUT_LOOKALIKES, LOOKALIKES, PAIRS, product } from './fixtures/qa-visual/pages';
import { bundle, PlaywrightPort } from './fixtures/qa-visual/playwrightPort';

const RUNS = 5;
const allowAll: QaScope = { check: async () => ({ ok: true }) };
const PHONE = { id: 'phone', width: 390, height: 600 };

/** The answer key: the check and the element each seeded page must be reported for. */
const EXPECTED: Record<string, { checkId: string; selector: string; outcome: 'fail' | 'uncertain' }> = {
  'wide-table': { checkId: 'visual.overflow', selector: '#prices', outcome: 'fail' },
  'cut-text': { checkId: 'visual.clipped', selector: '#about', outcome: 'fail' },
  'cut-button': { checkId: 'visual.clipped', selector: '#pay', outcome: 'fail' },
  ellipsis: { checkId: 'visual.clipped', selector: '#name', outcome: 'uncertain' },
  'covered-button': { checkId: 'visual.hit-target', selector: '#buy', outcome: 'fail' },
  'half-covered-button': { checkId: 'visual.hit-target', selector: '#buy', outcome: 'uncertain' },
  'chat-bubble': { checkId: 'visual.sticky-bar', selector: '#send', outcome: 'fail' },
  'overlapping-text': { checkId: 'visual.overlap', selector: '#sub', outcome: 'fail' },
  'fixed-header': { checkId: 'visual.sticky-bar', selector: '#title', outcome: 'fail' },
  'anchor-under-header': { checkId: 'visual.sticky-bar', selector: '#returns', outcome: 'uncertain' },
  'cut-dialog': { checkId: 'visual.modal-cutoff', selector: '#ask', outcome: 'fail' },
  'late-banner': { checkId: 'visual.layout-shift', selector: '#body', outcome: 'fail' },
  'missing-picture': { checkId: 'visual.media', selector: '#photo', outcome: 'fail' },
  'stretched-picture': { checkId: 'visual.media', selector: '#photo', outcome: 'uncertain' },
  'text-outside-button': { checkId: 'visual.spill', selector: '#go', outcome: 'fail' },
  // Held-out set.
  'long-word': { checkId: 'visual.overflow', selector: '#code', outcome: 'fail' },
  'cut-in-grid': { checkId: 'visual.clipped', selector: '#plan', outcome: 'fail' },
  'fixed-footer': { checkId: 'visual.sticky-bar', selector: '#last', outcome: 'fail' },
  'covered-field': { checkId: 'visual.hit-target', selector: '#who', outcome: 'fail' },
  'columns-collide': { checkId: 'visual.overlap', selector: '#a', outcome: 'fail' },
  'wide-dialog': { checkId: 'visual.modal-cutoff', selector: '#d', outcome: 'fail' },
  'tiny-picture': { checkId: 'visual.media', selector: '#map', outcome: 'uncertain' },
  'clamped-text': { checkId: 'visual.clipped', selector: '#c', outcome: 'uncertain' },
};

let script: string;
const pages = new Map<string, string>();
const picture = (w: number, h: number) => {
  const img = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
  fill(img, { x: 0, y: 0, width: w, height: h }, [90, 130, 170]);
  return encodePng(img).split(',')[1]!;
};

test.beforeAll(async () => { script = await bundle('src/qa/visual/measure.ts', 'BiaMeasure'); });

async function show(context: BrowserContext, id: string, html: string): Promise<{ page: Page; port: PlaywrightPort }> {
  pages.set(id, html.replace(/PNG(\d+)x(\d+)/g, (_m, w: string, h: string) => picture(Number(w), Number(h))));
  await context.unroute(`${FIXTURE}/qa-visual/*`).catch(() => undefined);
  await context.route(`${FIXTURE}/qa-visual/*`, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pages.get(new URL(r.request().url()).pathname.split('/').at(-1)!) ?? '' }));
  const page = await context.newPage();
  await page.goto(`${FIXTURE}/qa-visual/${id}?session=private#part`);
  return { page, port: await PlaywrightPort.open(page, script) };
}

const run = (port: PlaywrightPort, req: Partial<VisualRunRequest>, extra: Partial<Parameters<typeof runVisualChecks>[1]> = {}) =>
  runVisualChecks({ runId: 'r1', configs: [PHONE], ...req }, { scope: allowAll, browser: port, now: Date.now, ...extra });
const problems = (r: VisualReport) => r.results.filter((x) => x.outcome === 'fail' || x.outcome === 'uncertain');
const short = (r: VisualReport) => problems(r).map((x) => `${x.configId} ${x.outcome} ${x.checkId} ${x.elements?.[0]?.selector ?? ''}`).sort();

test('a visible description list cannot hide a whole row in non-scrollable overflow', async ({ context }) => {
  const html = (overflow: string) => `<!doctype html><meta charset="utf-8"><style>
    body { font: 16px/24px sans-serif } dl, dd { margin: 0 }
    .summary { height: 48px; overflow-y: ${overflow} }
    .parked { height: 24px; overflow: hidden }
  </style>
  <div class="summary"><dl><dt>Class</dt><dd>Ceramics</dd><dt id="address-label">Address</dt><dd id="address">Ash Lane</dd></dl></div>
  <div class="parked">Coming soon<dl><dt>Class</dt><dd>Printmaking</dd></dl></div>`;
  for (const [overflow, expected] of [['hidden', ['#address', '#address-label']], ['auto', []]] as const) {
    const { page, port } = await show(context, 'description-list', html(overflow));
    const report = await run(port, {});
    expect(problems(report).filter((r) => r.checkId === 'visual.clipped' && r.outcome === 'fail').map((r) => r.elements?.[0]?.selector).sort()).toEqual(expected);
    await page.close();
  }
});

for (const set of [{ name: 'seeded', pairs: PAIRS, plain: LOOKALIKES }, { name: 'held-out', pairs: HELD_OUT, plain: HELD_OUT_LOOKALIKES }]) test(`${set.name} set: every defect is found, no look-alike is reported, and five runs agree`, async ({ context }) => {
  test.setTimeout(240_000);
  let [tp, fp, fn, unstable] = [0, 0, 0, 0];
  const wrong: string[] = [];
  const cases = [...set.pairs.flatMap((p) => [{ id: `${p.id}-broken`, html: p.broken, want: EXPECTED[p.id]! }, { id: `${p.id}-clean`, html: p.clean, want: undefined }]), ...set.plain.map((l) => ({ ...l, want: undefined }))];
  for (const c of cases) {
    const { page, port } = await show(context, c.id, c.html);
    const seen: string[] = [];
    for (let i = 0; i < RUNS; i++) {
      const report = await run(port, {});
      seen.push(JSON.stringify(short(report)));
      if (i) continue;
      const found = problems(report);
      const hit = c.want && found.find((r) => r.checkId === c.want!.checkId && r.outcome === c.want!.outcome && r.elements?.some((e) => e.selector === c.want!.selector));
      if (hit) tp++;
      else if (c.want) { fn++; wrong.push(`missed ${c.id}`); }
      // A second report of the same defect by another check on the same element is not a false one.
      const extra = found.filter((r) => r !== hit && !(c.want && r.elements?.some((e) => e.selector === c.want!.selector)));
      fp += extra.length;
      wrong.push(...extra.map((r) => `false ${c.id}: ${r.checkId} ${r.message}`));
    }
    if (new Set(seen).size > 1) { unstable++; wrong.push(`unstable ${c.id}: ${[...new Set(seen)].join(' / ')}`); }
    await page.close();
  }
  const score = { pages: cases.length, seeded: set.pairs.length, tp, fp, fn, precision: tp / (tp + fp), recall: tp / (tp + fn), runs: RUNS, unstable };
  if (process.env.QA_VISUAL_REPORT) writeFileSync(`${process.env.QA_VISUAL_REPORT}.${set.name}.json`, JSON.stringify({ score, wrong }, null, 2));
  expect(wrong).toEqual([]);
  expect(score).toMatchObject({ tp: set.pairs.length, fp: 0, fn: 0, unstable: 0 });
});

test('the matrix records what each setting really was and finds defects only where they occur', async ({ context }) => {
  test.setTimeout(120_000);
  const css = '#go{width:210px;white-space:nowrap;display:block}@media(prefers-color-scheme:dark){#t{height:10px;overflow:hidden}}@media(prefers-reduced-motion:reduce){#m{width:2000px}}';
  const { port } = await show(context, 'matrix', `<!doctype html><html lang="en"><meta charset="utf-8"><style>body{margin:8px;font:16px sans-serif}button{padding:6px;border:1px solid}#wide{width:600px}${css}</style><h1 id="t">Lamps</h1><button id="go">Go to the checkout now</button><div id="wide"><p id="w">Fixed width text</p></div><p id="m">Motion</p></html>`);
  const configs = visualMatrix();
  const report = await run(port, { configs, measure: { observeMs: 50 } });
  expect(report.configs).toHaveLength(configs.length);
  for (const [i, c] of configs.entries()) {
    const e = report.configs[i]!.environment!;
    expect(e.viewport, c.id).toEqual({ width: c.width / (c.zoom ?? 1), height: c.height / (c.zoom ?? 1), dpr: c.zoom ?? 1 });
    expect(e, c.id).toMatchObject({ fontsReady: true, colorScheme: c.colorScheme ?? 'light', reducedMotion: !!c.reducedMotion, locale: 'en', orientation: c.width > c.height ? 'landscape' : 'portrait' });
    expect(e.browser).toMatch(/^Chrome \d+$/);
    expect(e.url).toBe(`${FIXTURE}/qa-visual/matrix`); // no query, no fragment
  }
  const failed = (check: string) => report.results.filter((r) => r.checkId === check && r.outcome === 'fail').map((r) => r.configId);
  expect(failed('visual.overflow').sort()).toEqual([...configs.filter((c) => c.width / (c.zoom ?? 1) < 600 || c.reducedMotion).map((c) => c.id)].sort());
  expect(failed('visual.spill').sort()).toEqual(configs.filter((c) => c.longStrings).map((c) => c.id).sort());
  expect(failed('visual.clipped').sort()).toEqual(configs.filter((c) => c.colorScheme === 'dark').map((c) => c.id).sort());
});

test('scrolling through the page tests controls below the fold and puts the page back', async ({ context }) => {
  const html = (over: string) => `<!doctype html><html lang="en"><style>body{margin:8px}.b{position:relative;height:60px}#c{position:absolute;inset:0;${over}}</style><h1>Shop</h1><p style="height:1500px">Text</p><div class="b"><button id="low">Order</button><div id="c"></div></div></html>`;
  const { page, port } = await show(context, 'below', html(''));
  const without = await run(port, {});
  expect(problems(without)).toEqual([]);
  expect(without.results.find((r) => r.checkId === 'visual.hit-target')).toMatchObject({ outcome: 'untested' });
  await port.scrollTo(30);
  const live = await run(port, { configs: ['current'], scroll: true });
  expect(short(live)).toEqual(['current fail visual.hit-target #low']);
  expect(await page.evaluate(() => scrollY)).toBe(30);
});

test('approved pictures: noise and clocks pass, defects fail, a redesign is only a question', async ({ context }) => {
  test.setTimeout(120_000);
  const repo = new MemoryBaselines();
  const against = 'rev-1';
  const check = async (v: Parameters<typeof product>[0], clock: string, revision: string, over: Partial<VisualRunRequest> = {}) => {
    const { page, port } = await show(context, 'product', product(v, clock));
    const report = await run(port, { capture: { allowed: true, runId: 'r1' }, baseline: { environment: 'staging', state: 'default', revision, against }, measure: { ownerMasks: ['#customer'] }, ...over }, { pixels: nodePixels, baselines: repo });
    await page.close();
    return { report, port };
  };
  const first = await check('approved', '09:41:07', against);
  expect(first.report.results.find((r) => r.checkId === 'visual.baseline')).toMatchObject({ outcome: 'untested', message: expect.stringContaining('waits for your approval') });
  expect(repo.baselines.size).toBe(0);

  // Private fields, the owner's area and the clock are black in the only picture that exists, and listed.
  const cfg = first.report.configs[0]!;
  expect(cfg.masks.map((m) => `${m.kind} ${m.selector}`).sort()).toEqual(['dynamic #seen', 'owner #customer', 'password #pw', 'payment #card']);
  const img = decodePng(cfg.candidate!.image);
  for (const m of cfg.masks) expect(img.data.slice((Math.round(m.rect.y + m.rect.height / 2) * img.width + Math.round(m.rect.x + m.rect.width / 2)) * 4).slice(0, 3), m.selector).toEqual(new Uint8ClampedArray([0, 0, 0]));
  expect(JSON.stringify([...repo.candidates.values()])).not.toMatch(/synthetic-secret|Fictional Customer|session=private/);

  const [candidate] = repo.candidates.values();
  expect(await repo.approve({ key: candidate!.key, oldDigest: null, newDigest: candidate!.digest }, 1)).toMatchObject({ ok: true });

  const outcome = async (v: Parameters<typeof product>[0]) => {
    const seen: string[] = [];
    for (let i = 0; i < RUNS; i++) seen.push(JSON.stringify((await check(v, `1${i}:22:5${i}`, 'rev-2')).report.results.filter((r) => /baseline|changed-region|missing-control/.test(r.checkId) || r.outcome === 'fail').map((r) => `${r.outcome} ${r.checkId} ${r.elements?.[0]?.selector ?? ''}`)));
    expect(new Set(seen).size, `${v} is stable`).toBe(1);
    return JSON.parse(seen[0]!) as string[];
  };
  expect(await outcome('same')).toEqual(['pass visual.baseline ']);
  expect(await outcome('noise')).toEqual(['pass visual.baseline ']);
  expect(await outcome('clipping')).toEqual(expect.arrayContaining(['fail visual.clipped #buy', 'fail visual.changed-region #buy']));
  expect(await outcome('covered')).toEqual(expect.arrayContaining(['fail visual.hit-target #buy', 'fail visual.changed-region #buy']));
  const removed = await outcome('removed');
  expect(removed).toContain('uncertain visual.missing-control #wish');
  expect(removed.filter((r) => r.startsWith('fail'))).toEqual([]);
  expect(await outcome('redesign')).toEqual(['uncertain visual.changed-region #buy']);
  // 30 more runs, one approval: the reference is still the first picture.
  expect([...repo.baselines.values()].map((b) => b.digest)).toEqual([candidate!.digest]);

  // A mask that hides nearly everything makes an unchanged page a question, and a mask that fits nothing stops the capture.
  const most = await check('approved', '09:41:07', against, { measure: { ownerMasks: ['html'] } });
  expect(most.report.configs[0]!.maskedShare).toBeGreaterThan(0.5);
  expect(most.report.results.find((r) => r.checkId === 'visual.baseline')?.outcome).toBe('uncertain');
  const lost = await check('approved', '09:41:07', against, { measure: { ownerMasks: ['#no-such-area'] } });
  expect(lost.port.captures).toBe(0);
  expect(lost.report.results.find((r) => r.checkId === 'visual.baseline')).toMatchObject({ outcome: 'untested', message: expect.stringContaining('matches nothing') });
});

test('a private field that moves during the capture is never kept', async ({ context }) => {
  const moving = product('approved', '09:41:07').replace('</main>', '</main><script>setInterval(()=>{const p=document.getElementById("pw");p.style.marginLeft=(performance.now()%97)+"px"},4)</script>');
  const { port } = await show(context, 'moving', moving);
  const repo = new MemoryBaselines();
  const report = await run(port, { capture: { allowed: true, runId: 'r1' }, baseline: { environment: 'staging', state: 'default', revision: 'a', against: 'a' } }, { pixels: nodePixels, baselines: repo });
  expect(report.results.find((r) => r.checkId === 'visual.baseline')).toMatchObject({ outcome: 'untested' });
  expect(repo.candidates.size).toBe(0);
  expect(report.configs[0]!.candidate).toBeUndefined();
});

test.describe('live extension', () => {
  test.use({ extPath: allSitesBuild() });

  test('checks the window as it is, through the real content script and capture, and changes nothing', async ({ context, panel }) => {
    const live = await bundle('tests/e2e/fixtures/qa-visual/livePath.ts', 'BiaLive');
    const { page } = await show(context, 'live', product('covered', '09:41:07'));
    const before = await page.evaluate(() => [innerWidth, innerHeight, scrollY, document.documentElement.outerHTML.length]);
    const tabId = await panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)!.id!, page.url());
    await panel.evaluate(live);
    await page.bringToFront();
    const out = await panel.evaluate((id) => (globalThis as unknown as { BiaLive: { liveRun(tabId: number): Promise<{ report: VisualReport; again: VisualReport; approved: unknown; ms: number }> } }).BiaLive.liveRun(id), tabId);
    if (process.env.QA_VISUAL_LIVE) writeFileSync(process.env.QA_VISUAL_LIVE, JSON.stringify(out, null, 2));
    const { report, again } = out;
    expect(report.results.filter((r) => r.outcome === 'fail').map((r) => `${r.configId} ${r.checkId} ${r.elements![0]!.selector}`)).toEqual(['current visual.hit-target #buy', 'current visual.hit-target #wish']);
    // It cannot resize or restyle the window, and says so.
    for (const id of ['320-portrait', '390-dark']) expect(report.results.filter((r) => r.configId === id)).toMatchObject([{ checkId: 'visual.configuration', outcome: 'untested', message: expect.stringContaining('does not resize') }]);
    expect(report.configs.find((c) => c.configId === 'current')!.masks.map((m) => m.kind).sort()).toEqual(['dynamic', 'password', 'payment']);
    expect(out.approved).toMatchObject({ ok: true });
    expect(again.results.find((r) => r.checkId === 'visual.baseline')).toMatchObject({ outcome: 'pass' });
    expect(await page.evaluate(() => [innerWidth, innerHeight, scrollY, document.documentElement.outerHTML.length])).toEqual(before);
  });
});
