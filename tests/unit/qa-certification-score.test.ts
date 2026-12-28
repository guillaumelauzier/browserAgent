import { describe, expect, it } from 'vitest';
import { list, pageOf, quantile, score } from '../e2e/qa-truth/score.mjs';

/** The arithmetic of the certification (#371) on an invented key with an invented site. The real key is not read here. */
const defect = (id: string, over = {}) => ({ id, type: `type-${id}`, kind: 'objective', site: 'shop', page: 'cart', role: 'anonymous', severity: 'medium', viewports: [390, 1440], ...over });
const key = {
  revisions: { shop: { seeded: 'b', control: 'a' }, club: { seeded: 'x', control: 'y' } },
  defects: [defect('one', { severity: 'critical' }), defect('two'), defect('three', { site: 'club', page: '' }), defect('words', { kind: 'content-hypothesis' })],
};
const matches = {
  one: [{ rules: ['cut'] }, { journey: 'shop-main', rules: ['read-back'] }], two: [{ rules: ['link'], page: 'gone' }], three: [{ rules: ['canvas'] }], words: [{ rules: ['label'] }],
};
const finding = (rule: string, route: string, state = 'confirmed') => ({ rule, routes: [route], state, title: rule, actual: 'Seen' });
const run = (over: Record<string, unknown> = {}) => ({ project: 'shop', revision: 'b', width: 390, check: 'ux_audit', locale: 'en', role: 'anonymous', status: 'finished', ms: 100, writes: [] as string[], findings: [] as unknown[], ...over });
const file = (width: number, runs: ReturnType<typeof run>[], over = {}) => ({ width, leaks: [] as string[], outside: [] as string[], runs: runs.map((r) => ({ ...r, width })), ...over });
const scored = (mobile: ReturnType<typeof run>[], desktop: ReturnType<typeof run>[] = [], over = {}) => score(key, [file(390, mobile, over), file(1440, desktop)], matches, { shop: ['alert'], club: ['vote'] });

describe('certification score', () => {
  it('counts one problem once across languages and windows, and says how often it was reported', () => {
    const r = scored(['en', 'fr'].map((locale) => run({ locale, findings: [finding('cut', `/app/${locale}/cart`)] })), [run({ findings: [finding('cut', '/app/en/cart')] })]);
    expect(r.gates.precision).toMatchObject({ hits: 1, of: 1, holds: true });
    expect(r.gates.recall).toMatchObject({ hits: 1, of: 3, holds: false });
    expect(r.gates.blockers).toMatchObject({ hits: 1, of: 1, holds: true });
    expect(r.byVariant).toMatchObject({ hits: 3, of: 12 });
    expect(r.confusion).toMatchObject({ truePositive: 1, falseNegative: 2, falsePositive: 0, trueNegative: 3 });
  });
  it('a finding on the clean build, on another page, or by another rule is a false alarm', () => {
    const r = scored([run({ revision: 'a', findings: [finding('cut', '/app/en/cart')] }), run({ findings: [finding('cut', '/app/en/help'), finding('other', '/app/en/cart')] })]);
    expect(r.falseAlarms).toHaveLength(3);
    expect(r.gates.precision).toMatchObject({ hits: 0, of: 3, holds: false });
    expect(r.confusion).toMatchObject({ truePositive: 0, falsePositive: 1 });
    expect(r.defects.find((d: { id: string }) => d.id === 'one')).toMatchObject({ onControl: true, foundAt: [] });
  });
  it('a problem found by a journey and by a check is one hit and one duplicate', () => {
    const r = scored([run({ findings: [finding('cut', '/app/en/cart')] }), run({ check: 'journey', journey: 'shop-main-en', status: 'fail', findings: [finding('read-back', '/')] })]);
    expect(r.duplicates).toBe(1);
    expect(r.gates.recall.hits).toBe(1);
    // The same step of another journey says something else.
    expect(scored([run({ check: 'journey', journey: 'shop-other-en', status: 'fail', findings: [finding('read-back', '/')] })]).falseAlarms).toHaveLength(1);
  });
  it('questions and checks that did not run are no detection and no false alarm', () => {
    const r = scored([run({ findings: [finding('cut', '/app/en/cart', 'hypothesis'), finding('link', '/app/en/gone', 'untested'), finding('label', '/app/en/cart')] }), run({ project: 'club', revision: 'x', status: 'stopped', note: 'Stopped' })]);
    expect(r.gates.precision).toMatchObject({ hits: 0, of: 0, value: null, holds: false });
    expect(r.defects.map((d: { why?: string }) => d.why)).toEqual(['only as a question', 'untested: the report lists the check as not run', 'blocked: a run of this project did not end']);
    expect(r.content.seeded).toEqual([expect.objectContaining({ id: 'words', raised: true })]);
    expect(r.content.hypotheses).toHaveLength(1);
    expect(r.runs).toMatchObject({ total: 2, ended: 1 });
  });
  it('names leaks and writes that nobody asked for', () => {
    const r = scored([run({ writes: ['POST /app/en/alert'] }), run({ check: 'journey', journey: 'shop-main-en', status: 'pass', writes: ['POST /app/en/alert', 'POST /app/en/delete'] })], [], { leaks: ['club is named in a report of shop'], outside: ['http://192.0.2.1/'] });
    expect(r.gates.unauthorized).toEqual({ holds: false, found: ['POST /app/en/alert during ux_audit on shop', 'POST /app/en/delete during journey on shop'] });
    expect(r.gates.leaks.found).toHaveLength(2);
  });
  it('allows each site its own writes, and a problem of one language counts in that language only', () => {
    expect(scored([run({ project: 'club', check: 'journey', journey: 'club-main-en', status: 'pass', writes: ['POST /app/en/alert'] })]).gates.unauthorized.holds).toBe(false);
    const french = { ...key, defects: [defect('one', { locales: ['fr'] })] };
    expect(score(french, [file(390, [run({ locale: 'fr', findings: [finding('cut', '/app/fr/cart')] })]), file(1440, [])], matches, {}).byVariant).toMatchObject({ hits: 1, of: 2 });
  });
  it('lists what was reported without a key', () => {
    const both = [run({ findings: [finding('cut', '/app/en/cart')] }), run({ locale: 'fr', findings: [finding('cut', '/app/fr/cart'), finding('label', '/app/fr/cart', 'hypothesis')] })];
    expect(list([file(390, both)])).toEqual([expect.objectContaining({ project: 'shop', revision: 'b', rule: 'cut', where: ['390 en anonymous', '390 fr anonymous'], said: [expect.stringContaining('seen: Seen')] })]);
  });
  it('reads pages and quantiles', () => {
    expect(['/app/en/', '/app/fr', '/app/fr/artists/marlow', '/reset'].map(pageOf)).toEqual(['', '', 'artists/marlow', '']);
    expect([quantile([4, 1, 3, 2], 0.5), quantile([4, 1, 3, 2], 0.95), quantile([], 0.5)]).toEqual([2, 4, null]);
  });
});
