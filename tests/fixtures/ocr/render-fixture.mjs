// Regenerates synthetic-buttons.png (#3): a heading and two boxed "buttons" with known text,
// rendered by Playwright's Chromium at device scale 1. Synthetic content only.
// Usage: node tests/fixtures/ocr/render-fixture.mjs
import { chromium } from '@playwright/test';
import { resolve } from 'node:path';

const out = resolve(import.meta.dirname, 'synthetic-buttons.png');
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 520, height: 180 }, deviceScaleFactor: 1 });
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff;white-space:nowrap;font:600 28px Arial, Helvetica, sans-serif;color:#111">
    <div style="position:absolute;left:20px;top:12px;font-size:30px">Synthetic checkout</div>
    <div style="position:absolute;left:30px;top:96px;padding:8px 18px;border:2px solid #333;border-radius:6px">Synthetic Pay</div>
    <div style="position:absolute;left:290px;top:96px;padding:8px 18px;border:2px solid #333;border-radius:6px">Cancel 0000</div>
  </body></html>`);
  await page.screenshot({ path: out });
  console.log(`wrote ${out}`);
} finally {
  await browser.close();
}
