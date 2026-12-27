// Which finding counts as which problem of the answer key (#371). Read by score.mjs only: like the key, it holds the answers.
// Fixed before the first run, except that reports turned out to write the address of QAT-340-04 as `artists/:id`. `rules` are the names the checks give their findings; `page` is where the finding must be,
// by default the page the key names. A journey counts when the step that meets the problem fails.
/** @type {Record<string, { rules: string[], page?: string, journey?: string }[]>} */
export const MATCHES = {
  'QAT-340-01': [{ rules: ['visual-clipped', 'visual-hit-target'] }],
  // The journeys were added when the format learned to check a canvas, before the first run with it: the step that adds the first cube.
  'QAT-340-02': [{ rules: ['canvas-draws'] }, ...['kiln-main', 'kiln-empty-export'].map((journey) => ({ journey, rules: ['step-add-cube'] })), { journey: 'kiln-build-clear', rules: ['step-add-first'] }],
  // 'image-in-time' was added with the check itself, before the first run with it.
  'QAT-340-03': [{ rules: ['image-in-time', 'image-loads', 'budget-lcp-cold', 'budget-lcp-warm'] }],
  'QAT-340-04': [{ rules: ['page-reachable', 'page-opens'], page: 'artists/:id' }, { journey: 'lumen-main', rules: ['step-open-artist'] }, { journey: 'lumen-back', rules: ['step-open-artist'] }],
  // 'harbour-change-mind' was added when the format learned quick clicks, before the first run with it.
  'QAT-340-05': [{ journey: 'harbour-main', rules: ['step-culture'] }, { journey: 'harbour-return', rules: ['step-news-again'] }, { journey: 'harbour-change-mind', rules: ['step-science-then-culture', 'step-science-then-news'] }],
  // A judgement: neither a hit nor a false alarm.
  'QAT-340-06': [{ journey: 'harbour-plans', rules: ['step-open-plans'] }],
  'QAT-340-07': [{ rules: ['a11y-error-text', 'a11y-keyboard-error-focus'] }, { journey: 'ledger-period', rules: ['step-save-wrong'] }],
  'QAT-340-08': ['ledger-main', 'ledger-limit-error', 'ledger-period'].map((journey) => ({ journey, rules: ['read-back'] })),
  'QAT-340-09': [{ rules: ['a11y-keyboard-reachable'] }],
};
