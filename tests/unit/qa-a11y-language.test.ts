import { describe, expect, it, vi } from 'vitest';
import { judgeLanguage, type DetectedLanguage } from '@/qa/a11y/language';

const TEXT = 'x'.repeat(200);
const judge = async (declared: string, languages: [string, number][], isReliable = true, text = TEXT) =>
  (await judgeLanguage({ declared, text }, async (): Promise<DetectedLanguage> => ({ isReliable, languages: languages.map(([language, percentage]) => ({ language, percentage })) }), 1)).results.map((r) => r.outcome);

describe('page language', () => {
  it('fails only when the detector is sure and nearly all of the text is in another language', async () => {
    expect(await judge('en', [['fr', 97]])).toEqual(['fail']);
    expect(await judge('en', [['fr', 97]], false)).toEqual(['uncertain']);
    expect(await judge('en', [['fr', 60], ['de', 40]])).toEqual(['uncertain']);
    // Both languages are there: a page may quote or mix.
    expect(await judge('en', [['fr', 60], ['en', 40]])).toEqual([]);
  });

  it('accepts regions and languages that detectors mix up', async () => {
    for (const [declared, seen] of [['fr-CA', 'fr'], ['pt_BR', 'pt'], ['zh-Hant', 'zh'], ['nb', 'no'], ['hr', 'sr'], ['he', 'iw']]) expect(await judge(declared!, [[seen!, 99]])).toEqual(['pass']);
  });

  it('says nothing about short text, an unknown language or a detector that fails', async () => {
    const detect = vi.fn(async () => Promise.reject(new Error('no')));
    expect(await judgeLanguage({ declared: 'en', text: 'Menu' }, detect, 1)).toEqual({ results: [], notApplicable: ['a11y.language.page'] });
    expect(detect).not.toHaveBeenCalled();
    expect((await judgeLanguage({ declared: 'en', text: TEXT }, detect, 1)).results).toEqual([]);
    expect(await judge('en', [['und', 100]])).toEqual([]);
    expect(await judge('en', [])).toEqual([]);
  });

  it('a page without a declared language fails', async () => {
    expect((await judgeLanguage({ declared: '', text: '' }, undefined, 1)).results).toMatchObject([{ outcome: 'fail', criterion: 'WCAG 2.2 SC 3.1.1' }]);
  });
});
