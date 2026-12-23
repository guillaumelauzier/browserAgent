import type { Page } from '@playwright/test';
import { expect, FIXTURE, test } from './fixtures';
import type { PageSnapshot } from '../../src/shared/types/results';
import type { Envelope } from '../../src/shared/types/messages';

/**
 * #346 in real Chromium, where layout, styles, media queries and frames are real: a read that may use the held
 * observation always says what a new scan says. Requests go from the service worker to the installed content script.
 * Synthetic page. Times are printed, not asserted.
 */
const PAGE = `<!doctype html><html><head><title>Observation (synthetic)</title><style id="css">
  body { margin: 0 } .panel { height: 60px; overflow: auto } .panel button { display: block; height: 30px }
  @media (max-width: 700px) { #wide { display: none } }
  #menu { display: none } #hover:hover + #menu { display: block }
  #fade { transition: transform 200ms linear } #fade.go { transform: translateX(300px) }
</style></head><body>
  <button id="wide">Wide only</button><button id="hover">Menu</button><button id="menu">Hidden item</button>
  <label>Name <input id="name" value="Ann"></label><label><input type="checkbox" id="box"> Box</label>
  <div class="panel" id="panel">${Array.from({ length: 10 }, (_, i) => `<button>Row ${i}</button>`).join('')}</div>
  <div id="card">Card</div><button id="fade">Fade</button><div id="host"></div>
  <iframe id="frame" src="/observation-frame.html?1" width="300" height="100"></iframe><div style="height: 3000px"></div>
</body></html>`;

test('a shared read equals a new scan after every kind of change (rerender, virtual list, styles, layout, frame switch)', async ({ context, openFixture, exec, extensionId }) => {
  void extensionId;
  await context.route(`${FIXTURE}/observation.html`, (r) => r.fulfill({ body: PAGE, contentType: 'text/html; charset=utf-8' }));
  await context.route(/observation-frame\.html/, (r) => r.fulfill({ body: `<!doctype html><button>Frame ${new URL(r.request().url()).search.slice(1)}</button>`, contentType: 'text/html; charset=utf-8' }));
  const { page, tabId } = await openFixture('/observation.html');
  expect((await exec({ type: 'snapshot', tabId })).success).toBe(true);
  const sw = context.serviceWorkers()[0]!;
  const read = async (shared: boolean, waitMs?: number): Promise<PageSnapshot> => {
    const options = { includeHidden: true, maxElements: 2000, ...(shared && { reuse: { scope: 'e2e', ...(waitMs && { waitMs }) } }) };
    const r = (await sw.evaluate(([id, o]) => chrome.tabs.sendMessage(id as number, { channel: 'bia', type: 'snapshot', options: o }, { frameId: 0 }), [tabId, options] as const)) as Envelope<PageSnapshot>;
    if (!r.ok) throw new Error(r.error.message);
    return r.data;
  };
  const plain = ({ reused: _r, generation: _g, ...s }: PageSnapshot) => s;

  await read(true);
  expect((await read(true)).reused).toBe(true);

  const changes: [string, (p: Page) => Promise<unknown>][] = [
    ['value set by a script', (p) => p.evaluate(() => ((document.getElementById('name') as HTMLInputElement).value = 'Zoë 🙂'))],
    ['checked set by a script', (p) => p.evaluate(() => ((document.getElementById('box') as HTMLInputElement).checked = true))],
    ['rerender', (p) => p.evaluate(() => document.getElementById('hover')!.replaceWith(document.getElementById('hover')!.cloneNode(true)))],
    ['virtual list rows recycled', (p) => p.evaluate(() => document.querySelectorAll('#panel button').forEach((b, i) => (b.firstChild!.nodeValue = `Row ${i + 50}`)))],
    ['panel scrolled', (p) => p.evaluate(() => (document.getElementById('panel')!.scrollTop = 90))],
    ['window scrolled', (p) => p.evaluate(() => window.scrollTo(0, 40))],
    ['CSSOM rule added', (p) => p.evaluate(() => (document.getElementById('css') as HTMLStyleElement).sheet!.insertRule('#fade { visibility: hidden }'))],
    ['CSSOM rule edited in place', (p) => p.evaluate(() => ((document.getElementById('css') as HTMLStyleElement).sheet!.cssRules[0] as CSSStyleRule).style.setProperty('visibility', 'visible'))],
    ['adopted stylesheet: text becomes a control', (p) => p.evaluate(() => { const s = new CSSStyleSheet(); s.replaceSync('#card { cursor: pointer }'); document.adoptedStyleSheets = [s]; })],
    ['media query', (p) => p.setViewportSize({ width: 600, height: 500 })],
    ['hover', (p) => p.hover('#hover')],
    ['shadow root attached later', (p) => p.evaluate(() => (document.getElementById('host')!.attachShadow({ mode: 'open' }).innerHTML = '<button id="s">Shadow</button>'))],
    ['change inside the shadow root', (p) => p.evaluate(() => (document.getElementById('host')!.shadowRoot!.getElementById('s')!.textContent = 'Shadow 2'))],
    ['route change', (p) => p.evaluate(() => history.pushState(null, '', '/observation.html?next'))],
  ];
  for (const [name, change] of changes) {
    const before = await read(true);
    await change(page);
    const shared = await read(true);
    expect(shared.reused, name).toBeUndefined();
    expect(plain(shared), name).toEqual(plain(await read(false)));
    expect(plain(shared), `${name}: the change must show`).not.toEqual(plain(before));
  }

  // Every read during a transition is of that moment: the control never stays at a place it has left.
  await page.evaluate(() => document.getElementById('fade')!.classList.add('go'));
  const xs: number[] = [];
  for (let i = 0; i < 40; i++) {
    xs.push((await read(true)).elements.find((e) => e.name === 'Fade')!.box.x);
    await page.waitForTimeout(10);
  }
  expect(xs.at(-1)! - xs[0]!).toBeGreaterThan(200);
  expect(plain(await read(true))).toEqual(plain(await read(false)));

  // A frame that navigates holds a new document: through the whole pipeline, its old content is never given again.
  const names = async () => ((await exec({ type: 'snapshot', tabId, includeHidden: true, maxElements: 2000 })).result as PageSnapshot).elements.filter((e) => e.ref.startsWith('f')).map((e) => e.name);
  expect(await names()).toEqual(['Frame 1']);
  await page.evaluate(() => ((document.getElementById('frame') as HTMLIFrameElement).contentWindow!.location.href = '/observation-frame.html?2'));
  await expect(page.frameLocator('#frame').getByRole('button')).toHaveText('Frame 2');
  expect(await names()).toEqual(['Frame 2']);

  // A wait ends with the change, not with its time.
  await read(true);
  await page.evaluate(() => setTimeout(() => document.body.prepend(Object.assign(document.createElement('button'), { textContent: 'Late' })), 100));
  const t0 = Date.now();
  expect((await read(true, 1_000)).elements.some((e) => e.name === 'Late')).toBe(true);
  expect(Date.now() - t0).toBeLessThan(700);
});

test('time of a checked read and of a scan on a page with 1,800 controls (printed)', async ({ context, openFixture, exec }) => {
  const rows = Array.from({ length: 600 }, (_, i) => `<div><h3>Row ${i}</h3><div><span>text <b>${i}</b></span><p>para</p></div><label>Field ${i} <input value="v${i}"></label><button>Delete ${i}</button><input type="checkbox" aria-label="c${i}"></div>`).join('');
  await context.route(`${FIXTURE}/observation-large.html`, (r) => r.fulfill({ body: `<!doctype html><title>Large</title>${rows}`, contentType: 'text/html; charset=utf-8' }));
  const { tabId } = await openFixture('/observation-large.html');
  expect((await exec({ type: 'snapshot', tabId })).success).toBe(true);
  const sw = context.serviceWorkers()[0]!;
  const r = await sw.evaluate(async (id) => {
    const time = async (shared: boolean) => {
      const out: number[] = [];
      let reused = 0;
      for (let i = 0; i < 31; i++) {
        const t0 = performance.now();
        const x = (await chrome.tabs.sendMessage(id, { channel: 'bia', type: 'snapshot', options: { maxElements: 500, ...(shared && { reuse: { scope: 't' } }) } }, { frameId: 0 })) as { data: { reused?: true } };
        if (i) out.push(performance.now() - t0);
        if (x.data.reused) reused++;
      }
      out.sort((a, b) => a - b);
      return { p50: out[15]!, p95: out[28]!, reused };
    };
    return { scan: await time(false), shared: await time(true) };
  }, tabId);
  expect(r.scan.reused).toBe(0);
  expect(r.shared.reused).toBe(30);
  console.log(`BENCH observation, Chromium, 1,800 controls, message round trip included: scan p50=${r.scan.p50.toFixed(1)} ms p95=${r.scan.p95.toFixed(1)} ms; checked read p50=${r.shared.p50.toFixed(1)} ms p95=${r.shared.p95.toFixed(1)} ms`);
});
