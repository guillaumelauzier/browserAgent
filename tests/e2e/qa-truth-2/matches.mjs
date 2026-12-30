// Written by an independent judge after the run, by the rules posted before it (#371): a report counts for a planted problem only
// if a reader of that report alone would be led to that problem, and that problem is really what caused the report.
// Same page or same journey is not enough, and a report with the same cause on the control build counts for nothing.
// Which finding counts as which problem of the answer key. Read by score.mjs only: like the key, it holds the answers.
// The reason for each decision is in verdicts.json; the problems without a report are explained in missed.json.
/** @type {Record<string, { rules: string[], page?: string, journey?: string }[]>} */
export const MATCHES = {
  // Every booking journey stopped at "time", on both builds, before the form was sent.
  'QAT-B-01': [{ journey: 'vet-persistence-regression', rules: ['read-back', 'step-send'] }],
  'QAT-B-02': [{ rules: ['visual-overflow'] }],
  'QAT-B-03': [{ journey: 'vet-contact', rules: ['step-too-early'] }],
  // The checks for B-04, B-11, B-16 and B-21 were built because of this set, and matched by the developers.
  'QAT-B-04': [{ rules: ['a11y-language-page'] }],
  'QAT-B-05': [{ rules: ['image-loads'] }],
  // Not tools-main/step-reserve: that is the closed menu of the narrow window, on both builds. In that window the control build
  // fails at this step too, but for the closed menu; on the seeded build the report is about the button that stays.
  'QAT-B-06': [{ journey: 'tools-cancel', rules: ['step-reserve'] }],
  'QAT-B-07': [{ journey: 'tools-signed-out', rules: ['step-info'] }, { journey: 'tools-info', rules: ['step-infos'] }],
  // Not step-all: the closed menu again.
  'QAT-B-08': [{ journey: 'tools-browse', rules: ['step-page-3'] }],
  // Not step-keep: the closed menu again.
  'QAT-B-09': [{ journey: 'tools-return', rules: ['step-return'] }],
  // Not recipes-main/step-recipe: "NaN" is found inside the French word "retournant", on both builds.
  'QAT-B-10': [{ journey: 'recipes-main', rules: ['step-six', 'step-two'] }, { journey: 'recipes-portions', rules: ['step-eight'] }],
  'QAT-B-11': [{ rules: ['a11y-contrast-other-scheme'] }],
  'QAT-B-12': [{ journey: 'recipes-newsletter', rules: ['step-too-early'] }],
  'QAT-B-13': [{ journey: 'recipes-change-plan', rules: ['step-return'] }],
  // In the run judged, every ticket journey stopped in the first step of the order, on both builds. These reports came in the repeat
  // after the form could be read, and were matched by the developers: the total bar covers both buttons, as the key says.
  'QAT-B-14': [{ journey: 'trains-main', rules: ['step-order', 'step-commander'] }, { journey: 'trains-corrections', rules: ['step-back'] }],
  'QAT-B-15': [{ journey: 'trains-timetable', rules: ['step-sunday'] }, { journey: 'trains-change-mind', rules: ['step-sunday'] }],
  // The site map reports the page that is missing and names the link that leads there.
  'QAT-B-16': [{ rules: ['page-reachable'], page: 'general-conditions' }],
  'QAT-B-17': [{ rules: ['visual-layout-shift'] }],
  'QAT-B-18': [{ journey: 'trains-status', rules: ['step-status', 'step-trafic'] }],
  'QAT-B-19': [{ journey: 'school-missing-fields', rules: ['step-still-wrong'] }],
  'QAT-B-20': [{ journey: 'school-main', rules: ['step-search'] }, { journey: 'school-search', rules: ['step-repair'] }],
  // The menu is the same on every page.
  'QAT-B-21': [{ rules: ['a11y-focus-style'] }, ...['courses', 'enrol', 'account'].map((page) => ({ rules: ['a11y-focus-style'], page }))],
  'QAT-B-22': [{ journey: 'school-dialog-regression', rules: ['step-details-dialog-focus'] }],
  // Judgements about wording: neither a hit nor a false alarm in the score.
  'QAT-B-23': [],
  'QAT-B-24': [],
  'QAT-B-25': [{ journey: 'school-leave', rules: ['step-ask'] }],
};
