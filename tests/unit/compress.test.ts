import { describe, expect, it } from 'vitest';
import { compressText, estimateTokens, fitInspection, omissionMarker, promptBudget } from '../../src/agent/context/compress';
import type { PageInspection } from '../../src/shared/types/results';

// Synthetic fixtures only.
const sentence = (i: number): string => `Paragraph ${i} explains how the synthetic widget number ${i} behaves under normal load conditions.`;
const article = (n: number): string => Array.from({ length: n }, (_, i) => sentence(i)).join('\n');

describe('estimateTokens', () => {
  it('is ceil(chars / 3.5)', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abc')).toBe(1);
    expect(estimateTokens('a'.repeat(7))).toBe(2);
    expect(estimateTokens('a'.repeat(8))).toBe(3);
  });
});

describe('promptBudget', () => {
  it('defaults the context to 4096 and subtracts output, fixed text and a 10% margin', () => {
    const fixed = 'x'.repeat(700); // 200 tokens
    expect(promptBudget({ maxOutputTokens: 1000, fixedText: fixed })).toBe(4096 - 1000 - 200 - 410);
  });
  it('uses the given context window and clamps to the ceiling', () => {
    expect(promptBudget({ contextTokens: 32_768, maxOutputTokens: 1000, fixedText: '' })).toBe(6000);
    expect(promptBudget({ contextTokens: 32_768, maxOutputTokens: 1000, fixedText: '', ceilingTokens: 20_000 })).toBe(20_000);
  });
  it('clamps to the floor when little is left', () => {
    expect(promptBudget({ contextTokens: 2048, maxOutputTokens: 2000, fixedText: 'task' })).toBe(300);
    expect(promptBudget({ contextTokens: 2048, maxOutputTokens: 2000, fixedText: 'task', floorTokens: 50 })).toBe(50);
  });
  it('treats an invalid context window as unknown', () => {
    expect(promptBudget({ contextTokens: 0, maxOutputTokens: 1000, fixedText: '' })).toBe(promptBudget({ maxOutputTokens: 1000, fixedText: '' }));
  });
});

describe('compressText', () => {
  it('returns empty for empty input', () => {
    expect(compressText('', 100)).toEqual({ text: '', originalChars: 0, keptChars: 0, omittedChars: 0, steps: [] });
  });

  it('returns text that already fits unchanged', () => {
    const r = compressText('Hello   world', 100);
    expect(r.text).toBe('Hello   world');
    expect(r.steps).toEqual([]);
  });

  it('fits by whitespace normalisation alone', () => {
    const body = 'First line of text.\n\n\n\n   Second    line\t\tof text.   \n\n\n';
    const input = `${body}${' '.repeat(200)}`;
    const r = compressText(input, 15);
    expect(r.text).toBe('First line of text.\n\nSecond line of text.');
    expect(r.steps).toEqual(['whitespace']);
    expect(r.omittedChars).toBe(0);
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(15);
  });

  it('removes repeated sidebar lines, keeping the first occurrence (case-insensitive)', () => {
    const sidebar = 'Related synthetic article about gardening tips';
    const blocks = Array.from({ length: 20 }, (_, i) => `${sentence(i)}\n${i % 2 ? sidebar.toUpperCase() : sidebar}`).join('\n');
    const r = compressText(blocks, estimateTokens(article(20)) + 30);
    expect(r.steps).toContain('duplicates');
    expect(r.steps).not.toContain('cut');
    expect(r.text.split('\n').filter((l) => l.toLowerCase() === sidebar.toLowerCase())).toHaveLength(1);
    expect(r.text).toContain(sentence(19));
    expect(r.omittedChars).toBeGreaterThan(0);
  });

  it('removes menu runs but keeps short lines that end in punctuation', () => {
    const menu = ['Home', 'Products', 'Pricing', 'About us', 'Contact'];
    const shortProse = ['Yes.', 'It works!', 'Really?'];
    const input = [...menu, sentence(1), ...shortProse, sentence(2), 'Help', 'Login'].join('\n');
    const r = compressText(input, estimateTokens(input) - 5);
    expect(r.steps).toEqual(['menus']);
    for (const m of menu) expect(r.text.split('\n')).not.toContain(m);
    for (const s of shortProse) expect(r.text.split('\n')).toContain(s);
    // A run of only two short lines is kept.
    expect(r.text.split('\n')).toEqual(expect.arrayContaining(['Help', 'Login']));
  });

  it('cuts the middle of large text with a marker and respects the budget', () => {
    const big = article(2200);
    expect(big.length).toBeGreaterThan(200_000);
    const budget = 1500;
    const r = compressText(big, budget);
    expect(r.steps).toEqual(['cut']);
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(budget);
    expect(r.keptChars).toBe(r.text.length);
    expect(r.originalChars).toBe(big.length);
    const marker = r.text.split('\n').find((l) => l.startsWith('[…'));
    expect(marker).toBe(omissionMarker(r.omittedChars));
    expect(r.text.startsWith(sentence(0))).toBe(true);
    expect(r.text.endsWith(sentence(2199))).toBe(true);
    // Head is about three times the tail.
    const [head = '', tail = ''] = r.text.split(marker ?? '');
    expect(head.length).toBeGreaterThan(tail.length * 2);
    // Cuts at line boundaries: every kept line is a whole sentence.
    for (const l of r.text.split('\n')) if (l !== marker) expect(l).toMatch(/^Paragraph \d+ .*conditions\.$/);
  });

  it('respects the budget across many sizes', () => {
    const big = article(500);
    for (const budget of [40, 100, 333, 1000, 4000]) expect(estimateTokens(compressText(big, budget).text)).toBeLessThanOrEqual(budget);
  });

  it('returns only the marker when the budget is smaller than the marker', () => {
    const r = compressText(article(50), 5);
    expect(r.text).toBe(omissionMarker(article(50).length));
    expect(r.steps).toEqual(['cut']);
  });

  it('is deterministic', () => {
    const input = `${['Home', 'Shop', 'Cart', 'Account'].join('\n')}\n${article(800)}\n${article(30)}`;
    expect(compressText(input, 700)).toEqual(compressText(input, 700));
  });
});

describe('fitInspection', () => {
  const page = (): PageInspection => ({
    url: 'https://example.test/articles/1',
    title: 'Synthetic article',
    lang: 'en',
    meta: { description: 'A synthetic page.' },
    headings: Array.from({ length: 100 }, (_, i) => ({ level: (i % 3) + 1, text: `Section heading number ${i}` })),
    links: Array.from({ length: 120 }, (_, i) => ({ text: `Link ${i}`, href: `https://example.test/page/${i}`, sameOrigin: true })),
    linksOmitted: 5,
    text: article(400),
  });

  it('caps lists, compresses text and does not mutate the input', () => {
    const p = page();
    const snapshot = JSON.parse(JSON.stringify(p)) as PageInspection;
    const budget = 2000;
    const r = fitInspection(p, budget);
    expect(p).toEqual(snapshot);
    expect(r.inspection.headings!.length).toBeLessThanOrEqual(60);
    expect(r.inspection.links!.length).toBeLessThanOrEqual(40);
    expect(r.steps).toEqual(expect.arrayContaining(['headings', 'links', 'text:cut']));
    expect(r.inspection.linksOmitted).toBe(5 + 120 - r.inspection.links!.length);
    expect(r.inspection.textTruncated).toBe(true);
    expect(r.omittedChars).toBeGreaterThan(0);
    const listsTokens = estimateTokens([...r.inspection.headings!.map((h) => `${'  '.repeat(h.level - 1)}H${h.level} ${h.text}`), ...r.inspection.links!.map((l) => `- ${l.text} → ${l.href}`)].join('\n'));
    expect(listsTokens).toBeLessThanOrEqual(budget * 0.4 + 10);
    expect(r.inspection.headings![0]).not.toBe(p.headings![0]);
  });

  it('leaves a small page untouched', () => {
    const p: PageInspection = { url: 'https://example.test/', title: 'Tiny', headings: [{ level: 1, text: 'Hello' }], links: [{ text: 'Next', href: 'https://example.test/next', sameOrigin: true }], text: 'Just a little text.' };
    const r = fitInspection(p, 2000);
    expect(r.inspection).toEqual(p);
    expect(r.inspection).not.toBe(p);
    expect(r.steps).toEqual([]);
    expect(r.omittedChars).toBe(0);
  });

  it('is deterministic', () => {
    expect(fitInspection(page(), 1200)).toEqual(fitInspection(page(), 1200));
  });
});
