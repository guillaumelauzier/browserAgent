// @vitest-environment jsdom
/**
 * #353: cost of reading a page and reviewing it for one audience. One
 * synthetic page repeated to about 500 items. Nothing is asserted about time.
 * Node and jsdom only, whose DOM is slower than a browser's; not a live or
 * in-browser measurement. `npm run bench:qa-content`.
 */
import { cpus } from 'node:os';
import { expect, it } from 'vitest';
import { buildContentMap } from '../../src/qa/content/contentMap';
import { evaluate } from '../../src/qa/content/evaluate';
import { readPage } from '../../src/qa/content/pageReader';
import { OPS } from '../fixtures/qa/content/audiences';
import { PAGES } from '../fixtures/qa/content/pages';

const RUNS = 20;
const pct = (xs: number[], p: number) => +[...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!.toFixed(1);

it('reads, maps and reviews a long page', async () => {
  const main = /<main>.*<\/main>/s.exec(PAGES.ledger)![0];
  document.documentElement.lang = 'en';
  document.body.innerHTML = main.repeat(16);
  const times: Record<string, number[]> = { read: [], map: [], review: [] };
  const timed = async <T>(name: string, run: () => T | Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const out = await run();
    times[name]!.push(performance.now() - t0);
    return out;
  };
  let items = 0;
  for (let i = 0; i < RUNS; i++) {
    const page = await timed('read', () => readPage(document));
    const map = await timed('map', () => buildContentMap(page));
    const result = await timed('review', () => evaluate(map, OPS));
    expect(result.ok).toBe(true);
    items = map.items.length;
  }
  const ms = Object.fromEntries(Object.entries(times).map(([k, xs]) => [k, { p50: pct(xs, 50), p95: pct(xs, 95) }]));
  console.log(`BENCH ${JSON.stringify({ bench: 'qa_content', synthetic: true, items, runs: RUNS, ms, cpu: cpus()[0]?.model, cores: cpus().length, node: process.version })}`);
}, 120_000);
