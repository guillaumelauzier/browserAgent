# Local OCR calibration (#136)

Status: **implemented and measured on a synthetic corpus**. This is not a
live certification: every number below comes from synthetic screens rendered
by Chromium and read by the bundled engine in Node. Real sites have more
varied fonts, images and layouts than this corpus.

Engine: Tesseract.js 7.0.0, English `4.0.0_best_int` data, LSTM only, sparse
text page segmentation (as shipped; see [VISION.md §9](VISION.md#9-local-ocr-with-tesseractjs-3)).
Language data decision: [ADR-015](ARCHITECTURE-DECISIONS.md#adr-015--local-ocr-language-data).

## 1. Summary

* **No wrong target was acted on.** The corpus has 28 scenes and 340
  queries. The full DOM-first resolver (`resolveVisualTarget`, as
  `click_text` calls it) chose a wrong place 0 times at every swept threshold
  from 0.50 to 0.95. OCR alone, at the shipped options, also chose a wrong
  place 0 times.
* **Shipped thresholds confirmed:** `minConfidence` 0.80 and `tieMargin` 0.10
  stay. 0.80 is the strictest safe threshold that keeps 95 % of the best
  target recall (0.85 would lose 20 % of the targets).
* **Changes this calibration made** (each found by the corpus):
  1. **Whole-word matching.** A query matches whole words of one label only.
     Before, "Pay" matched "payment." and "Archive" matched "Unarchive"
     (substring). A border read as "|" or a full stop stopped an exact match
     ("Home|", "[cancel").
  2. **Labels by geometry.** Tesseract joins neighbouring buttons and table
     cells into one line ("| Save | | Save draft |", "Invoice 1043 Due") and
     sometimes splits one label ("Zoom" | "in"). Words are now grouped by
     row, then split at border glyphs and at gaps over 0.9 word heights
     (`LABEL_GAP`). A label that is exactly the query keeps its confidence;
     a label that only contains it is discounted (×0.85).
  3. **Duplicate names refuse.** The resolver refuses OCR text when the DOM
     lists more than one visible element named exactly like the query. OCR
     sometimes read only one copy of a duplicated label ("Edit", "Edit"),
     which then looked unique.
  4. **Contradicting names refuse.** The resolver refuses OCR text when the
     element under it has a name or text that does not contain the query
     ("Löschen" read as "Loschen"). Drawing surfaces (canvas, image, SVG,
     video) and unnamed wrappers are not checked: their name is not the
     drawn text.
  5. **Low-density captures are read twice.** This applies to a capture
     under 1.5 image pixels per CSS pixel (page zoom below 100 %, or a
     standard-density display). The offscreen document reads it as captured
     and enlarged to about 1.5× (`ocrUpscaleFactor`: at most 2.5×, never past
     the 4096×4096 pixel limit). It keeps the more confident read of each
     place (`mergeRawPages`), with boxes in the capture's pixels.
     * Enlarging alone helped small text but lost large bold text: the E2E
       checkout canvas failed with it. Reading both keeps the gains of each.
     * OCR-only target recall rose from 0.648 to 0.769. Wrong picks fell from
       2 to 0.
* **Languages:** keep English only. More Latin languages raise recall on
  accented words but add wrong OCR picks, lower precision on English text
  and add latency. See [§7](#7-multilingual-recognition) and ADR-015.

## 2. Corpus

`tests/fixtures/ocr/corpus/` holds 28 PNG screens (1.1 MB) and
`corpus.json`, the ground truth. `tests/fixtures/ocr/render-corpus.mjs`
regenerates them with Playwright's Chromium. On the reference machine the
renderer is byte-reproducible (same SHA-1 over all PNGs on repeated runs).
Fonts differ between machines, so the checked-in PNGs, not the script, are
the fixed corpus. All content is synthetic.

| Scene group | Scenes | What varies |
|---|---|---|
| App screen (nav, heading, paragraph, table, 9 buttons) | 10 | light/dark × effective DPR 0.8, 1, 1.25, 1.5, 2 (page zoom × display scale) |
| Small text (11 px) | 4 | light/dark × DPR 1, 2 |
| Large text (22 px) | 1 | light, DPR 1 |
| Low contrast (grey on white) | 2 | DPR 1, 2 |
| Confusable labels (Close/Clone/Closed, Delete/Deleted/Undelete, Log in/Logout, "0O1l") | 3 | light/dark, DPR 1, 2 |
| Latin diacritics (French, German, Spanish, Portuguese) | 2 | light DPR 1, dark DPR 2 |
| Non-Latin (Cyrillic, Greek, Japanese, Chinese, Arabic, Hebrew) | 2 | DPR 1, 2 |
| Canvas chart (text drawn, absent from the DOM) | 2 | light DPR 1, dark DPR 1.5 |
| Canvas checkout, 28 px bold boxed buttons (like the E2E page) | 2 | light DPR 1, dark DPR 0.8 |

Ground truth per scene:

* every word's box, from the DOM (`Range.getBoundingClientRect`) or from the
  canvas drawing calls;
* the elements a page snapshot would list;
* queries with the one place each may resolve to.

A query's target is the one place whose whole label is the query; a place
where it is only part of a longer label is not ("Pay" vs "Payment history").
When the query names part of exactly one longer label ("history", "draft",
"image", "later"), that label is the target. A query without a target must be
refused: it is absent ("Delete account", "Payments", "Order 0011" next to
"Order 0O1l") or a whole label more than once ("Edit" twice). 247 of the 340
queries have a target.

## 3. Method and metrics

`src/vision/ocrEvaluation.ts` (pure) and `tests/integration/ocr-corpus.test.ts`
(the real engine, run by `npm test`; `npm run eval:ocr` also writes
`ocr-calibration-report.json`):

* **Word precision and recall**: OCR word tokens at or above the threshold
  against the truth words. A match has the same normalised text and an IoU of
  at least 0.3, paired one-to-one.
* **Target outcomes**, per query: `correct` (lands inside the target),
  `refused` (asks the user), `wrong` (lands elsewhere, or acts on a query
  that has no target). Measured three ways:
  * *OCR alone*: `selectVisualTarget(localOcrCandidates(…))`.
  * *DOM only*: the resolver with no screenshot, so only a unique element
    with exactly that name.
  * *Pipeline*: the resolver with local OCR consent and point fallback, as
    `click_text` uses it.
* **Calibration rule** (`calibrate`): a threshold is safe if the pipeline
  acted on no wrong place at it. Among safe thresholds, take the strictest one
  whose OCR-alone target recall is at least 95 % of the best. The integration
  test fails if this rule stops returning the shipped `minConfidence`, or if
  anything is acted on wrongly.

## 4. Results at the shipped options

`minConfidence` 0.80, `tieMargin` 0.10, low-density captures read twice:

| Measure | Value |
|---|---|
| Word precision / recall | 0.743 / 0.864 |
| OCR alone: correct / refused / wrong | 190 / 150 / **0** (target recall 0.769) |
| DOM only: correct / refused / wrong | 188 / 152 / **0** (0.761) |
| Pipeline: correct / refused / wrong | 242 / 98 / **0** (0.980) |

Threshold sweep, same corpus:

| minConfidence | Word P | Word R | OCR correct | OCR wrong | Pipeline correct | Pipeline wrong |
|---|---|---|---|---|---|---|
| 0.50 | 0.647 | 0.885 | 196 | 0 | 244 | 0 |
| 0.60 | 0.666 | 0.882 | 195 | 0 | 243 | 0 |
| 0.70 | 0.691 | 0.873 | 191 | 0 | 243 | 0 |
| 0.75 | 0.725 | 0.870 | 190 | 0 | 242 | 0 |
| **0.80** | **0.743** | **0.864** | **190** | **0** | **242** | **0** |
| 0.85 | 0.785 | 0.855 | 152 | 0 | 204 | 0 |
| 0.90 | 0.811 | 0.811 | 143 | 0 | 204 | 0 |
| 0.95 | 0.847 | 0.697 | 115 | 0 | 202 | 0 |

Partial-label matches score at most 0.85 × the word confidence, so above 0.80
they almost all fall away. That is the drop at 0.85. Tie margin 0.05 and 0.10
give the same outcomes. A margin of 0.15 or 0.20 refuses 17–18 more OCR
targets and removes no wrong pick, so 0.10 stays.

Word precision is lower than the target numbers suggest. Misread words
("Ed1t", border fragments) are counted against precision, but they match no
query, so they cause refusals, not wrong picks. Reading twice keeps such
words from both passes. Precision was 0.804 with the enlarged read alone and
0.748 with the capture alone.

The pipeline missed 5 targets, all partial-label queries ("history" in
"Payment history", "draft" in "Save draft"). Four are 11 px text at DPR 1,
one is 16 px text at DPR 0.8. The DOM cannot resolve part of a name, and
OCR's discounted confidence for these fell below 0.80. All five are refusals,
not wrong picks (the report lists them as `pipelineMissed`).

## 5. Zoom, display density and themes

OCR alone at the shipped options, reading the capture only vs the shipped
double read:

| Effective DPR | Scenes | Word R (capture → shipped) | Targets (capture → shipped) | Wrong |
|---|---|---|---|---|
| 0.8 (80 % zoom) | 3 | 0.652 → 0.970 | 12 → 21 of 24 | 0 |
| 1 | 12 | 0.655 → 0.814 | 50 → 71 of 102 | 2 → 0 |
| 1.25 | 2 | 0.833 (read once) | 17 of 20 | 0 |
| 1.5 | 3 | 0.948 (read once) | 25 of 27 | 0 |
| 2 | 8 | 0.871 (read once) | 56 of 74 | 0 |

At 1× Tesseract skips much bordered button text entirely; at 1.5–2× it reads
it. Enlarging further made results worse: on 2× captures, an effective 4×
cut recall from 0.97 to 0.63. Large bold text that is read as captured was
lost when enlarged; the E2E checkout canvas failed until both reads were kept.

The target scale was chosen from enlarged-only runs at 1.5, 1.75 and 2,
measured before the partial-label and checkout scenes were added (198
targets):

| Target scale | OCR correct | OCR wrong | Total engine time |
|---|---|---|---|
| none | 115 | 2 | 6.3 s |
| 1.5 | 139 | 0 | 7.8 s |
| 1.75 | 140 | 1 | 8.4 s |
| 2 | 143 | 5 | 9.2 s |

Themes (shipped): word recall light 0.833, dark 0.876, low contrast 0.983.
OCR picked no wrong target in any theme. Tesseract inverts dark images
itself; dark screens take longer (median about 440 ms against 270 ms for
light).

## 6. OCR compared with DOM element detection

The DOM path is exact, language-independent and free. It found 188 of 247
targets: every target whose whole label is an element's name. It found none
of the 22 canvas targets and none of the partial-label queries. OCR alone found
190, including all 22 canvas targets. Together, DOM first, they found 242
with no wrong pick.

The DOM also guards OCR:

* With several same-named elements, OCR text is refused (finding 3).
* An element whose name contradicts the OCR text is refused (finding 4).

OCR is a fallback for drawn text, not a replacement for refs.

## 7. Multilingual recognition

English data on other scripts (shipped):

| Script | Word R | OCR targets | Wrong (OCR / pipeline) |
|---|---|---|---|
| Latin, English UI words | 0.911 | 184 / 213 | 0 / 0 |
| Latin with diacritics | 0.375 | 6 / 18 | 0 / 0 |
| Cyrillic, Greek, CJK, Arabic, Hebrew | 0.273 (Latin words such as "OK" only) | 0 / 16 | 0 / 0 |

In these scenes every non-English target was still found through the DOM
(34 of 34), because the buttons had exactly those names. OCR is what fails on
text drawn in those scripts: it is refused, never misplaced. Diacritics are
dropped or misread ("Löschen" → "Loschen"); finding 4 refuses that read on
an element named "Löschen".

**Experiment with other data.** The extra data was downloaded from npm into a
scratch folder and not committed: `@tesseract.js-data/<lang>@1.0.0`,
`4.0.0_best_int`. Same corpus, shipped pipeline and options:

| Data | Engine load | Word P (all / English text) | Accented targets | Non-Latin targets | OCR wrong | Pipeline wrong | Engine time |
|---|---|---|---|---|---|---|---|
| eng (shipped) | 160 ms | 0.743 / 0.786 | 6 / 18 | 0 / 16 | 0 | 0 | 10.5 s |
| eng+fra | 237 ms | 0.707 / 0.755 | 9 / 18 | 0 / 16 | 1 | 0 | 11.5 s |
| eng+deu | 235 ms | 0.677 / 0.722 | 10 / 18 | 0 / 16 | 2 | 0 | 13.8 s |
| eng+fra+deu+spa+por | 447 ms | 0.626 / 0.665 | 13 / 18 | 0 / 16 | 3 | 0 | 17.8 s |
| eng+rus | 207 ms | 0.718 / 0.763 | 6 / 18 | 4 / 16 | 0 | 0 | 13.6 s |

What the wrong OCR picks were:

* "Order 0O1l" read as "Order 0011", for an absent query. The resolver refused
  it: the DOM name contradicted the read.
* "Übersicht" in a sentence taken for the button. The DOM resolved the button
  by name.

Every set except English alone, and English with Russian, fails the corpus
test's zero-wrong check for OCR alone. Russian data reads some Cyrillic
(4 of 16) at +30 % time. Hence ADR-015.

Reproduce, with the data in a folder of `<lang>.traineddata.gz`:
`OCR_LANGS=eng+fra OCR_LANG_PATH=<folder> npm run eval:ocr`. The floors in
the test hold for the shipped English data only.

## 8. Latency

Node 22 in a cloud container; timings vary by a few per cent between runs.
Times are engine time per screen, enlargement and both reads included, with
the engine already warm. The extension's offscreen document runs the same
WASM in Chrome.

| | Median | Range | Total (28 screens) |
|---|---|---|---|
| Capture only | ~220 ms | 28–506 ms | 6.4 s |
| Shipped (double read below 1.5×) | ~370 ms | 159–818 ms | 10.5 s |

* The double read costs about 0.2–0.4 s on low-density screens. The pure
  resize is a few tens of ms of that; the rest is the second engine pass.
  Screens at 1.5× and above are read once and cost nothing extra. All runs
  stay far inside the 20 s timeout.
* Already in place from #3, unchanged:
  * the engine is created lazily and reused, then closed after 60 s idle;
  * only words and lines cross the message boundary (`text: false`);
  * runs can be cancelled.
* Considered and not done:
  * Reading the enlarged image only when the first read misses the query.
    It would save the second pass, but a partial match from the first read
    ("Save" in "Save draft") could then be chosen while the exact label,
    readable only enlarged, was never seen. Reading both is safer.
  * Cropping to a region: the query is text, and its place is unknown before
    reading.
  * A second engine: memory, and Chrome allows one offscreen document per
    extension.

## 9. Limitations

* Synthetic corpus: 28 screens and a few font families. Real pages have images
  of text, icons and unusual fonts. Calibrate again when the engine, data or
  matching changes. The test fails if the rule stops returning the shipped
  threshold.
* In a canvas there is no DOM to cross-check, so a duplicated drawn label read
  only once would be taken as unique. The corpus has no such case. Point clicks
  remain approval-gated (always sensitive), so the user sees the target first.
* 11 px text at 1× still loses about a fifth of its words.
* Pipeline numbers use a simplified snapshot (listed elements and boxes, no
  sensitive fields). Masking and freshness are covered by the existing unit,
  integration and E2E tests.
