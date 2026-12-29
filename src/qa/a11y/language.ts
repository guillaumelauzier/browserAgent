/** Whether a page is written in the language it declares (WCAG 3.1.1). The text is compared here and not kept. */
import { criterionOf } from './criteria';
import type { A11yResult } from './types';

/** What `chrome.i18n.detectLanguage` answers. */
export interface DetectedLanguage {
  isReliable: boolean;
  languages: { language: string; percentage: number }[];
}

const RULE = 'a11y.language.page' as const;
/** Shorter texts, such as a menu alone, are often taken for another language. */
const MIN_TEXT = 200;
const MAINLY = 80;
/** Detectors mix these up, or sites use one code for the other. */
const CLOSE = ['no nb nn da', 'hr sr bs sh', 'id ms', 'gl pt es', 'cs sk', 'tl fil', 'iw he', 'af nl', 'ca es', 'bg mk'].map((g) => g.split(' '));
const primary = (tag: string) => tag.toLowerCase().split(/[-_]/)[0]!;
const same = (a: string, b: string) => a === b || CLOSE.some((g) => g.includes(a) && g.includes(b));

export async function judgeLanguage(page: { declared: string; text: string }, detect: ((text: string) => Promise<DetectedLanguage>) | undefined, observedAt: number): Promise<{ results: A11yResult[]; notApplicable: string[] }> {
  const say = (outcome: A11yResult['outcome'], message: string, actual?: string): { results: A11yResult[]; notApplicable: string[] } => ({
    results: [{ checkId: RULE, outcome, method: outcome === 'uncertain' ? 'heuristic' : 'programmatic', criterion: criterionOf(RULE)!, message, ...(actual && { actual }), observedAt }],
    notApplicable: [],
  });
  const none = { results: [], notApplicable: [RULE] };
  if (!page.declared) return say('fail', 'The page does not declare its language, so a screen reader may use the wrong pronunciation.');
  if (page.text.length < MIN_TEXT || !detect) return none;
  const found = await detect(page.text).catch(() => undefined);
  const top = found?.languages.reduce((a, b) => (b.percentage > a.percentage ? b : a), { language: 'und', percentage: 0 });
  if (!found || !top || top.language === 'und') return none;
  const declared = primary(page.declared);
  if (same(primary(top.language), declared)) return say('pass', `The page is written in the language it declares (${page.declared.slice(0, 20)}).`);
  const actual = `declared "${page.declared.slice(0, 20)}", written mostly in "${top.language}"`;
  if (found.isReliable && top.percentage >= MAINLY) return say('fail', `The page declares "${page.declared.slice(0, 20)}" and is written in "${top.language}", so a screen reader reads it with the wrong pronunciation.`, actual);
  // A page may well quote or mix languages.
  return found.languages.some((l) => same(primary(l.language), declared)) ? none : say('uncertain', 'The page seems to be written in another language than it declares. Check the lang attribute.', actual);
}
