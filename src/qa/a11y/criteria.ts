/** Every rule, the WCAG 2.2 success criterion it looks at, and the exceptions it applies. docs/QA-ACCESSIBILITY.md lists the same table. */
export const RULES = {
  'a11y.title.page': { sc: '2.4.2', title: 'The page has a title', exceptions: 'Whether the title describes the topic or purpose needs human review.' },
  'a11y.name.dialog': { sc: '4.1.2', title: 'Visible dialogs have an accessible name', exceptions: 'Hidden dialogs are excluded. Verify opening, trapping and restoring focus with real keys.' },
  'a11y.name.control': { sc: '4.1.2', title: 'Controls have an accessible name', exceptions: 'Hidden, inert and disabled-by-hiding controls are not checked.' },
  'a11y.role.control': { sc: '4.1.2', title: 'Custom controls have a valid role and its required state', exceptions: 'A click handler added from a script cannot be seen.' },
  'a11y.role.hidden-focus': { sc: '4.1.2', title: 'Nothing focusable is hidden from assistive technology', exceptions: 'Elements Tab cannot reach.' },
  'a11y.name.frame': { sc: '4.1.2', title: 'Frames have a title', exceptions: 'Frames hidden from assistive technology or out of the Tab order.' },
  'a11y.label.field': { sc: '3.3.2', title: 'Fields have a lasting label', exceptions: 'A placeholder or title alone is left to a person.' },
  'a11y.label.association': { sc: '1.3.1', title: 'Labels point to a field', exceptions: 'A label for a custom widget is left to a person.' },
  'a11y.label.in-name': { sc: '2.5.3', title: 'The accessible name contains the visible label', exceptions: 'Symbols and single letters.' },
  'a11y.error.text': { sc: '3.3.1', title: 'Fields in error have an error text linked to them', exceptions: 'Error text that is visible but not linked is left to a person.' },
  'a11y.status.exposure': { sc: '4.1.3', title: 'Visible status messages are exposed to assistive technology', exceptions: 'An equivalent exposed live region is accepted. Verify announcements with a screen reader.' },
  'a11y.landmark.bypass': { sc: '2.4.1', title: 'Repeated blocks can be skipped', exceptions: 'A main landmark or headings are enough; one page cannot show what is repeated.' },
  'a11y.landmark.unique': { sc: '1.3.1', title: 'Landmarks can be told apart', exceptions: 'Advice only.' },
  'a11y.heading.text': { sc: '2.4.6', title: 'Headings have text', exceptions: 'Whether the text describes the section is a manual task.' },
  'a11y.heading.order': { sc: '1.3.1', title: 'Heading levels do not skip', exceptions: 'Advice only: WCAG does not require consecutive levels.' },
  'a11y.image.alternative': { sc: '1.1.1', title: 'Images have a text alternative', exceptions: 'Decorative images (alt="", role="presentation", aria-hidden).' },
  'a11y.contrast.text': { sc: '1.4.3', title: 'Text contrast is at least 4.5:1 (large text 3:1)', exceptions: 'Disabled controls, invisible text, text in logos (declared or recognised, left to a person). Images, gradients and blending are uncertain.' },
  'a11y.contrast.control': { sc: '1.4.11', title: 'Field boundaries have a contrast of at least 3:1', exceptions: 'Disabled fields and unstyled browser controls.' },
  'a11y.contrast.other-scheme': { sc: '1.4.3', title: 'Contrast also holds in the other colour scheme (light or dark)', exceptions: 'Pages without a look of their own for it. What a script changes is not seen.' },
  'a11y.language.page': { sc: '3.1.1', title: 'The page declares the language it is written in', exceptions: 'Short pages, mixed languages and close relatives.' },
  'a11y.focus.style': { sc: '2.4.7', title: 'A style marks the focused control', exceptions: 'Text fields, where the cursor shows it. Whether the mark is clear enough is a manual task.' },
  'a11y.target.size': { sc: '2.5.8', title: 'Pointer targets are at least 24 by 24 CSS pixels', exceptions: 'Spacing, inline in a sentence, an equivalent target, unstyled browser controls, essential (declared, left to a person).' },
  'a11y.keyboard.reachable': { sc: '2.1.1', title: 'Controls can be reached with the keyboard', exceptions: 'Parts of a composite widget that its own keys move between.' },
  'a11y.keyboard.order': { sc: '2.4.3', title: 'Focus order keeps meaning and operability', exceptions: 'Positive tabindex is left to a person.' },
  'a11y.keyboard.stop-visible': { sc: '2.4.7', title: 'Every Tab stop is on something visible', exceptions: 'A stop hidden until it is focused, such as a skip link, is left to the keyboard run.' },
  // Only with real keys (keyboard.ts).
  'a11y.keyboard.trap': { sc: '2.1.2', title: 'Focus can leave every component', exceptions: 'A modal dialog that can be dismissed.' },
  'a11y.keyboard.focus-visible': { sc: '2.4.7', title: 'Focus is visible', exceptions: 'Whether a visible change is clear enough is a manual task.' },
  'a11y.keyboard.focus-obscured': { sc: '2.4.11', title: 'The focused control is not entirely covered', exceptions: 'Partly covered is allowed at level AA.' },
  'a11y.keyboard.activation': { sc: '2.1.1', title: 'Enter and Space operate the control', exceptions: '' },
  'a11y.keyboard.overlay-focus': { sc: '2.4.3', title: 'Dialogs and menus take, keep and give back focus', exceptions: 'Menus need not keep Tab inside.' },
  'a11y.keyboard.dismiss': { sc: '2.1.2', title: 'Dialogs and menus can be closed with the keyboard', exceptions: 'Escape is good practice; another key route is accepted and reported as advice.' },
  'a11y.keyboard.skip-link': { sc: '2.4.1', title: 'The skip link moves focus past the block', exceptions: '' },
  'a11y.keyboard.error-focus': { sc: '3.3.1', title: 'After an error, focus or an announcement leads to it', exceptions: '' },
  // What could not be read.
  'a11y.coverage.frame': { sc: undefined, title: 'Frame content', exceptions: '' },
  'a11y.coverage.canvas': { sc: '1.1.1', title: 'Canvas content', exceptions: '' },
  'a11y.coverage.media': { sc: undefined, title: 'Audio, video and embedded objects', exceptions: '' },
  'a11y.coverage.shadow': { sc: undefined, title: 'Closed shadow roots', exceptions: '' },
  'a11y.coverage.page': { sc: undefined, title: 'The page as a whole', exceptions: '' },
  'a11y.coverage.scheme': { sc: '1.4.3', title: 'Light and dark display', exceptions: '' },
  'a11y.coverage.keyboard': { sc: '2.4.7', title: 'Real key presses', exceptions: '' },
} as const satisfies Record<string, { sc: string | undefined; title: string; exceptions: string }>;

export type RuleId = keyof typeof RULES;

export function criterionOf(id: RuleId): string | undefined {
  const { sc } = RULES[id];
  return sc && `WCAG 2.2 SC ${sc}`;
}
