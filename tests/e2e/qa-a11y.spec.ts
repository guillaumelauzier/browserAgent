import type { Page } from '@playwright/test';
import { A11Y_SCRIPT_FILE, chromeA11yPort } from '../../src/qa/a11y/chromePort';
import { runKeyboardChecks, type KeyboardPlan, type KeyboardReport } from '../../src/qa/a11y/keyboard';
import { runA11yScan } from '../../src/qa/a11y/run';
import type { A11yReport, A11yResult } from '../../src/qa/a11y/types';
import type { QaOutcome, QaScope } from '../../src/qa/types';
import { playwrightDriver } from './a11yDriver';
import { expect, FIXTURE, test } from './fixtures';

/**
 * Accessibility checks (#351) on matched pairs: a broken page and its accessible twin. The expected answers are
 * here, never in src/. The live path runs in the extension; real keys come from Playwright.
 */
const allow: QaScope = { check: async () => ({ ok: true }) };
const url = (name: string) => `${FIXTURE}/qa-a11y/${name}.html`;

/** "rule selector" of each element with this outcome. */
const found = (r: { results: A11yResult[] }, outcome: QaOutcome) =>
  r.results.filter((x) => x.outcome === outcome).flatMap((x) => (x.elements?.length ? x.elements : [{ selector: '-' }]).map((e) => `${x.checkId.slice(5)} ${e.selector}`)).sort();

/** The live path: the background function with its chrome calls made by the extension's own page. */
async function live(panel: Page, tabId: number, scope: QaScope = allow, exceptions?: { logo?: string[] }): Promise<A11yReport> {
  const page = chromeA11yPort({
    tabUrl: (id) => panel.evaluate(async (t) => (await chrome.tabs.get(t)).url ?? '', id),
    inject: (id, file) => panel.evaluate(async ([t, f]) => void (await chrome.scripting.executeScript({ target: { tabId: t }, files: [f] })), [id, file] as const),
    detectLanguage: (text) => panel.evaluate((t) => chrome.i18n.detectLanguage(t), text),
    call: (id, method, args) => panel.evaluate(async ([t, m, a]) => {
      const [r] = await chrome.scripting.executeScript({ target: { tabId: t }, func: (mm: string, aa: unknown[]) => (globalThis as unknown as { __biaQaA11y?: Record<string, (...x: unknown[]) => unknown> }).__biaQaA11y?.[mm]?.(...aa) ?? null, args: [m, a] });
      return r?.result;
    }, [id, method, args] as const),
  });
  return runA11yScan({ tabId, ...(exceptions && { exceptions }) }, { scope, domainAllowed: async () => true, page, now: Date.now });
}

test('live path: finds every seeded defect of the broken page and none on its twin', async ({ openFixture, panel }) => {
  const broken = await live(panel, (await openFixture('/qa-a11y/static-broken.html')).tabId);
  expect(found(broken, 'fail')).toEqual([
    'contrast.control #mail', 'contrast.control #name', 'contrast.control #phone',
    'contrast.text #alpha', 'contrast.text #bold', 'contrast.text #edge', 'contrast.text #group', 'contrast.text #large',
    'error.text #phone', 'image.alternative #rose', 'keyboard.reachable #fake',
    'label.association #content > form > label:nth-of-type(1)', 'label.field #mail', 'label.in-name #name', 'label.in-name #send', 'landmark.bypass #skip',
    'name.control #close', 'name.control #mail', 'name.frame #untitled',
    'role.control #custom', 'role.hidden-focus #ghost', 'target.size #near1', 'target.size #near2',
  ]);
  // #777 on white is 4.478:1 and must not be rounded up to 4.5.
  expect(broken.results.find((r) => r.elements?.[0]?.selector === '#edge')).toMatchObject({ outcome: 'fail', actual: '4.47:1', criterion: 'WCAG 2.2 SC 1.4.3' });
  expect(broken.results.find((r) => r.checkId === 'a11y.heading.order')).toMatchObject({ outcome: 'uncertain', advice: true });

  const clean = await live(panel, (await openFixture('/qa-a11y/static-clean.html')).tabId);
  expect(found(clean, 'fail')).toEqual([]);
  // Doubts stay doubts: a logo, text on a gradient, and a skip link that shows only when focused.
  expect(found(clean, 'uncertain')).toEqual(['contrast.text #logo', 'contrast.text #photo', 'keyboard.stop-visible html > body > a']);
  // No key was pressed, and the report says so.
  expect(found(clean, 'untested')).toEqual(['coverage.keyboard -']);
  expect(clean.summary.statement).toMatch(/not a statement that the page conforms/);
  expect(clean.focusOrder.stops.map((s) => s.selector).slice(0, 2)).toEqual(['html > body > a', 'html > body > header > nav > a:nth-of-type(1)']);
});

test('live path: reports a visible status hidden from Chromium accessibility and accepts an exposed equivalent', async ({ context, openFixture, panel }) => {
  const path = '/qa-a11y/live-exposure.html';
  await context.route(`${FIXTURE}${path}`, (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><title>Save status</title><main>
    <div aria-hidden="true"><p id="missing" role="status">Collection point saved.</p></div>
    <p id="duplicate" aria-hidden="true" role="status">Preferences saved.</p>
    <p role="status" style="position:absolute;overflow:hidden;height:1px;width:1px;clip-path:inset(50%)">Preferences saved.</p>
    <p hidden aria-hidden="true" role="status">Background status.</p>
    <p role="status">Delivery confirmed.</p>
  </main></html>` }));
  const { page, tabId } = await openFixture(path);
  await expect(page.locator('#missing')).toBeVisible();
  const cdp = await context.newCDPSession(page);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  const text = nodes.filter((node) => !node.ignored).map((node) => node.name?.value);
  expect(text).toContain('Preferences saved.');
  expect(text).toContain('Delivery confirmed.');
  expect(text).not.toContain('Collection point saved.');
  const report = await live(panel, tabId);
  expect(found(report, 'fail').filter((result) => result.startsWith('status.exposure'))).toEqual(['status.exposure #missing']);
});

test('live path: frames, canvas and closed shadow roots are named as untested, and the scope decides about frames', async ({ openFixture, panel }) => {
  const { tabId, page } = await openFixture('/qa-a11y/limits.html');
  await page.frameLocator('#other').locator('button').first().waitFor();
  const r = await live(panel, tabId);
  expect(found(r, 'untested')).toEqual(['coverage.canvas #chart', 'coverage.frame #other', 'coverage.keyboard -', 'coverage.shadow #closed']);
  // The same-origin frame and the open shadow root were read.
  expect(found(r, 'fail')).toEqual(['name.control #open >>> #shadow-nameless', 'name.control #same >>> #nameless']);
  expect(r.focusOrder.stops.map((s) => s.selector)).toEqual(['#first', '#top-button', '#same >>> #nameless', '#same >>> #inner-ok', '#other', '#open >>> #shadow-nameless', '#open >>> #shadow-ok']);

  const refused = await live(panel, tabId, { check: async ({ url: u }) => (u.endsWith('inner.html') ? { ok: false, code: 'PATH', reason: 'outside the project' } : { ok: true }) });
  expect(found(refused, 'untested')).toContain('coverage.frame #same');
  expect(found(refused, 'fail')).toEqual(['name.control #open >>> #shadow-nameless']);
});

test('live path: the check adds nothing to the page, and content.js does not carry it', async ({ openFixture, panel }) => {
  const { tabId, page } = await openFixture('/qa-a11y/static-broken.html');
  const before = await page.content();
  await live(panel, tabId);
  expect(await page.content()).toBe(before);
  expect(await page.evaluate(() => '__biaQaA11y' in globalThis)).toBe(false);
  const texts = await panel.evaluate(async (files) => Promise.all(files.map(async (f) => (await fetch(`/${f}`)).text())), ['content.js', A11Y_SCRIPT_FILE]);
  expect(texts.map((t) => t.includes('__biaQaA11y'))).toEqual([false, true]);
});

test('live path: the language, the other colour scheme and the focus styles are judged without changing the page', async ({ openFixture, panel }) => {
  const { tabId, page } = await openFixture('/qa-a11y/states-broken.html');
  // What the page could notice: changed elements, and transitions that start or end.
  await page.evaluate(() => {
    const w = window as unknown as { noticed: string[] };
    w.noticed = [];
    new MutationObserver((m) => w.noticed.push(...m.map((x) => x.type))).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    for (const e of ['transitionrun', 'transitioncancel', 'focusin', 'scroll']) document.addEventListener(e, () => w.noticed.push(e), true);
  });
  const rules = () => page.evaluate(() => [...document.styleSheets].flatMap((s) => [...s.cssRules].map((r) => r.cssText)).join('\n') + document.adoptedStyleSheets.length);
  const colours = () => page.evaluate(() => [...document.querySelectorAll('*')].map((e) => { const c = getComputedStyle(e); return `${c.color} ${c.backgroundColor} ${c.outline}`; }).join('\n'));
  const before = [await rules(), await colours()];
  const broken = await live(panel, tabId);
  expect(found(broken, 'fail')).toEqual(['contrast.other-scheme #note', 'focus.style #late', 'focus.style #lost', 'language.page -']);
  expect(broken.results.find((r) => r.checkId === 'a11y.contrast.other-scheme')!.message).toMatch(/^In dark display: /);
  expect(broken.results.find((r) => r.checkId === 'a11y.language.page')).toMatchObject({ actual: 'declared "en", written mostly in "fr"', criterion: 'WCAG 2.2 SC 3.1.1' });
  expect([await rules(), await colours()]).toEqual(before);
  await page.waitForTimeout(700);
  expect(await page.evaluate(() => (window as unknown as { noticed: string[] }).noticed)).toEqual([]);
  // The text that was compared is not in the report.
  expect(JSON.stringify(broken)).not.toContain('carnet');

  // In dark display the same problem is seen directly, and the light one is the other.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(700);
  expect(found(await live(panel, tabId), 'fail')).toEqual(['contrast.text #note', 'focus.style #late', 'focus.style #lost', 'language.page -']);

  const clean = await live(panel, (await openFixture('/qa-a11y/states-clean.html')).tabId);
  expect(found(clean, 'fail')).toEqual([]);
  expect(found(clean, 'uncertain')).toEqual([]);
  expect(clean.results.filter((r) => r.outcome === 'pass').map((r) => r.checkId)).toEqual(expect.arrayContaining(['a11y.contrast.other-scheme', 'a11y.focus.style', 'a11y.language.page']));
});

const PLAN: KeyboardPlan = {
  skipLink: { link: '#skip', target: '#content' },
  overlays: [{ kind: 'menu', opener: '#menu-button', overlay: '#menu' }, { kind: 'dialog', opener: '#open', overlay: '#dialog', close: '#no' }],
  activations: [{ control: '#details', key: 'Enter', shows: '#more' }, { control: '#details', key: 'Space', shows: '#more' }],
  forms: [{ submit: '#submit', fields: ['#qty'] }],
};
async function keys(page: Page, name: string, plan: KeyboardPlan = {}, frames: string[] = []): Promise<KeyboardReport> {
  const driver = await playwrightDriver(page, name.startsWith('http') ? name : url(name), frames);
  return runKeyboardChecks(plan, { scope: allow, driver, now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
}

test('real keys: the accessible page passes with its menu, dialog, skip link and form', async ({ context }) => {
  const r = await keys(await context.newPage(), 'keyboard-clean', PLAN);
  expect(found(r, 'fail')).toEqual([]);
  expect(found(r, 'uncertain')).toEqual([]);
  expect(found(r, 'untested')).toEqual([]);
  const order = ['#skip', '#nav1', '#nav2', '#plain', '#small', '#gift', '#day', '#menu-button', '#open', '#details', '#qty', '#submit', '#end'];
  expect(r.tested.forward.map((s) => s.selector)).toEqual(order);
  expect(r.tested.backward.map((s) => s.selector)).toEqual([...order].reverse());
  expect(r.tested.overlays.map((o) => o.stops.map((s) => s.selector))).toEqual([['#item1', '#item2'], ['#yes', '#no']]);
  // Passing means something was observed for each part.
  expect(found(r, 'pass')).toEqual(expect.arrayContaining(['keyboard.dismiss #menu', 'keyboard.dismiss #dialog', 'keyboard.overlay-focus #dialog', 'keyboard.overlay-focus #open', 'keyboard.skip-link #skip', 'keyboard.error-focus #qty', 'error.text -', 'keyboard.focus-visible #gift', 'keyboard.focus-visible #no']));
});

test('real keys: hidden focus, a leaking dialog, a dead menu, skip link and button, and a silent error are found', async ({ context }) => {
  const r = await keys(await context.newPage(), 'keyboard-broken', PLAN);
  expect(found(r, 'fail')).toEqual([
    'error.text #qty',
    'keyboard.activation #details', 'keyboard.activation #details', // Enter and Space
    'keyboard.dismiss #menu', 'keyboard.error-focus #submit',
    'keyboard.focus-obscured #under', 'keyboard.focus-visible #nav2', 'keyboard.focus-visible #plain',
    'keyboard.overlay-focus #details', 'keyboard.overlay-focus #menu', 'keyboard.overlay-focus #open',
    'keyboard.skip-link #skip',
  ]);
  // #nav2 has an outline in the colour of the page: a style check alone would pass it.
  expect(r.results.find((x) => x.checkId === 'a11y.keyboard.focus-visible' && x.elements?.[0]?.selector === '#nav2')!.actual).toContain('not one pixel');
});

test('real keys: a keyboard trap fails; one that Escape or Shift+Tab leaves is a doubt', async ({ context }) => {
  const page = await context.newPage();
  const trap = await keys(page, 'trap');
  expect(found(trap, 'fail')).toEqual(['keyboard.trap #bold']);
  expect(trap.results.find((x) => x.outcome === 'fail')).toMatchObject({ criterion: 'WCAG 2.2 SC 2.1.2', actual: 'never reached: #after' });
  for (const exit of ['?escape', '?back']) {
    const r = await keys(await context.newPage(), `${url('trap')}${exit}`);
    expect(found(r, 'fail')).toEqual([]);
    expect(found(r, 'uncertain')).toEqual(['keyboard.trap #bold']);
  }
});

test('the order worked out from the markup is the order Tab gives in Chromium', async ({ context }) => {
  const r = await keys(await context.newPage(), 'order');
  const expected = ['#early', '#late', '#a', '#legend', '#soft', '#visible', '#r2', '#r3', '#closed', '#opened', '#unfolded', '#edit', '#player', '#slots >>> #first', '#slots >>> #second', '#slotted', '#pass >>> #inner', '#z'];
  const page = await context.newPage();
  const driver = await playwrightDriver(page, url('order'));
  await driver.reset();
  const scan = await driver.scan();
  expect(scan.focus.stops.map((s) => s.selector)).toEqual(expected);
  // Chromium also stops on a scrolling area without a control: the computed order names that as a caveat.
  expect(r.tested.forward.map((s) => s.selector).filter((s) => s !== '#scroller')).toEqual(expected);
  expect(scan.focus.caveats.join()).toContain('scrolling area');
  expect(found(r, 'fail')).toEqual([]);

  const frames = await keys(await context.newPage(), 'limits', {}, [`${FIXTURE}/qa-a11y/inner.html`]);
  expect(frames.tested.forward.map((s) => s.selector)).toEqual(['#first', '#top-button', '#same >>> #nameless', '#same >>> #inner-ok', '#other', '#open >>> #shadow-nameless', '#open >>> #shadow-ok', '#closed']);
  expect(found(frames, 'untested')).toContain('coverage.keyboard #other');
});

test('a page of 4,500 elements is read in bounded time', async ({ context }) => {
  const page = await context.newPage();
  const driver = await playwrightDriver(page, url('static-clean'));
  await driver.reset();
  await page.evaluate(() => {
    const main = document.querySelector('main')!;
    for (let i = 0; i < 1_500; i++) main.insertAdjacentHTML('beforeend', `<div style="position:relative;background:#fff"><p>Row ${i}</p><a href="#r${i}" style="font-size:12px">Open ${i}</a></div>`);
  });
  const { ms, truncated } = await page.evaluate(() => {
    const api = (globalThis as unknown as { __biaQaA11y: { scan(o: unknown): { results: { checkId: string }[] } } }).__biaQaA11y;
    const t = performance.now();
    const r = api.scan({ frames: [], maxElements: 4_500 });
    return { ms: performance.now() - t, truncated: r.results.some((x) => x.checkId === 'a11y.coverage.page') };
  });
  test.info().annotations.push({ type: 'scan-ms', description: String(Math.round(ms)) });
  console.log(`a11y scan of 4,500 elements: ${Math.round(ms)} ms`);
  expect(truncated).toBe(true); // 4,500 of about 4,550
  expect(ms).toBeLessThan(10_000);
});
