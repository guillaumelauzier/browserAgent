/**
 * #359 benchmark: the Contact info reader before (main at 3841e29) and after,
 * on identical synthetic pages in real headless Chromium. `npm run bench:selected`
 * (needs the Playwright Chromium). Each run uses a different delay so neither
 * side profits from its timer phase. Times cover the injected reader only: no
 * tab creation, no network, and a visible page, where Chrome does not slow
 * timers down as it does in a background tab. Not a live-site measurement.
 */
import { cpus } from 'node:os';
import { chromium, type Page } from '@playwright/test';
import { expect, it } from 'vitest';
import { DIALOG_LABELS, readContactDialog } from '../../src/browser/selectedProfile';
import { cardPage, type CardOptions } from '../fixtures/contactCards';
import { readContactDialogBaseline } from './selectedProfileBaseline';

const RUNS = 16;
const slug = 'synthetic-example';
const url = 'https://www.linkedin.com/in/' + slug;
const email = 'a@example.test';
const phone = '+1 202 555 0100';
const spread = (i: number) => (i * 37) % 150;
const SCENARIOS: [string, (i: number) => CardOptions][] = [
  ['ready, both fields', () => ({ email, phone })],
  ['ready, neither field', () => ({})],
  ['slow dialog (500-650 ms)', i => ({ phone, fillAfterMs: 500 + spread(i) })],
  ['slow link and dialog', i => ({ email, phone, linkAfterMs: 300 + spread(i), fillAfterMs: 500 + spread(i + 3) })],
];
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)]!;

const readers = {
  before: async (page: Page) => {
    const r = await page.evaluate(readContactDialogBaseline, slug);
    return [r?.email, r?.phone, r?.complete];
  },
  after: async (page: Page) => {
    const r = await page.evaluate(readContactDialog, { slug, labels: DIALOG_LABELS });
    return r.status === 'complete' ? [r.email.value, r.phone.value, true] : [];
  },
};

it('selected profile reader, before and after', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    let html = '';
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
    console.log(`BENCH ${JSON.stringify({ env: 'synthetic', cpu: cpus()[0]?.model, cores: cpus().length, chromium: browser.version(), runs: RUNS })}`);
    for (const [name, options] of SCENARIOS) {
      const times = { before: [] as number[], after: [] as number[] };
      for (let i = 0; i < RUNS; i++) {
        const card = options(i);
        html = cardPage(url, card);
        for (const side of i % 2 ? ['after', 'before'] as const : ['before', 'after'] as const) {
          await page.goto(url, { waitUntil: 'load' });
          const start = performance.now();
          const read = await readers[side](page);
          times[side].push(performance.now() - start);
          expect(read, `${name} ${side}`).toEqual([card.email, card.phone, true]);
        }
      }
      const line = (xs: number[]) => ({ p50: Math.round(pct(xs, 50)), p95: Math.round(pct(xs, 95)) });
      console.log(`BENCH ${JSON.stringify({ scenario: name, beforeMs: line(times.before), afterMs: line(times.after) })}`);
    }
  } finally { await browser.close(); }
});
