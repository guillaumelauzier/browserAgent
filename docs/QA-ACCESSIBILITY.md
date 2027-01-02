# Accessibility checks (#351)

Checks a page against parts of WCAG 2.2 A/AA and lists what a person still has to check. Code: `src/qa/a11y/`. Status: implemented on synthetic pages; not run on real sites; used by the full UX audit of the [run panel](RUN-PANEL.md), without key presses.

**A result without failures does not mean that a page conforms.** No function returns such a verdict. Every summary lists what was not covered.

The read-only scan checks whether the top page has a title (WCAG 2.2 SC 2.4.2) and whether exposed dialogs have an accessible name (SC 4.1.2). Title relevance, actual focus appearance, keyboard containment and screen-reader output still require human review or a trusted-key fixture. A native field that became invalid after interaction is sent for manual inspection when no linked error text is found.

## Two ways to run

| | In the extension (live) | In Playwright (fixtures) |
|---|---|---|
| Entry | `runA11yScan` in `run.ts`, with `chromeA11yPort()` | `runKeyboardChecks` in `keyboard.ts`, with a `KeyboardDriver` |
| What it does | Reads the page. Presses no key, clicks nothing, scrolls nothing | Presses real Tab, Shift+Tab, Enter, Space, Escape and arrow keys |
| Focus order | Worked out from the markup, with a list of caveats | Recorded from the real key presses, forward and back |
| Real focus, traps, dialogs, menus, skip links, errors | `untested`: an extension cannot send trusted keys without the debugger permission, which it does not ask for | Tested |

The page script is a separate file, `qa-a11y.js`. It is injected only when a check runs, so `content.js` does not grow. It adds no listener and changes no element. For two rules it switches style rules for a moment, see [below](#rules-on-the-page).

The caller gives a `QaScope`. It is asked before the page is read, for each same-origin frame, and before every key press and picture. It gets the full address, because an excluded path can be a `#/` route. A refusal, a cancel or a page that moves gives `untested`, never a pass.

Nothing here goes through `BrowserController.executeAction`. The scan therefore also requires `domainAllowed`, the owner's domain policy (`checkDomain`), and asks it for the page and for each same-origin frame. With project runs ([projects](https://github.com/guillaumelauzier/browserAgent/issues/344)) the caller's `QaScope` therefore maps each question to `authorize`, and each one is counted: one for the page and one per different same-origin frame address.

## Results

| Outcome | Meaning |
|---|---|
| `fail` | The page's own code or pixels prove the problem. One result per element |
| `uncertain` | A person has to judge. With `advice: true` it is good practice, not a WCAG requirement |
| `untested` | It could not be read or done here. The message says why |
| `pass` | Everything this rule looked at was fine. It is not said for a rule with a failure, a doubt or advice |

Rules that found nothing to check are in `notApplicable`. The manual tasks are in `manual`; `answerManual` turns a person's answer into a result with the method `manual`. Automated results never close a manual task.

Element names are shortened. A field's value, the query and the fragment of an address are never kept.

## Rules on the page

| Rule | Criterion | Exceptions |
|---|---|---|
| `a11y.name.control` | 4.1.2 | Hidden and inert controls |
| `a11y.role.control` (valid role, required state) | 4.1.2 | An element with only a click or focus is a doubt |
| `a11y.role.hidden-focus` | 4.1.2 | Elements Tab cannot reach |
| `a11y.name.frame` | 4.1.2 | Frames hidden or out of the Tab order |
| `a11y.label.field` | 3.3.2 | Only a placeholder or title: doubt |
| `a11y.label.association` | 1.3.1 | A label for a custom widget: doubt |
| `a11y.label.in-name` | 2.5.3 | Symbols and single letters. Some shared words: doubt |
| `a11y.error.text` | 3.3.1 | Error text nearby but not linked: doubt |
| `a11y.status.exposure` | 4.1.3 | A visible status hidden by `aria-hidden` fails when no exposed live region has the same message. Verify announcements with a screen reader. |
| `a11y.landmark.bypass` | 2.4.1 | A main landmark or a heading is enough. A skip link to nowhere always fails |
| `a11y.landmark.unique` | 1.3.1 | Advice only |
| `a11y.heading.text` | 2.4.6 | Empty heading: doubt |
| `a11y.heading.order` | 1.3.1 | Advice only: WCAG allows skipped levels |
| `a11y.image.alternative` | 1.1.1 | Decorative images. An unmarked inline SVG or a file name as text: doubt |
| `a11y.contrast.text` | 1.4.3 | See below |
| `a11y.contrast.control` (edge of a field) | 1.4.11 | Disabled fields and Chrome's own look |
| `a11y.contrast.other-scheme` | 1.4.3 | See below. Pages without a look of their own for light or dark display |
| `a11y.language.page` | 3.1.1 | Text under 200 characters, mixed languages, close relatives such as Danish and Norwegian. Not sure: doubt |
| `a11y.focus.style` | 2.4.7 | See below. Text fields, where the cursor shows the focus |
| `a11y.target.size` | 2.5.8 | Spacing, inline, equivalent, Chrome's own look, essential (declared by the tester: doubt) |
| `a11y.keyboard.reachable` | 2.1.1 | Items that a menu, tab list or list moves between with its own keys. `tabindex="-1"` on a native control: doubt |
| `a11y.keyboard.order` | 2.4.3 | Positive `tabindex`: doubt |
| `a11y.keyboard.stop-visible` | 2.4.7 | A hidden stop may appear on focus: doubt |

**Contrast.** 4.5:1, or 3:1 for text from 24px, or from 14pt (18.667px) bold. The exact ratio is compared: 4.499 fails, and it is shown cut (4.49), not rounded. Transparent colours and group opacity are composited. Disabled controls and invisible text are skipped. Low contrast is a doubt for logos (an element with `logo` in its class or id, or a selector in `exceptions.logo`), symbols, and text with a shadow. The contrast is reported as not known behind images and gradients, filters and blend modes, overlapping elements, and colours such as `oklch()` or `display-p3`.

**The other display.** The browser shows a page in light or dark. The check also reads the contrast in the display that is not shown, if the page has styles for it, and reports what fails only there. It switches the page's own `prefers-color-scheme` rules, reads the colours and puts the rules back before the browser draws again: nothing flickers, no element changes and no script of the page runs. A theme that a script switches is not seen.

**Focus style.** In the same way the check lets the page's `:focus`, `:focus-visible` and `:focus-within` rules apply to one control after the other. It fails when the ring of the browser is turned off and nothing on, in or beside the control changes. It is a doubt when the page has styles for a class or attribute with "focus" in its name, because a script may set that, or when a style sheet of another site cannot be read. No control gets the focus. At most 40 controls without a ring are looked at. Whether the mark really shows and is clear enough needs a real Tab key.

**Page language.** The browser's own detector compares the text with the `lang` of the page. This happens on the computer, and the text is not kept.

**Target size.** A target passes when it is 24 by 24, or when a 24px circle on its centre touches no other target. A label around a field counts as part of the field.

## Checks with real keys

| Rule | Criterion | Fails when |
|---|---|---|
| `a11y.keyboard.trap` | 2.1.2 | Neither Tab, Shift+Tab nor Escape leaves. If only one of the last two works, it is a doubt |
| `a11y.keyboard.focus-visible` | 2.4.7 | Not one pixel changes in or near the focused control. A change without a matching style is a doubt |
| `a11y.keyboard.focus-obscured` | 2.4.11 | Other content covers the control entirely. Partly covered: advice |
| `a11y.keyboard.activation` | 2.1.1 | Enter or Space does nothing |
| `a11y.keyboard.overlay-focus` | 2.4.3 | The focus does not enter the dialog or menu, leaves an open dialog, or is lost when it closes |
| `a11y.keyboard.dismiss` | 2.1.2 | No key closes it. A close button instead of Escape: advice |
| `a11y.keyboard.skip-link` | 2.4.1 | Tab continues before the target |
| `a11y.keyboard.error-focus` | 3.3.1 | After an error, neither the focus nor a visible summary leads to it |

The tester names the menus, dialogs, controls and forms in a `KeyboardPlan`. Nothing else is activated. Each part starts from a fresh page.

## What was seen on test pages

The checks ran in Chromium on matched pages in `tests/e2e/fixtures/qa-a11y/`, on the other end-to-end fixtures and on the extension's own side panel.

False positives found and removed:

- A list opened by a combobox was reported as unreachable. The combobox or the options hold the focus.
- Chrome's own `summary` is 18px high. It falls under the user-agent exception.
- A date field and a media player hold several Tab stops in one element. They are not traps.
- A menu that closes on Tab is normal.

False positives that remain possible:

- Chrome's own look is recognised by its default sizes and borders. Another default font size makes an unstyled control look styled.
- A label counts as different from its name when the page shows an abbreviation and the name spells it out.
- Links stacked in a list with small line spacing fail the target size. That is correct for WCAG, although each link may be wide.
- Sliding or timed content that changes a picture between two looks gives a doubt about visible focus.

Problems that can be missed:

- Click handlers added by a script are invisible to the extension. A `div` that only reacts to the mouse is found only with real keys, or when it has a role.
- Text baked into images, `::before` text contrast, hover states, icons and states other than the current one.
- A layer that ignores the pointer, or that lies outside the window, is found only by its position.
- Visible focus is a yes or no about pixels. Whether it is strong enough is a manual task; a solid outline below 3:1 is reported as a doubt.
- The real-key walk does not ask the scope again when Tab enters a same-origin frame.

## Not supported

Each of these gives an `untested` result: frames of another origin, same-origin frames the scope refused, canvas content, closed shadow roots, audio and video, browser pages, pages beyond 5,000 elements, and the page behind an open modal dialog. Chrome also stops with Tab on a scrolling area that holds no control; the computed order names this as a caveat.

## Manual tasks

`checklist.ts` holds the list: reading and operating the page with a screen reader, errors, dialogs and status messages, the sense of names and alternatives, zoom and spacing, colour, gestures, media, and time limits. Tasks that do not fit the page are left out. If the page could not be read, all of them stay.

## Tests

- `npx vitest run tests/unit/qa-a11y-rules.test.ts tests/unit/qa-a11y-run.test.ts`
- `npm run build:e2e && npx playwright test tests/e2e/qa-a11y.spec.ts --trace off`

Reading 4,500 elements took about 1.6 s in the test container (headless Chromium, 4 shared cores). This is a synthetic page, not a real site.
