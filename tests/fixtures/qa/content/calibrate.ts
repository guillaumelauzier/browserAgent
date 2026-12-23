/** Scores the rules against ./labels.ts (#353). Reports what it finds; it does not judge whether that is good enough. */
import { evaluate } from '../../../../src/qa/content/evaluate';
import { buildContentMap } from '../../../../src/qa/content/contentMap';
import { readPage } from '../../../../src/qa/content/pageReader';
import { PAGE_CODES, QUESTIONS, type AudienceProfile, type ContentMap, type Evaluation } from '../../../../src/qa/content/contract';
import { AUDIENCES, type AudienceKey } from './audiences';
import { AUDIENCE_LABELS, PAGE_LABELS } from './labels';
import { PAGES, type PageKey } from './pages';

/** Reads a synthetic page the way the content script would. */
export function mapOf(html: string): Promise<ContentMap> {
  document.documentElement.innerHTML = html.replace(/^.*?<html[^>]*>|<\/html>$/gs, '');
  document.documentElement.lang = /<html lang="([^"]*)"/.exec(html)?.[1] ?? '';
  return buildContentMap(readPage(document));
}

export async function review(map: ContentMap, audience: AudienceProfile): Promise<Evaluation> {
  const r = await evaluate(map, audience);
  if (!r.ok) throw new Error(r.message);
  return r.evaluation;
}

export interface Score {
  found: number;
  missed: string[];
  extra: string[];
}

/** Pairs each expected issue with one reported issue. */
function score(where: string, expected: readonly string[][], reported: readonly string[][], same: (e: string[], r: string[]) => boolean): Score {
  const left = [...reported];
  const missed = expected.filter((e) => {
    const i = left.findIndex((r) => same(e, r));
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
  const name = (x: string[]) => `${where}: ${x.filter(Boolean).join(' / ')}`;
  return { found: expected.length - missed.length, missed: missed.map(name), extra: left.map(name) };
}
const merge = (a: Score, b: Score): Score => ({ found: a.found + b.found, missed: [...a.missed, ...b.missed], extra: [...a.extra, ...b.extra] });
const NOTHING: Score = { found: 0, missed: [], extra: [] };

/** The rules were written with the first set in view and widened after the second. Only the third is unseen. */
export const SETS = {
  first: ['ledger', 'cleanpath', 'studio', 'course', 'quarry', 'soon'],
  second: ['planter', 'charity', 'shifts'],
  third: ['desks', 'backup', 'forms'],
} as const satisfies Record<string, readonly PageKey[]>;

export async function calibrate(pages: readonly PageKey[]) {
  let page = NOTHING;
  let audience = NOTHING;
  const disagreements: string[] = [];
  let answers = 0;
  for (const p of pages) {
    const map = await mapOf(PAGES[p]);
    for (const [i, a] of (Object.keys(AUDIENCES) as AudienceKey[]).entries()) {
      const e = await review(map, AUDIENCES[a]);
      const general = e.recommendations.filter((r) => (PAGE_CODES as readonly string[]).includes(r.code));
      if (i === 0) page = merge(page, score(p, PAGE_LABELS[p].map((l) => [...l]), general.map((r) => [r.code, r.existing.quote]), (x, r) => x[0] === r[0] && r[1]!.includes(x[1]!)));
      const own = e.recommendations.filter((r) => !general.includes(r));
      audience = merge(audience, score(`${p}, ${a}`, AUDIENCE_LABELS[p][a].issues.map(([c, t]) => [c, t ?? '']), own.map((r) => [r.code, r.topic ?? '']), (x, r) => x[0] === r[0] && x[1] === r[1]));
      for (const q of QUESTIONS) {
        answers++;
        const want = AUDIENCE_LABELS[p][a].answers[q];
        const got = e.answers.find((x) => x.question === q)!.verdict;
        if (want !== got) disagreements.push(`${p}, ${a}: ${q} is ${got}, expected ${want}`);
      }
    }
  }
  const rates = (s: Score) => ({ found: s.found, missed: s.missed.length, extra: s.extra.length, precision: +(s.found / (s.found + s.extra.length)).toFixed(2), recall: +(s.found / (s.found + s.missed.length)).toFixed(2) });
  return { page, audience, answers: { total: answers, agreed: answers - disagreements.length, disagreements }, rates: { page: rates(page), audience: rates(audience), agreement: +((answers - disagreements.length) / answers).toFixed(2) } };
}
