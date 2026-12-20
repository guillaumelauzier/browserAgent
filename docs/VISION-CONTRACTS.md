# Vision contracts (M4)

Contracts for screenshots, OCR and visual targets that later vision features must use. They are pure, unit-tested functions: nothing here captures, sends or recognises images on its own. Parent: #3. Related: screenshot freshness and coordinate scaling (#17, [screenshotFrame.ts](../src/vision/screenshotFrame.ts), merged in #69) and set-of-marks screenshots, point clicks and frames (merged in #77, see [VISION.md](VISION.md)).

## OCR and visual target confidence (#16)

Source: [ocr.ts](../src/vision/ocr.ts), [types.ts](../src/vision/types.ts). Tests: [vision-ocr](../tests/unit/vision-ocr.test.ts).

Before #16, `src/vision/types.ts` declared `OcrWord { text, box, confidence }` with pixel boxes and `OcrProvider.recognize(shot) → OcrWord[]`, with no engine, no capture identity, no confidence scale and no validation. Nothing implemented it.

| Contract | Rule |
|---|---|
| `OcrResult` | `schema: 'bia.ocr/1'`, `engine { name, version, local }`, `capture` identity, `tokens`, `completedAt`. |
| `CaptureIdentity` | `captureId`, `tabId`, `url`, optional `documentId`, `capturedAt`, image size in device pixels. Compatible with the #17 screenshot frame. |
| `OcrToken` | text (control characters removed, non-empty, ≤ 500 chars), `box` normalised to the image (0..1, small edge tolerance, positive area), `confidence` 0..1, `level` word or line. |
| `validateOcrResult(raw, expected)` | Engine output is untrusted. A wrong schema, missing engine name/version/locality, another capture (id, tab, url, document, image size), completion before capture or too many tokens rejects the whole result. A malformed token (pixel boxes, negative or zero-size boxes, NaN, confidence outside 0..1, empty text) is dropped with its reason, never repaired. |
| `selectVisualTarget(candidates)` | Ignores malformed candidates. `none` when nothing matches; `low_confidence` below 0.8; `ambiguous` when a runner-up within 0.1 is elsewhere on screen (IoU < 0.5); otherwise `selected`. Two detections of the same place (OCR and DOM) are one target. |
| `ocrCandidates(result, query)` | A token whose normalised words are exactly the query keeps the engine's confidence; a token containing the query as whole words is weighted 0.85; part of a word never matches (#136). |

`OcrProvider` now declares its `engine` and returns `unknown`, so every result passes `validateOcrResult` before use. `OcrWord` is deprecated.

Limitations: thresholds are defaults, not calibrated against a real engine on real sites; coordinates still need the #17 freshness and scaling checks before any click (enforced by `resolveVisualTarget` below). The bundled engine (Tesseract.js, #3) is described under "Local OCR engine" below.

## DOM-first visual target resolution (#3)

Source: [visualTarget.ts](../src/vision/visualTarget.ts). Tests: [vision-visual-target](../tests/unit/vision-visual-target.test.ts) (27), [vision integration](../tests/integration/vision.test.ts) (`click_at through the DOM-first visual resolver`).

`resolveVisualTarget(request)` is the single entry point that turns candidates read from a screenshot (OCR, vision model, set-of-marks) into something the agent may act on. It returns a DOM `ref`, a `clickAt` action (last resort), or a refusal with a typed reason. Checks run in this order and each one fails closed:

| Step | Rule | Refusal (`reason` → error code) |
|---|---|---|
| 1. DOM by name | A single visible, enabled, non-sensitive element whose accessible name (or text, when unnamed) equals the query is used by ref (`basis: 'dom_text'`). No screenshot is read, so no screenshot consent is needed. | — |
| 2. Consent | Anything else reads the screenshot and needs `consent.screenshots` (the caller passes `settings.privacy.allowExternalModelScreenshots`, read at resolution time), or `consent.localOcr` (`privacy.allowLocalOcr`, #3) when **every** candidate has `source: 'ocr'` from a local engine. Local OCR consent never covers `vision` or `dom` candidates. A tie between DOM elements is not broken by a screenshot without consent. | `consent_denied` → `CONSENT_REQUIRED` |
| 3. Capture and freshness | The candidates' `CaptureIdentity` must be the frame's capture (tab, URL, document, image size, capture time). The frame must pass `checkFreshness` against a viewport snapshot taken now (document, URL, size, scroll, zoom, age ≤ 15 s). | `capture_mismatch` / `stale_capture` → `STALE_REF` (retryable after a new screenshot) |
| 4. Selection | `selectVisualTarget`: nothing, low confidence (< 0.8) and near ties elsewhere on screen refuse. | `no_match`, `low_confidence` → `TARGET_NOT_FOUND`; `ambiguous` → `AMBIGUOUS_TARGET` |
| 5. Masks | The target centre is mapped through the frame's single scale factor to viewport CSS px. A centre within 4 px of a sensitive field or an unread frame (the areas screenshots black out) refuses; a snapshot without its `sensitive` list refuses. | `masked` → `POLICY_BLOCKED` |
| 6. DOM by position | The innermost visible element under the centre is used by ref (`basis: 'dom_at_target'`). Elements that overlap without nesting, a ref-tagged candidate whose element moved, or a hit that is none of several same-named elements refuse. A disabled or sensitive element refuses instead of being clicked around. A drawing surface (`canvas`, `img`, `svg`, `video`, `object`, `embed`) is not used by ref, because a ref click lands on its centre rather than the place shown; it goes on to step 7. | `ambiguous`, `stale_capture`, `not_interactable`, `masked` |
| 7. Point | Only when no element (or only a drawing surface) is under the target and the caller set `consent.pointFallback`: a `clickAt` in CSS px with the frame's view as `expect`. It still goes through the content-side hit test, the policy (always sensitive), the approval preview and pixel verification (VISION.md §4). | `no_dom_element` → `TARGET_NOT_FOUND` |

`visualRefusalError` converts a refusal into an `AgentError`. Nothing in this module captures, clicks or calls a model.

`pointIsEvidence` (set by the agent's `click_at`): the candidate is the model's own point, not a search for the description. Step 1 is skipped, so a same-named element elsewhere never replaces the point, and one such element that the point does not hit is a contradiction (`ambiguous`).

**Agent wiring.** `ExecutionOrchestrator.resolvePoint` sends every `click_at` through the resolver:

1. `pointToAction` still refuses a point without a screenshot attached to the same decision, outside the image, or within 2 px of a blacked-out area of that image.
2. A viewport snapshot is taken now. The look (which now records `capturedAt`) becomes the capture and frame (scale = image width / viewport width). The point becomes one `vision` candidate: a 2×2 image-px box centred on the pixel, confidence 1, `pointIsEvidence`, `pointFallback: true`.
3. `consent.screenshots` is the #15 origin-bound consent (`transferConsent`), read when the point is resolved.
4. A `ref` result becomes an ordinary `click` by ref (policy, approval and verification as for any click; logged as "resolved to page element …"). A `point` result is the `clickAt`, still approved by the user with a preview. A refusal is logged as "Point click refused" and its message goes to the model.

Limitations: the name match is exact after normalisation, with no fuzzy matching. The 15 s freshness limit includes the model's decision time, so a slow model's `click_at` is refused as too old (retryable after a new `look_at_page`). The devicePixelRatio is not re-read for the zoom check: a resize or scroll is caught, but a zoom change with the same CSS viewport size is not caught here. It is caught downstream by the `clickAt` `expect` and the content-side hit test.

## Local OCR engine (#3)

Owner decision 2026-12-19: Tesseract.js, bundled, offline. Design and flow: [VISION.md §9](VISION.md#9-local-ocr-with-tesseractjs-3).

| Module | Contract |
|---|---|
| [ocrProtocol.ts](../src/vision/ocrProtocol.ts) | `RawOcrPage` (words and lines: text, image-pixel `bbox` x0/y0/x1/y1, confidence 0..100) and the `bia-ocr` messages between the service worker and the offscreen document. `pageToRaw` flattens a Tesseract `Page` (blocks → paragraphs → lines → words), skipping malformed items. |
| [localOcr.ts](../src/vision/localOcr.ts) | `rawToOcrResult(raw, capture, completedAt)` → an unvalidated `bia.ocr/1` result: boxes ÷ image size, confidence ÷ 100, text through `sanitizeUntrusted` and clipped to 200 chars, at most 2,000 tokens (all lines, then the most confident words). Callers validate with `validateOcrResult(…, LOCAL_VALIDATION_LIMITS)`. `ocrLabels(result)` groups word tokens into labels by geometry (one row; split at punctuation-only words such as a border read as "|" and at gaps over `LABEL_GAP` = 0.9 word heights). `localOcrCandidates(result, query)`: one candidate per match of the query's whole words inside one label, boxed around those words, with the least confident word's confidence, ×0.85 unless the match is the whole label; a non-local engine gives none (#136). `tokenViewportRect` / `viewportTokens` give boxes in viewport CSS px (`image px ÷ frame.scale`). `TESSERACT_ENGINE` = `{ name: 'tesseract.js', version: '7.0.0', local: true }` (a test pins it to package.json). |
| [ocrRunner.ts](../src/vision/ocrRunner.ts) | `createTesseractRunner(paths, create?, langs = [eng])`: English unless a calibration experiment passes other data (ADR-015), `OEM.LSTM_ONLY`, PSM 11 (sparse text), `cacheMethod: 'none'`, created on first use, one job at a time; `terminate()` stops it and unblocks the queue. `extensionOcrPaths` / `assertPackagedPaths`: every engine path must be a `chrome-extension://` file of the package. |
| [OffscreenOcrEngine.ts](../src/vision/OffscreenOcrEngine.ts) | `OcrProvider` for the service worker: creates the offscreen document lazily (`chrome.offscreen`, reason `WORKERS`), bounds input (PNG/JPEG data URL, ≤ 16 MB, ≤ 4096² px), times out at 20 s (`TIMEOUT`, retryable) and honours an `AbortSignal`; both send `cancel`, which terminates the engine. Closes the document after 60 s idle. |
| [offscreenOcrHandler.ts](../src/vision/offscreenOcrHandler.ts) | Offscreen side: answers only `bia-ocr` messages from this extension, data-URL images only; ignores the side panel ↔ background traffic also broadcast to it. An optional `upscale` (1..2.5, else refused) makes it read the image as captured and enlarged with the document's canvas resizer (`canvasResize.ts`), then merge the two reads in the capture's pixels (`scaleRawPage`, `mergeRawPages`). |
| [ocrPreprocess.ts](../src/vision/ocrPreprocess.ts) | `ocrUpscaleFactor(scale, w, h, maxPixels)`: enlarge to about `OCR_TARGET_SCALE` (1.5) image px per CSS px, at most 2.5×, within `maxPixels`, 1 below a 1.25× gain. `resizeRgba` (bilinear, pure; shared with the calibration test), `scaleRawPage`, `mergeRawPages` (one entry per place: reads overlapping by half of the smaller box are one place, the more confident wins). `OffscreenOcrEngine` sends the factor with each request (#136). |
| [ocrEvaluation.ts](../src/vision/ocrEvaluation.ts) | Calibration metrics (#136; tests and `npm run eval:ocr` only): corpus parsing, word precision/recall, target outcomes (`correct`/`refused`/`wrong`) for OCR alone, DOM only and the full resolver, threshold sweep and the `calibrate` rule. See [OCR-CALIBRATION.md](OCR-CALIBRATION.md). |
| [OcrLocator.ts](../src/vision/OcrLocator.ts) | `locate(tabId, query, signal)`: `captureViewport` (the look_at_page capture), domain policy and manual-only check, local redaction of sensitive fields and unread frames, OCR, validation, candidates. Returns `{ capture, frame, candidates, engine, tokens, redacted }`; no image or OCR text is kept. |

`resolveVisualTarget` (#136): when every candidate is OCR text searched by name, several visible DOM elements named exactly like the query refuse as `ambiguous`, and so does an element under the target whose name or text does not contain the query as whole words (drawing surfaces and unnamed elements excepted). `OcrProvider.recognize` gained an optional `signal`. `VisualConsent.localOcr` is new (step 2 above). The agent's `click_text` tool (`text_click` decision) is offered in act steps only when `allowLocalOcr` is on and an engine is wired; see VISION.md §9 for the orchestrator flow.

## Screenshot consent and redaction boundary (#15)

Source: [screenshotBoundary.ts](../src/vision/screenshotBoundary.ts), [router.ts](../src/background/router.ts) (`withScreenshotConsentOrigin`), [settings.ts](../src/shared/types/settings.ts). Tests: [screenshot-boundary](../tests/unit/screenshot-boundary.test.ts).

Before #15: `privacy.allowExternalModelScreenshots` was a bare boolean with no record of which provider it was given for. Since M4 ([VISION.md](VISION.md) §5), `look_at_page` sends masked set-of-marks screenshots ([PageVisualizer](../src/vision/PageVisualizer.ts)) when that boolean is on and the provider accepts images, re-checking the boolean at capture.

Capture and transfer are now separate decisions:

* **Capture** stays a local page read under the action policy (domain rules, manual-only sites, Chrome's capture permission). Unchanged.
* **Transfer consent** is the existing toggle plus `privacy.screenshotConsentOrigin`, which only the background sets: turning the toggle on records the configured provider's origin (refused if no provider is configured); turning it off clears it; a UI patch cannot set it. A bare `true` from before #15, or consent recorded for another origin, does not count.
* **`prepareScreenshotTransfer`** is the only way an image may leave: it checks consent for the destination origin, that the provider accepts images, that the page is allowed and not manual-only, that the capture is a PNG/JPEG data URL of the same tab and URL as the view and at most 15 s old. It then plans redaction (password, one-time-code and payment fields, email and phone inputs, and caller-supplied regions; padded, scaled from CSS to image pixels, clamped) and calls a `Redactor`. The redactor must report covering every planned region and return a changed image. Finally consent is read again, so revocation during redaction wins.
* Every failure is a refusal with a code (`NO_CONSENT`, `CONSENT_ORIGIN_MISMATCH`, `CONSENT_REVOKED`, `NO_VISION_PROVIDER`, `PAGE_NOT_ALLOWED`, `STALE_CAPTURE`, `MALFORMED_CAPTURE`, `REDACTION_FAILED`) and no image.

**Enforced on the M4 `look_at_page` path** (follow-up to #3):

* The orchestrator offers `look_at_page` only when `transferConsent` passes for the configured provider's origin (from `describeProvider`; no provider means no vision). It checks again at capture, before the image is attached to the next decision (if consent was revoked or moved to another provider in between, the image is dropped and the model is told), and before a `click_at` point is used.
* `PageVisualizer` sends the raw capture through a `TransferGate` before annotating it. In the extension this gate is `providerTransferGate` → `prepareScreenshotTransfer` with `OffscreenRedactor`. Any refusal throws and nothing is sent. Contact (email/phone) inputs are now blacked out too.
* A bare pre-#15 `true`, or consent recorded for another origin, no longer sends screenshots. The user turns the toggle on again for the current provider.

Tests: [vision integration](../tests/integration/vision.test.ts) (origin enforcement, the provider switching mid-look, redaction before annotation, redaction failure) and [e2e vision](../tests/e2e/vision.spec.ts) (`screenshot consent is bound to the provider origin…`: consent is recorded through the background, then the provider moves to another origin, and no screenshot is taken).

Limitations: regions come from the DOM snapshot, so text drawn in canvas or images is not detected; redaction coverage is checked from the redactor's report, not by reading pixels back.
