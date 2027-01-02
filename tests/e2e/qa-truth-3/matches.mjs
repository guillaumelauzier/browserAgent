// Adjudication of the recorded findings from the first blind collection (#371).
/** @type {Record<string, { rules: string[], page?: string, journey?: string }[]>} */
export const MATCHES = {
  'QAT-C-02': [
    { page: 'rooms', rules: ['a11y-name-control', 'a11y-label-field'] },
    { journey: 'cedar-library-browse-rooms', rules: ['step-switch-room-guide-language'] },
    // The seeded finding is about the start-time combobox. The same step on the
    // control reports a missing room radio, which remains a precision false alarm.
    // The scorer uses the shared rule for onControl and cannot distinguish them there.
    { journey: 'cedar-library-reserve-room', rules: ['step-go-back'] },
  ],
  'QAT-C-03': [
    { journey: 'harbor-transit-activate-day-pass', rules: ['step-activate-local-pass'] },
  ],
  'QAT-C-04': [
    // Both steps observe the French wallet, one after switching from English.
    { journey: 'harbor-transit-read-shuttle-schedule', rules: ['step-switch-wallet-language', 'step-open-pass-wallet'] },
  ],
  'QAT-C-07': [
    { journey: 'lumen-repairs-read-existing-ticket', rules: ['step-go-back'] },
    { journey: 'lumen-repairs-request-assessment', rules: ['step-go-back'] },
  ],
};
