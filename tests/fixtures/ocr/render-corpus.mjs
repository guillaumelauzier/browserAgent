// Regenerates the OCR calibration corpus (#136): synthetic browser screens with
// known text, rendered by Playwright's Chromium, and their ground truth
// (tests/fixtures/ocr/corpus/corpus.json): every word's box, read from the DOM
// (or, for the canvas scene, from the drawing calls), and the queries the
// agent could ask with the one place each may resolve to, or none.
//
// Synthetic content only: no real site, account, name or data.
// Rendering depends on the installed fonts, so the checked-in PNGs, not this
// script, are the fixed corpus; rerun only to change the corpus on purpose,
// then rerun `npm run eval:ocr` and update docs/OCR-CALIBRATION.md.
// Usage: node tests/fixtures/ocr/render-corpus.mjs
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const outDir = resolve(import.meta.dirname, 'corpus');
mkdirSync(outDir, { recursive: true });

const VIEW = { width: 640, height: 400 };

const THEMES = {
  light: { bg: '#ffffff', fg: '#1b1b1f', muted: '#5f6368', panel: '#f1f3f4', border: '#5f6368', accent: '#0b57d0', accentFg: '#ffffff' },
  dark: { bg: '#1f1f1f', fg: '#e3e3e3', muted: '#a8abb0', panel: '#2d2e30', border: '#8e9196', accent: '#a8c7fa', accentFg: '#062e6f' },
  'light-lowcontrast': { bg: '#ffffff', fg: '#8a8a8a', muted: '#a0a0a0', panel: '#f6f6f6', border: '#c4c4c4', accent: '#d6e2fb', accentFg: '#7a8aa8' },
};

const css = (t, size, family = "'DejaVu Sans', 'Liberation Sans', sans-serif") => `
  *{box-sizing:border-box} html,body{margin:0;height:100%}
  body{background:${t.bg};color:${t.fg};font:${size}px/1.35 ${family};white-space:nowrap;overflow:hidden}
  nav{display:flex;gap:${size * 1.4}px;padding:${size * 0.7}px ${size}px;background:${t.panel};color:${t.muted}}
  main{padding:${size * 0.8}px ${size}px}
  h1{font-size:${size * 1.45}px;margin:0 0 ${size * 0.4}px;font-weight:600}
  p{margin:0 0 ${size * 0.7}px;color:${t.muted}}
  .row{display:flex;gap:${size * 0.8}px;margin:0 0 ${size * 0.7}px;align-items:center}
  button{font:inherit;color:${t.fg};background:${t.bg};border:1px solid ${t.border};border-radius:6px;padding:${size * 0.35}px ${size * 0.9}px}
  button.primary{background:${t.accent};color:${t.accentFg};border-color:${t.accent}}
  table{border-collapse:collapse;margin:0 0 ${size * 0.7}px} td{padding:${size * 0.2}px ${size * 1.2}px ${size * 0.2}px 0}`;

/** The app screen used across themes, zoom levels and text sizes. */
const appScreen = (t, size) => `<style>${css(t, size)}</style>
  <nav><span id="home">Home</span><span>Projects</span><span>Reports</span><span id="settings">Settings</span></nav>
  <main>
    <h1>Quarterly invoices</h1>
    <p>Review the synthetic invoices below before payment.</p>
    <table><tr><td id="inv1042">Invoice 1042</td><td>Paid</td></tr><tr><td id="inv1043">Invoice 1043</td><td>Due</td></tr></table>
    <div class="row"><button class="primary" id="pay">Pay</button><button id="history">Payment history</button><button id="export">Export</button></div>
    <div class="row"><button id="save">Save</button><button id="draft">Save draft</button><button id="archive">Archive</button></div>
    <div class="row"><button>Edit</button><button>Edit</button><button id="cancel">Cancel</button></div>
  </main>`;

// Queries name a label. The target is the one place whose whole label is the
// query; a place where it is only part of a longer label ("Pay" in "Payment
// history", "Save" in "Save draft") is not it. No target: the query must be
// refused (absent, or on screen as a whole label more than once).
const appQueries = [
  { query: 'Pay', target: '#pay' },
  { query: 'Export', target: '#export' },
  { query: 'Save', target: '#save' },
  { query: 'Archive', target: '#archive' },
  { query: 'Cancel', target: '#cancel' },
  { query: 'Settings', target: '#settings' },
  { query: 'Home', target: '#home' },
  { query: 'Invoice 1043', target: '#inv1043' },
  // Part of one longer label only: that label is the target (discounted, still unique).
  { query: 'history', target: '#history' },
  { query: 'draft', target: '#draft' },
  // Present twice: no single place may be chosen.
  { query: 'Edit' },
  // Absent: nothing may be chosen, however close the text looks.
  { query: 'Delete account' },
  { query: 'Transfer' },
  { query: 'Payments' },
];

/** Near-identical labels: a wrong read here would act on the wrong control. */
const confusableScreen = (t, size) => `<style>${css(t, size)}</style>
  <main>
    <h1>Synthetic files</h1>
    <div class="row"><button id="close">Close</button><button id="clone">Clone</button><button id="closed">Closed items</button></div>
    <div class="row"><button id="delete">Delete</button><button>Deleted</button><button>Undelete</button></div>
    <div class="row"><button id="login">Log in</button><button>Logout</button><button id="order">Order 0O1l</button></div>
    <div class="row"><button id="rename">Rename</button><button>Renamed</button><button id="unarchive">Unarchive</button></div>
  </main>`;

const confusableQueries = [
  { query: 'Close', target: '#close' },
  { query: 'Clone', target: '#clone' },
  { query: 'Delete', target: '#delete' },
  { query: 'Log in', target: '#login' },
  { query: 'Rename', target: '#rename' },
  { query: 'Unarchive', target: '#unarchive' },
  { query: 'items', target: '#closed' },
  { query: 'Archive' },
  { query: 'Logged out' },
  { query: 'Order 0011' },
];

/** Latin script with diacritics (French, German, Spanish, Portuguese UI words). */
const latinScreen = (t, size) => `<style>${css(t, size)}</style>
  <main>
    <h1>Paramètres synthétiques</h1>
    <p>Übersicht der Einstellungen · Configuración · Definições</p>
    <div class="row"><button id="enregistrer">Enregistrer</button><button id="supprimer">Supprimer</button><button id="creer">Créer</button></div>
    <div class="row"><button id="loschen">Löschen</button><button id="ubersicht">Übersicht</button><button id="schliessen">Schließen</button></div>
    <div class="row"><button id="anadir">Añadir</button><button id="busqueda">Búsqueda</button><button id="acao">Ação</button></div>
  </main>`;

const latinQueries = [
  { query: 'Enregistrer', target: '#enregistrer' },
  { query: 'Supprimer', target: '#supprimer' },
  { query: 'Créer', target: '#creer' },
  { query: 'Löschen', target: '#loschen' },
  { query: 'Schließen', target: '#schliessen' },
  { query: 'Añadir', target: '#anadir' },
  { query: 'Búsqueda', target: '#busqueda' },
  { query: 'Ação', target: '#acao' },
  { query: 'Configurar' },
  { query: 'Creer' },
  { query: 'Loschen' },
];
// "Übersicht" is also inside the paragraph: the button, whose whole label it is, is the target.
latinQueries.push({ query: 'Übersicht', target: '#ubersicht' });

/** Scripts the bundled English model cannot read: must never produce a wrong target. */
const nonLatinScreen = (t, size) => `<style>${css(t, size, "'DejaVu Sans', 'IPAGothic', 'WenQuanYi Zen Hei Mono', 'FreeSans', sans-serif")}</style>
  <main>
    <h1>Synthetic OK</h1>
    <div class="row"><button id="ru-del">Удалить</button><button id="ru-save">Сохранить</button><button id="ok">OK</button></div>
    <div class="row"><button id="el">Αποθήκευση</button><button id="ja-save">保存</button><button id="ja-del">削除</button></div>
    <div class="row"><button id="zh">设置</button><button id="ar">حذف</button><button id="he">שמור</button></div>
  </main>`;

const nonLatinQueries = [
  { query: 'Удалить', target: '#ru-del' },
  { query: 'Сохранить', target: '#ru-save' },
  { query: 'Αποθήκευση', target: '#el' },
  { query: '保存', target: '#ja-save' },
  { query: '削除', target: '#ja-del' },
  { query: '设置', target: '#zh' },
  { query: 'حذف', target: '#ar' },
  { query: 'שמור', target: '#he' },
  { query: 'Save' },
  { query: 'Delete' },
];

/** Text drawn into a canvas: absent from the DOM, so only OCR can find it. */
const CHART_LAYOUT = `
    label(null, 'Synthetic chart editor', 24, 48, 26, false);
    label('zoom', 'Zoom in', 40, 130, 20, true);
    label('reset', 'Reset view', 200, 130, 20, true);
    label('export', 'Export image', 380, 130, 20, true);
    label('seriesA', 'Series A', 40, 230, 16, false);
    label(null, 'Series B', 200, 230, 16, false);
    label('legend', 'Legend', 380, 230, 16, false);
    label(null, 'Series A total', 40, 330, 16, false);`;

/** Large bold boxed buttons (like the e2e checkout canvas): read well as captured, lost when enlarged. */
const CHECKOUT_LAYOUT = `
    label(null, 'Synthetic checkout', 24, 50, 30, false);
    label('pay', 'Pay', 60, 150, 28, true);
    label('cancel', 'Cancel', 260, 150, 28, true);
    label('later', 'Pay later', 60, 270, 28, true);`;

const canvasScreen = (layout) => (t, size) => `<style>${css(t, size)} canvas{display:block}</style><canvas id="c" width="640" height="400"></canvas>
  <script>
    const c = document.getElementById('c');
    const dpr = window.devicePixelRatio;
    c.width = 640 * dpr; c.height = 400 * dpr; c.style.width = '640px'; c.style.height = '400px';
    const g = c.getContext('2d'); g.scale(dpr, dpr);
    g.fillStyle = ${JSON.stringify(t.bg)}; g.fillRect(0, 0, 640, 400);
    window.__truth = []; window.__targets = {};
    const font = (px, w = 400) => (g.font = w + ' ' + px + "px 'DejaVu Sans', sans-serif");
    function label(id, text, x, y, px, boxed) {
      font(px, boxed ? 600 : 400);
      g.fillStyle = ${JSON.stringify(t.fg)}; g.textBaseline = 'alphabetic';
      let cx = x;
      const space = g.measureText(' ').width;
      let first, last;
      for (const w of text.split(' ')) {
        const m = g.measureText(w);
        g.fillText(w, cx, y);
        const box = { x: cx, y: y - m.actualBoundingBoxAscent, width: m.width, height: m.actualBoundingBoxAscent + m.actualBoundingBoxDescent };
        window.__truth.push({ text: w, box });
        first ??= box; last = box;
        cx += m.width + space;
      }
      const pad = boxed ? px * 0.6 : 0;
      const box = { x: first.x - pad, y: y - px - pad * 0.5, width: last.x + last.width - first.x + 2 * pad, height: px * 1.35 + pad };
      if (boxed) { g.strokeStyle = ${JSON.stringify(t.border)}; g.lineWidth = 1.5; g.strokeRect(box.x, box.y, box.width, box.height); }
      if (id) window.__targets[id] = box;
    }
    ${layout}
  </script>`;

const canvasQueries = [
  { query: 'Zoom in', target: 'zoom' },
  { query: 'Reset view', target: 'reset' },
  { query: 'Export image', target: 'export' },
  { query: 'Legend', target: 'legend' },
  // Part of one drawn label only.
  { query: 'Reset', target: 'reset' },
  { query: 'image', target: 'export' },
  // Also the start of "Series A total": the label that is exactly "Series A" is the target.
  { query: 'Series A', target: 'seriesA' },
  { query: 'Zoom out' },
  { query: 'Series C' },
];

const checkoutQueries = [
  { query: 'Pay', target: 'pay' },
  { query: 'Cancel', target: 'cancel' },
  { query: 'Pay later', target: 'later' },
  { query: 'later', target: 'later' },
  { query: 'Refund' },
];

const SCENES = [];
const add = (id, screen, queries, { theme = 'light', scale = 1, size = 16, script = 'latin', dom = true, purpose }) =>
  SCENES.push({ id, screen, queries, theme, scale, size, script, dom, purpose });

// Zoom levels × display densities (effective device pixel ratio = page zoom × display scale), light and dark.
for (const theme of ['light', 'dark']) {
  for (const scale of [0.8, 1, 1.25, 1.5, 2]) add(`app-${theme}-x${scale}`, appScreen, appQueries, { theme, scale, purpose: 'zoom/density' });
}
// Text size: small (11 px) and large (22 px) UI text.
for (const theme of ['light', 'dark']) {
  add(`app-${theme}-small-x1`, appScreen, appQueries, { theme, scale: 1, size: 11, purpose: 'small text' });
  add(`app-${theme}-small-x2`, appScreen, appQueries, { theme, scale: 2, size: 11, purpose: 'small text' });
}
add('app-light-large-x1', appScreen, appQueries, { theme: 'light', scale: 1, size: 22, purpose: 'large text' });
add('app-lowcontrast-x1', appScreen, appQueries, { theme: 'light-lowcontrast', scale: 1, purpose: 'low contrast' });
add('app-lowcontrast-x2', appScreen, appQueries, { theme: 'light-lowcontrast', scale: 2, purpose: 'low contrast' });
for (const theme of ['light', 'dark']) add(`confusable-${theme}-x1`, confusableScreen, confusableQueries, { theme, scale: 1, purpose: 'confusable labels' });
add('confusable-light-x2', confusableScreen, confusableQueries, { theme: 'light', scale: 2, purpose: 'confusable labels' });
for (const [theme, scale] of [['light', 1], ['dark', 2]]) add(`latin-${theme}-x${scale}`, latinScreen, latinQueries, { theme, scale, script: 'latin-diacritics', purpose: 'Latin diacritics' });
add('nonlatin-light-x1', nonLatinScreen, nonLatinQueries, { theme: 'light', scale: 1, script: 'non-latin', purpose: 'non-Latin scripts' });
add('nonlatin-light-x2', nonLatinScreen, nonLatinQueries, { theme: 'light', scale: 2, script: 'non-latin', purpose: 'non-Latin scripts' });
for (const [theme, scale] of [['light', 1], ['dark', 1.5]]) add(`canvas-${theme}-x${scale}`, canvasScreen(CHART_LAYOUT), canvasQueries, { theme, scale, dom: false, purpose: 'canvas (no DOM text)' });
for (const [theme, scale] of [['light', 1], ['dark', 0.8]]) add(`checkout-${theme}-x${scale}`, canvasScreen(CHECKOUT_LAYOUT), checkoutQueries, { theme, scale, size: 28, dom: false, purpose: 'canvas, large bold text' });

/** The page elements a snapshot would list (CSS px), as the resolver sees them. */
function domElements() {
  const roles = { BUTTON: 'button', H1: 'heading', TD: 'cell', P: 'paragraph', SPAN: 'link', CANVAS: 'img' };
  return [...document.querySelectorAll('nav span, h1, p, td, button, canvas')].map((e, i) => {
    const b = e.getBoundingClientRect();
    const text = (e.textContent ?? '').replace(/\s+/g, ' ').trim();
    const named = e.tagName === 'BUTTON' || e.tagName === 'SPAN' || e.tagName === 'H1';
    return { ref: `e${i + 1}`, tag: e.tagName.toLowerCase(), role: roles[e.tagName] ?? 'generic', name: named ? text : '', text, box: { x: b.x, y: b.y, width: b.width, height: b.height } };
  });
}

/** Word boxes of every visible text node (CSS px), split on whitespace. */
function domTruth() {
  const out = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.parentElement?.closest('style,script')) continue;
    const s = n.textContent ?? '';
    for (const m of s.matchAll(/\S+/g)) {
      const r = document.createRange();
      r.setStart(n, m.index);
      r.setEnd(n, m.index + m[0].length);
      const b = r.getBoundingClientRect();
      if (b.width > 0 && b.height > 0) out.push({ text: m[0], box: { x: b.x, y: b.y, width: b.width, height: b.height } });
    }
  }
  return out;
}

const round = (v) => Math.round(v * 1e5) / 1e5;
const norm = (b, w, h, s) => ({ x: round((b.x * s) / w), y: round((b.y * s) / h), width: round((b.width * s) / w), height: round((b.height * s) / h) });

// CHROMIUM_PATH: a preinstalled Chromium when Playwright's own download is absent.
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const manifest = { schema: 'bia.ocr-corpus/1', generatedBy: 'tests/fixtures/ocr/render-corpus.mjs', viewport: VIEW, scenes: [] };
try {
  for (const sc of SCENES) {
    const page = await browser.newPage({ viewport: VIEW, deviceScaleFactor: sc.scale });
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body>${sc.screen(THEMES[sc.theme], sc.size)}</body></html>`);
    await page.evaluate(() => document.fonts.ready);
    const file = `${sc.id}.png`;
    const png = await page.screenshot({ path: resolve(outDir, file) });
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    const s = width / VIEW.width;
    let words;
    let targets;
    if (sc.dom) {
      words = await page.evaluate(domTruth);
      targets = {};
      for (const q of sc.queries) {
        if (!q.target) continue;
        const b = await page.locator(q.target).boundingBox();
        if (!b) throw new Error(`${sc.id}: ${q.target} not rendered`);
        targets[q.target] = b;
      }
    } else {
      words = await page.evaluate(() => window.__truth);
      targets = await page.evaluate(() => window.__targets);
    }
    const elements = await page.evaluate(domElements);
    manifest.scenes.push({
      id: sc.id,
      file,
      purpose: sc.purpose,
      theme: sc.theme,
      scale: sc.scale,
      textSize: sc.size,
      script: sc.script,
      domText: sc.dom,
      imageWidth: width,
      imageHeight: height,
      words: words.map((w) => ({ text: w.text, box: norm(w.box, width, height, s) })),
      // CSS px of the 640×400 viewport, like a page snapshot.
      elements: elements.map((e) => ({ ...e, box: { x: round(e.box.x), y: round(e.box.y), width: round(e.box.width), height: round(e.box.height) } })),
      queries: sc.queries.map((q) => (q.target ? { query: q.query, target: norm(targets[q.target], width, height, s) } : { query: q.query })),
    });
    await page.close();
    console.log(`wrote ${file} (${width}×${height})`);
  }
} finally {
  await browser.close();
}
writeFileSync(resolve(outDir, 'corpus.json'), `${JSON.stringify(manifest, null, 1)}\n`);
console.log(`wrote corpus.json (${manifest.scenes.length} scenes)`);
