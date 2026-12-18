// Renders the extension icon at the sizes Chrome needs. Run: node scripts/generate-icons.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const out = resolve(import.meta.dirname, '../extension/public/icons');
mkdirSync(out, { recursive: true });
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6b6bf0"/><stop offset="1" stop-color="#4a3fc4"/></linearGradient></defs>
  <rect x="4" y="4" width="120" height="120" rx="28" fill="url(#g)"/>
  <path d="M40 34 L40 92 L56 77 L67 101 L78 96 L67 72 L89 72 Z" fill="#fff"/>
  <circle cx="92" cy="38" r="9" fill="#9fe0ff"/>
</svg>`;
const browser = await chromium.launch();
const page = await browser.newPage();
for (const size of [16, 32, 48, 128]) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
  await page.screenshot({ path: resolve(out, `icon-${size}.png`), omitBackground: true });
}
await browser.close();
console.log('icons written to', out);
