# Visual checks (#350)

Status: implemented and tested on synthetic pages in Chromium. Not certified on real sites. The full UX audit of the [run panel](RUN-PANEL.md) uses it at the current window size, and takes pictures when the owner turns them on.

The visual checks look for layout defects by measuring the page. With the owner's permission they also compare a screenshot with an approved one. Everything stays on this computer. No model is asked.

Redaction checks that covered pixels are opaque black. If a changing mask moves during a capture, both sampled positions are masked. Owner-supplied selectors may cross an open shadow root with `checkout-card >>> #receipt`. Ordinary selectors keep their document scope.

Source: [src/qa/visual](../src/qa/visual). Tests: [unit](../tests/unit/qa-visual.test.ts), [Chromium](../tests/e2e/qa-visual.spec.ts).

| File | Job |
|---|---|
| `measure.ts` | Runs in the page (content request `qaVisual`). Reads positions, hit tests, bars, dialogs, pictures and mask areas. Changes nothing. |
| `rules.ts` | Turns the measurements into results. Pure. |
| `diff.ts` | Compares two pictures and groups changed pixels into areas. Pure. |
| `capture.ts` | Takes, masks and verifies one picture. |
| `baselines.ts` | Candidates and approved pictures in the IndexedDB database `bia-qa-visual`. |
| `PictureReview.ts` | What the owner sees and decides: waiting pictures, approve, discard, delete. |
| `matrix.ts` | Browser settings, and the check that a page really ran with them. |
| `runVisualChecks.ts` | The entry point. |
| `extensionPort.ts` | Connects the entry point to the live browser. |

## What is checked

| Check | `fail` | `uncertain` |
|---|---|---|
| `visual.overflow` | The page is wider than the screen | |
| `visual.clipped` | Text or a control is cut and cannot be scrolled to | Shortened with "…" and no full text; carousels; possible "read more" areas; wholly hidden controls |
| `visual.spill` | A button's text runs outside the button | |
| `visual.overlap` | Two texts are drawn over each other | |
| `visual.hit-target` | At least 6 of 9 points of a control are covered | 3 to 5 points, only the centre, or a layer over the whole page |
| `visual.sticky-bar` | A fixed bar covers content at every scroll position | A same-page link lands under a bar; bars take more than half of the screen |
| `visual.modal-cutoff` | Part of a dialog is off-screen and cannot be scrolled to | |
| `visual.layout-shift` | Score above 0.1 since the page loaded | |
| `visual.media` | A picture did not load | Stretched, enlarged at least twice, or still loading |
| `visual.changed-region` | A changed area belongs to a new layout defect | Any other changed area |
| `visual.missing-control` | | A control of the approved version is gone |
| `visual.coverage`, `visual.configuration`, `visual.baseline` | | `untested`: what could not be checked, and why |

These are not reported: areas that scroll, "…" with the full text in `title` or `aria-label`, text for screen readers only, closed menus parked off-screen, open lists and menus over content, decoration that lets clicks through, and areas opened by a control that names them with `aria-controls`.

While web fonts are loading, layout defects are `uncertain` and no picture is taken.

## Browser settings

`visualMatrix()` lists 21 settings: 320, 390, 768, 1024 and 1440 px in portrait and landscape, the same widths with long texts, dark colours, reduced motion, and 200% and 400% zoom. Each report records the measured view size, pixel ratio, fonts, colours, motion, language and browser. A setting that the page does not confirm is `untested`.

The extension does not resize the window or change zoom, theme or texts. In the live browser it checks the window as it is (`current`), and every setting that differs is `untested`. The Playwright tests set all of them.

It also does not scroll. Controls below the fold are reported as `untested` for being covered.

## Screenshots

A picture is taken only when all of these hold:

1. The run request has `capture: { allowed: true, runId }` with the id of this run. Permission for another run does not count.
2. The project scope allows `capture`.
3. The browser controller allows the screenshot (domain policy, Chrome permission, audit log).
4. Every private area can be hidden.

Password, one-time-code, payment, e-mail and phone fields, embedded pages and the owner's `ownerMasks` are painted black before anything is stored or returned. The page is measured before and after the capture. If a private area moved, the picture is dropped and taken once more, then given up. An owner mask that matches nothing also stops the capture. After painting, every masked pixel is checked.

Areas that change by themselves (times and dates, running animations, playing videos, text that changed while watched, the field with the cursor, and `dynamic` selectors) are painted too. The report lists every mask with its reason. If more than half of the picture is hidden, an unchanged page is `uncertain`.

Other private text on the page is **not** recognised. Name its area in `ownerMasks`.

## From the panel

1. In **Workflows**, choose **Full UX audit** and turn on **Take a picture of each page and compare it with the approved one**. Name the version of the site. To compare with another version, name that one too. Name areas with other private text, one CSS selector per line.
2. The plan says that pictures are taken, what is painted black and how long they are kept. Approving the plan is the permission for this run only. The environment of the project must allow screenshots, and Chrome must have access to all sites.
3. A page without an approved picture is reported as not checked, and its picture waits.
4. On the **QA** page, **Pictures** shows each waiting picture next to the approved one. **Approve** replaces exactly the picture that was shown. **Discard** keeps the approved one.

The next run is compared with what was approved. A picture equal to the approved one does not wait for a decision.

Pictures need the page in front, so they cannot be combined with background tabs. Each project and environment has its own pictures, under a random name. Deleting a project deletes its pictures the next time the run panel is opened. Pictures are not part of a QA report or its export.

## Approved pictures

A baseline is pinned to environment name, page address without query, revision, page state, view size, pixel ratio, browser version, colours, motion, language and long texts. If any part differs, the result is `untested` and says which part.

A run never sets or changes a baseline. It stores its picture as a candidate. `approve({ key, oldDigest, newDigest })` is the only way to change a baseline. It names the picture being replaced (`null` for the first one) and the new one, and it is refused if either is no longer what was shown. Call it only from a person's click on exactly these two pictures.

Limits (kept until the owner decides otherwise): 100 baselines for 180 days, 20 candidates for 7 days. Older ones are deleted, and `approve` returns the keys it removed. `clear()` deletes everything.

## Use

```ts
const report = await runVisualChecks(
  { runId, capture: { allowed: true, runId }, baseline: { environment: 'staging', state: 'cart-open', revision: 'rev-2', against: 'rev-1' }, measure: { ownerMasks: ['#customer'] } },
  { scope, browser: extensionVisualPort({ executeAction, content, tabId }), pixels: offscreenPixels(), baselines: new IndexedDbBaselines(), now: Date.now, signal },
);
```

Without a `scope` nothing runs. Without `baseline` only the layout is checked.

In the live extension each operation takes one of two ways:

| Operation | Way |
|---|---|
| Reading the address, and the policy check before each measurement (`snapshot`) | Browser controller |
| Screenshot (`screenshot`) | Browser controller. The scope is asked for `capture` just before as well |
| Measuring the page (`qaVisual`) | Own content request, after the controller's `snapshot`. The scope is asked for `observe` before it, and again with the address that was measured |
| Reading and storing baselines | Local database, no page access |

So a scope that counts actions must not count `capture` when the controller already does.

## Measured on synthetic pages

Each page has an expected answer in the test. A result counts as right when check, outcome and element match. Every `fail` or `uncertain` on a clean page counts as wrong.

| Set | Pages | Seeded defects | Found | Wrong results | Precision | Recall | Runs that agreed |
|---|---|---|---|---|---|---|---|
| Seeded, first run | 41 | 15 | 13 | 3 | 81% | 87% | 5 of 5 |
| Seeded, after fixing the rules | 41 | 15 | 15 | 0 | 100% | 100% | 5 of 5 |
| Held-out, written after the fixes, first run | 23 | 8 | 8 | 0 | 100% | 100% | 5 of 5 |

Pictures, against one approved version, five runs each with a different clock time: unchanged page and one-pixel noise pass; a clipped button and a covered button are `fail`; a removed button and a new button colour are `uncertain`.

Chromium also runs one check through the built extension: 651 ms including the 500 ms watching time and one screenshot. In a full audit of 3 local pages, 1 second each, a picture added about 0.1 s per page (medians of 3 runs: 1.94 and 2.05 s).

## Limits

- The numbers above come from small synthetic pages. Expect more wrong results on real sites.
- Content inside embedded pages is not checked. In a plain Playwright page, closed components cannot be seen or masked; the extension masks them.
- Text inside pictures and canvases, contrast and focus are not checked here (#351 covers contrast and focus).
- A clock is recognised by its format or because it changed while watched. Other text that differs on each visit needs a `dynamic` selector.
- Only the visible part of a page is in the picture.
- At most 20 new pictures wait. An audit of more pages pushes out the oldest; approve in smaller parts.
- The page state in the panel is the test role, not what is open on the page.
- A page with its own scroll area is measured only as far as it is scrolled.
