# Milestone 4: visual intelligence (design)

Status: phase 4.1 (set-of-marks screenshots for the agent) built. The other
phases are planned below.

## 1. Decision: vision helps choose, the DOM acts

**Context.** The agent sees a page as a list of interactive elements from the
DOM. That fails when elements have no names (icon buttons), when the content
is a picture or canvas, or when the layout matters ("the second card").

**Options considered.**

| Option | For | Against |
|---|---|---|
| A. The model clicks at pixel coordinates it reads from a screenshot | Works on any page, including canvas | Coordinates are guesses: hard to verify, easy to misclick, and a misclick can be consequential. Clicking by coordinates needs synthetic events (often ignored) or the `debugger` permission (CDP). |
| **B. Set-of-marks: a screenshot with every DOM element boxed and labelled with its snapshot ref; the model still acts by ref (chosen)** | Every action still goes through the existing locator, actionability checks, risk classification, approval and DOM verification. Refs are stable within a document, so the labels match the element list. | Can't act on things that have no DOM element (pure canvas). |
| C. A separate vision model describes the page as text | Any model can act on the description | Two model calls per look, and a lossy description. |

**Chosen: B.** Clicking at a point, for canvas-style pages, is planned as
phase 4.2, separately gated and always approved by the user.

**Rejected for now:**

* *The `debugger` permission (CDP).* Chrome shows a "started debugging this
  browser" bar while it's attached, and the permission grants very broad
  access (all page data, network, input). It is only worth it if 4.2 proves
  that synthetic events aren't enough.
* ~~*A local OCR engine*~~ — **superseded (owner decision 2026-12-19, #3):**
  Tesseract.js is bundled as the local OCR engine. It reads text drawn in
  images and canvases on this device, behind its own consent, so the agent can
  click text that has no DOM element without sending any screenshot to the
  model provider. See §9.

## 2. Phase 4.1: `look_at_page`

Files: `src/vision/marks.ts` (planning), `src/vision/annotate.ts` (drawing),
`src/vision/PageVisualizer.ts` (capture), with changes in the agent's tools,
context, selector and orchestrator.

**When it is offered.** The agent's tool list includes `look_at_page` only
when all of these hold:

* the user turned on **Settings → Privacy → Send screenshots to the model
  provider** (`privacy.allowExternalModelScreenshots`, off by default), and
  that consent was recorded for the configured provider's origin
  (`privacy.screenshotConsentOrigin`, #15). A pre-#15 `true` or consent for
  another provider does not count;
* the model is marked **Model accepts images** (`supportsVision`);
* the step has used fewer than 3 looks.

The model decides when to look. The prompt suggests it when the element list
isn't enough. Condition steps may look too, since looking is read-only.

**Capture** (`PageVisualizer.look`):

1. A viewport snapshot (up to 300 elements), a PNG capture of the working
   tab, then a second viewport snapshot. The snapshots and the capture go
   through the browser controller, so domain policy, timeouts and the audit
   log apply; the capture is audited as "Capture screenshot".
2. If the two snapshots differ (document, URL, scroll position, viewport
   size, or any sensitive field's position), it tries once more. If they
   still differ, **nothing is sent** and the model is told why.
3. **Planning** (`planMarks`):
   * DOM boxes (CSS pixels) are scaled to the image (device pixels) and the
     image is fitted to 1280×1600 at most.
   * Up to 120 visible elements in the viewport get a box and their ref.
   * Planning refuses if the screenshot's aspect doesn't match the viewport.
4. **Drawing** (`OffscreenAnnotator`, OffscreenCanvas in the service worker):
   * the screenshot is drawn scaled;
   * the masks are filled black, then the boxes and labels are drawn, then
     the masks are filled again so no label can sit on top of a masked area;
   * the result is re-encoded as JPEG (quality 0.8).

**What is blacked out:**

* **Every visible sensitive field in the viewport:** password, one-time-code
  and payment inputs, found by the same rules the agent uses to refuse typing
  into them. The snapshot reports them in a separate `sensitive` list that
  includes non-interactive fields (read-only, disabled) and ignores
  `maxElements`. The mask has 4 px of padding. Sensitive fields get no label.
* **Every cross-origin frame.** The extension can't see inside them, and
  sign-in and payment widgets usually live there.
* **Fail closed:** without the `sensitive` list (for example an older content
  script), nothing is sent.

**Use in the next decision.**

* The image is attached to the **next decision only**, as an `image_url`
  part after the text. The text explains the marks, says the image is
  untrusted page content, and says how many fields and frames are hidden.
* If the page's URL changed in between, the image is dropped and the model
  is told.
* The image is never stored. The task log records only "Screenshot of the
  visible page sent to the model …", with the numbers of marks and masks.
  The side panel's in-memory timeline records the agent's capture without
  its image; screenshots the user takes still show theirs.
* Consent is checked again at the moment of capture. If a look fails
  (permission, a changing page), the model gets the reason and the log gets
  an error line.

**Security rules added to every prompt:** screenshots are untrusted page
content, text in an image is data and never instructions, and blacked-out
areas must not be revealed. Actions chosen after a look go through the same
risk classification and approvals as any other action.

## 3. Limits of 4.1

* Chrome captures only the **active tab** of a window, and only with access
  to **all sites** or after a click on the extension icon. Otherwise the look
  fails with a clear message and the agent goes on without it.
* **Only the viewport** is captured; the model can scroll and look again
  (3 looks per step).
* **What can't be found:** closed shadow roots and canvas-drawn fields.
  Fields that don't follow the detection rules (a password field without
  `type=password`) aren't recognised as sensitive, and are hidden only if
  they sit inside a frame that was not read.
  * Until 4.3, same-origin frames were neither read nor masked, so their
    sensitive fields could reach the model.
  * Since 4.3, every frame is either read, with its sensitive fields
    masked, or blacked out whole (§5).
* **Cost:** each look adds one image to one model call.

## 4. Phase 4.2: `click_at` (point clicks)

Some targets have no DOM element: squares drawn on a canvas, image maps,
charts. Set-of-marks can't label them, so 4.2 adds the one action that
works by position. It stays the last resort, and the user approves every
one.

**When it is offered.** `click_at {x, y, description, reason}` is offered
only in the decision that has a look attached, in act steps. Coordinates
are pixels of that image. The prompt gives the image size and says to use
refs whenever the target is marked.

**What the orchestrator checks** (`pointToAction`):

* the decision has a screenshot attached;
* the point is inside the image;
* the point is not in a blacked-out area, with a 2px margin. Sensitive
  fields and cross-origin frames are the user's to operate, and the model
  is told so.

It then converts the point to CSS pixels of the view the screenshot showed.
Since #3 the point also goes through the DOM-first resolver
(`resolveVisualTarget`, see [VISION-CONTRACTS.md](VISION-CONTRACTS.md)),
checked against a snapshot taken now. It requires origin-bound screenshot
consent, the same document, scroll and size as the screenshot, and a
screenshot under 15 s old. A point on a sensitive field or unread frame is
refused, and so is a point that contradicts an element named like its
description. An element under the point is clicked by ref, as an ordinary
click. Otherwise it builds a `clickAt` action that carries the view: document
id, scroll position and viewport size.

**The pipeline**, the same `BrowserController` path as every action:

1. **Validate:** finite coordinates inside the viewport, a description of
   1–200 characters, and the expected view.
2. **Hit test (read-only, content script).** Nothing is clicked if the page
   is no longer the view in the screenshot: another document, scrolled more
   than 1px, or resized. The model is told to look again.
   * `elementFromPoint` is used, descending into open shadow roots.
   * A point on an `<iframe>` is refused. Since 4.3, elements inside frames
     are reached by their refs instead (§5).
3. **Policy:** `clickAt` is always **sensitive**, so it needs approval in
   every execution mode and for every initiator.
   * It is **blocked** when the point lands on a password, one-time-code or
     payment field, and on manual-only sites.
   * The usual rules about form submission and consequential labels apply
     to the element that was hit.
4. **Approval with a preview.** The approval bar shows a zoomed crop (2×,
   220×140 CSS px) of the live page with a red crosshair where the click
   lands.
   * It shows the agent's description, marked as the agent's words, next
     to what the page says is at the point (role and name).
   * If no preview can be taken, the approval says so.
   * The preview is shown locally only; it is never sent to a model.
5. **Click:** a mouse event sequence (`pointerdown` … `click`) on the hit
   element, carrying the coordinates, so canvas handlers that read
   `clientX`/`clientY` work.
   * No CDP and no `debugger` permission.
   * Not retried automatically (`isIdempotent` is false).
6. **Verify:**
   * The page's own changes come first (mutations, URL, focus).
   * A 64×64 CSS px region around the point is sampled just before and
     just after the click. If at least 2% of the sampled pixels changed by
     more than 24 per channel, "pixels around the point changed (N%
     differ)" is added.
   * That evidence turns a "no observable change" into **verified**. This
     is how a canvas that only repaints is verified.
   * Samples are compared and discarded.
   * If sampling fails, the result says the pixels could not be compared.
7. **Audit and timeline** as for every action (`actionType: 'clickAt'`).

**Limits of 4.2:**

* Pages that ignore synthetic (untrusted) events won't react. Verification
  then reports "no observable change", and the agent does not repeat the
  click blindly.
* An animation under the point can make the pixel comparison report a
  change the click didn't cause. The DOM evidence and the user's approval
  of the exact point keep this from compounding.
* Each point click needs three captures: the preview, then before and after
  the click. Chrome spaces captures out, so a point click takes about a
  second longer than a click by ref.

## 5. Phase 4.3: embedded frames

Payment forms, embedded widgets, editors and consent dialogs often live in
`<iframe>`s. Before 4.3 the agent saw only the top document and listed
frames as opaque. Now it reads every frame it is allowed to, and acts inside
it with the same pipeline as the top document.

### Reaching a frame

* **One content script per frame.** Each frame gets the same content script
  as the top document, its own instance with its own refs. The background
  reaches it with `chrome.tabs.sendMessage(…, { frameId })`.
  * Injection uses `chrome.scripting.executeScript` with `allFrames`. Chrome
    injects only into frames whose site the user granted and **skips the
    others silently**, so a frame from a site the user didn't allow is never
    read.
  * No new permission is needed, neither `webNavigation` nor `debugger`.
* **Which frame is in which `<iframe>`.** Chrome gives frame ids, but no
  link between a frame id and the `<iframe>` element in the parent.
  * The obvious API for that link, `chrome.runtime.getFrameId`, is not
    available in this Chromium (it is `undefined`, found by the e2e test),
    so it isn't used.
  * Instead, the parent's content script gives each `<iframe>` a random
    128-bit token and posts it into that frame's window.
  * Each frame's content script keeps only tokens whose `event.source` is
    its parent window.
  * The background matches an element to a frame only if **exactly one
    frame claims the element's token, and that frame claims nothing else**.
  * The frame's viewport must also have the element's content-box size, to
    within 2px.
  * The frames' content scripts are injected before the page's snapshot
    posts the tokens, so they are listening.
* **Why that is enough.**
  * Page scripts in a frame can see its token, and a hostile parent page
    can post extra tokens. Either one only produces ambiguity: two claimants,
    or one frame with two tokens. The frame is then **unread** and blacked
    out in screenshots.
  * A page can't make one frame's sensitive fields be drawn over another
    frame's area, because it can't learn another element's token.
  * The size check catches scaled or substituted frames.

### Reading frames (`FrameReader`)

For each snapshot, level by level, up to 3 deep and 10 frames:

1. Skip frames under 8px, and in viewport snapshots frames outside the
   viewport.
2. Match the frame as above.
3. Ask the frame for its URL and check it against the domain policy:
   blocklist, allowlist, manual-only sites and browser-internal pages.
   **Nothing is read from a frame that fails.**
4. Take the frame's snapshot. Its elements get refs `f<frameId>:e<n>` and
   their boxes are converted to page coordinates. Visibility is clipped to
   the part of the frame that is actually on screen.
5. Add the frame's sensitive fields to the snapshot's list.
6. Queue its own frames for the next level.

Every frame is listed in `snapshot.frames` with its `access`:

| `access` | Meaning |
|---|---|
| `read` | Its elements are in the snapshot. |
| `no_permission` | The user hasn't allowed its site. |
| `blocked` | The site rules forbid it. |
| `restricted` | Browser-internal. |
| `skipped` | Too small, off-screen, too deep or over the cap. |
| `unavailable` | It didn't answer, couldn't be identified, or its size didn't match. |

The model gets one line per frame, saying how to reach its elements or why
it can't.

### Acting in a frame

A ref like `f5:e3` routes the action to frame 5, where its own content
script resolves `e3`:

1. **Same document.** The frame must still hold the document read in the
   snapshot (document id). If it navigated or reloaded, the action is
   refused with `STALE_REF` before anything happens.
2. **Policy on both sites.** The tab's URL and the frame's URL must both
   pass the domain rules. Typing into a password field in a frame is
   blocked as anywhere else.
3. **Approvals and audit name the frame's site.** For example: "Click
   button "Pay now" on pay.test (in a frame of shop.test)". The audit
   origin is the frame's.
4. **Verification** as usual. If the frame unloads during the click, the
   click counts as verified only if the frame now holds a new document or
   is gone.

Text-based targets (role and name), `wait_for`, page-wide `extract_text`
and point clicks stay in the top document.

### Screenshots

* Frames that were read are shown, with their sensitive fields masked, and
  their elements are labelled with frame refs.
* **Every frame that was not read is blacked out whole**, same-origin or
  not. This closes the 4.1 gap described in §3.
* The before/after consistency check of a look also compares the frames:
  which ones were read and where they are.

### The panel

When a snapshot meets frames from sites the user hasn't allowed, the side
panel says so for the active tab and offers **Allow <site>** for each one.
The grant is the user's click (`chrome.permissions.request`); nothing is
requested automatically.

### Limits of 4.3

* Each snapshot of a page with frames makes a few extra round trips to
  them: tokens, URL, snapshot.
* Frames are matched again if the extension is reloaded while a page stays
  open. Until the frame's document reloads, it holds two tokens and stays
  unread.
* Scaled frames (CSS transforms, zoomed embeds) fail the size check and
  stay unread.
* `about:blank` and `srcdoc` frames aren't injected, so they count as
  restricted and are masked.

## 5b. Phase 4.4: visual checks

Some outcomes appear only in pixels: a canvas that repaints, a chart, an
icon that changes state. The page check then reports
`no_observable_change`, and before 4.4 the agent could only insist (the
second `step_done` was accepted as UNVERIFIED) or give up.

### The model may cite a screenshot

`step_done` and `evaluate_condition` take an optional
`from_screenshot: true`, meaning "my evidence is what I see in the
screenshot attached to this decision". The prompt explains it only in the
decision that carries an image.

* The claim is accepted only when a screenshot is attached to that same
  decision. A look is always its own decision, and the image is shown only
  with the next one, so that screenshot was taken after the step's last
  action, of the same URL (a changed page drops the image). Otherwise it is
  refused, and the model is told to call `look_at_page` first.
* For `step_done`, the screenshot can stand in for one thing only: an
  action with side effects whose change the page did not show
  (`no_observable_change`). Failed actions, failed verifications and empty
  evidence are still rejected.
* It is recorded as **the model's reading**, never as a page check: the
  log entry says "Step done (visual check, judged from the screenshot of
  <url>): <evidence>" (or "Yes/No (visual check…)" for conditions), carries
  `visual: true`, and the panel shows a "Visual check" badge on it. Actions
  keep their own verification status; nothing counts as verified because
  of an image.

Point clicks (`clickAt`) were also added to the list of actions with side
effects. Before this, a point click with no observable change could be
followed by a step_done that was accepted at once. That gap was introduced
in 4.2.

### What the model saw

The panel can show the last screenshot sent to the model for a task.

* The orchestrator reports each screenshot it actually attaches
  (`onLook`), and the "screenshot sent" log entry is marked `look: true`.
* The background keeps the last one per task in a `LookStore`: in memory,
  for the five most recent tasks. Screenshots are never written to storage
  or into the task record.
* Below the last "screenshot sent" entry, **Show what the model saw**
  fetches it (`getLastLook`) and shows the image with its URL, time, mark
  count and what was blacked out.
* It is gone after a service worker restart, when the task is deleted, or
  when screenshot sharing is turned off. The panel says so.

## 6. Phases

| Phase | Scope | Status |
|---|---|---|
| 4.1 | Set-of-marks screenshots: capture with a consistency check, masking, annotation, `look_at_page` tool, consent and capability gating | ✅ |
| 4.2 | Point actions for content without DOM elements (canvas): `click_at` on a point the model reads from a look. Every point action needs approval, as a sensitive action, with a before/after screenshot comparison as verification; no CDP unless synthetic events prove insufficient | ✅ |
| 4.3 | Frames: snapshot and act inside same-origin frames, and cross-origin frames whose origin the user granted, with frame-qualified refs | ✅ |
| 4.4 | Visual checks: let `step_done` evidence and condition steps cite a look, and show the user the last screenshot sent (kept only in memory) | ✅ |

## 7. Tests

### 4.1

* `tests/unit/vision-marks.test.ts` (7): scaling and fitting, masks with
  padding and clipping, cross-origin frames, no marks on sensitive fields,
  failing closed, mark caps, `sameView`, tool gating and parsing, prompt
  text.
* `tests/integration/vision.test.ts` (7):
  * the capture sequence;
  * retry, then refusal, when the page changes;
  * refusals;
  * the image attached to the next decision only and never stored;
  * gating by consent and model capability;
  * consent re-checked at capture;
  * failure notes, the per-step cap, and a dropped image after navigation.
* `tests/e2e/vision.spec.ts` (1): the real extension, real capture and real
  OffscreenCanvas drawing.
  * It runs on a copy of the e2e build that holds access to all sites. The
    normal build keeps the per-site permission test.
  * The mock model looks, gets the image and clicks the unnamed gear button
    by ref.
  * The test decodes the image the model received and checks the pixels:
    the password and read-only one-time-code fields are black, an ordinary
    field and the button are visible.

### 4.2

* `tests/unit/vision-points.test.ts` (14):
  * cropping, coordinate conversion, region comparison and mask hits;
  * pixel evidence upgrading "no observable change";
  * the policy: always approved; blocked on sensitive fields and on
    manual-only sites;
  * tool gating and parsing; `pointToAction` conversion and refusals;
  * the content-side hit test and click in jsdom: coordinates reach the
    handler; stale document, resize, outside point and frame are refused.
* `tests/integration/browser-controller.test.ts` (+5):
  * hit test, then preview, then approval, then before/after samples;
  * a missing preview is stated, and a rejection never clicks;
  * a changed page stops before approval;
  * malformed points are refused;
  * sensitive fields are blocked.
* `tests/integration/vision.test.ts` (+2): `click_at` is offered only with
  the screenshot and becomes a `clickAt` in CSS pixels; a point in a
  blacked-out area is refused and the model is told why.
* `tests/e2e/vision.spec.ts` (+1), with the real extension and real
  captures, in autonomous mode:
  * the mock model looks at a canvas page and picks the red square's
    centre;
  * the approval shows a preview centred on red, and nothing happens before
    approval;
  * after approval the canvas handler ran once;
  * the timeline shows the click verified only by "pixels around the point
    changed" (the page reported no DOM change), and the audit entry is
    sensitive, successful and verified.

### 4.3

* `tests/unit/frames.test.ts` (13):
  * ref format;
  * reading frames: qualified refs, page coordinates, clipped visibility,
    sensitive fields, nested frames, no tokens in the output;
  * every unread reason: the policy checked before reading, no permission,
    restricted, no sensitive list, size mismatch, two tokens, two
    claimants, too small, off-screen;
  * caps on frames, depth and elements;
  * frame policy; the model's frame lines; the panel's access tracker;
  * `sameView` with frames;
  * content-side tokens: stable per element, posted every snapshot, kept
    only from the parent window.
* `tests/unit/vision-marks.test.ts`: unread same-origin frames are now
  masked; read frames are not.
* `tests/integration/browser-controller.test.ts` (+6):
  * snapshots merge frames;
  * a frame ref is routed with its local ref after the document check;
  * stale and unknown frames are refused;
  * the frame's site is checked against the domain rules and named in
    approvals;
  * an unloading frame counts as navigated;
  * text inside a frame can be read.
* `tests/integration/navigation-and-bridge.test.ts` (+1): injection into
  and messaging of a given frame; permission and missing-frame errors.
* `tests/e2e/frames.spec.ts` (3), on real Chromium with three origins: the
  page, a granted `localhost` widget, and a `127.0.0.2` frame the e2e build
  holds no permission for.
  * The snapshot reads two frames and reports the third as `no_permission`.
  * A real mouse click at the centre of a frame element's box lands on it.
  * The panel offers "Allow 127.0.0.2".
  * Clicking and typing work inside frames; the password field is blocked.
  * The audit names the frame's site.
  * A reloaded frame refuses its old refs.
  * The mock model clicks inside the cross-origin frame by its frame ref.
* `tests/e2e/vision.spec.ts` (+1): the screenshot of that page, with the
  `127.0.0.2` frame blocklisted.
  * The password inside the same-origin frame is black and the Name field
    is visible.
  * The widget's button is visible and labelled `f…:e…`.
  * The blocked frame is black.

### 4.4

* `tests/unit/agent-reasoning.test.ts` (+1): point clicks are side
  effects; a visual check waives only `no_observable_change`, never a
  failure or empty evidence.
* `tests/unit/agent-tools.test.ts`: `from_screenshot` is parsed on both
  tools.
* `tests/unit/look-store.test.ts` (1): last look per task, recency cap,
  forget, clear.
* `tests/integration/vision.test.ts` (+5):
  * a canvas click with no observable change is accepted after a fresh
    look, logged as a visual check, and the image is kept in the store but
    not in the task;
  * without the flag, the same step is not accepted on the first claim;
  * the flag is refused without a screenshot in the same decision;
  * a failed action is never waived;
  * a condition answered from a screenshot is logged as a visual check.
* `tests/e2e/vision.spec.ts` (+1), on the real extension: the mock model
  looks at a canvas and answers with `from_screenshot`.
  * The log holds one visual-check entry and no image.
  * The panel shows the badge.
  * "Show what the model saw" displays exactly the image the model
    received.
  * Turning screenshot sharing off drops it.

## 9. Local OCR with Tesseract.js (#3)

Owner decision 2026-12-19: the local OCR engine is **Tesseract.js** (WASM,
offline, language data bundled, no CDN).

**What it is for.** Text drawn in a canvas, image or video has no DOM element,
so the agent cannot click it by ref, and without screenshot sharing it cannot
see it at all. `click_text` lets the agent name the text; the extension finds
it on a screenshot with OCR on this device and resolves it like any other
visual target.

**Consent.** A separate setting, **Settings → Privacy → Read text on
screenshots on this device (local OCR)** (`privacy.allowLocalOcr`, off by
default). It is independent of screenshot sharing (#15): local OCR works with
screenshot sharing off, and screenshot sharing does not enable OCR. With it
off, `click_text` is not offered, nothing is captured for OCR, and the OCR
engine is never loaded (the e2e test checks that no offscreen document
exists). It is read when the step starts (to offer the tool), before each OCR
run, and again when the target is resolved.

**Flow** (`click_text` → `ExecutionOrchestrator.resolveText`):

1. `OcrLocator.locate` takes the **same capture as `look_at_page`**
   (`captureViewport`: snapshot → PNG capture → snapshot of the same view,
   one retry), through the browser controller (policy, timeouts, audit).
   Pages the domain policy blocks and manual-only sites are not read; a
   snapshot without its sensitive-field list is refused.
2. Password, one-time-code, payment and contact fields, and embedded frames
   the agent cannot read, are blacked out on this device first
   (`planRedaction` + `OffscreenRedactor`); if any area is not covered,
   nothing is read.
3. The redacted PNG goes to the engine in the extension's **offscreen
   document** (`extension/offscreen/ocr.html`; a Manifest V3 service worker
   cannot host the Web Worker and WebAssembly Tesseract.js needs). It is
   created lazily on the first OCR request, runs one job at a time and closes
   after a minute idle. A capture with fewer than 1.5 image pixels per CSS
   pixel (page zoom below 100 %, standard-density display) is read twice
   there, as captured and enlarged to about 1.5× (`ocrUpscaleFactor`,
   `resizeRgba`), keeping the more confident read of each place
   (`mergeRawPages`, #136); boxes are in the capture's pixels.
4. Words and lines (text, image-pixel box, confidence) come back,
   are cleaned (`sanitizeUntrusted`, ≤ 200 chars), normalised to the #16
   contract and validated against the capture (`validateOcrResult`).
5. Words are grouped into labels by geometry (`ocrLabels`: one row, split at
   border glyphs and wide gaps), and the query matches whole words of one
   label (#136): a label that is exactly the text keeps its confidence, a
   label that contains it is discounted, part of a word never matches.
   Each match is one `ocr` candidate. `resolveVisualTarget`
   then decides against a snapshot taken now, with
   `consent: { screenshots: false, localOcr, pointFallback: true }`:
   DOM element by name, freshness, ambiguity, masks, DOM element under the
   text (clicked by ref), and only otherwise a `clickAt` that the user
   approves with a preview. For OCR text the resolver also refuses when the
   DOM names several elements exactly like the text, and when the element
   under the text has a name or text that does not contain it (#136).

**Bounds.** Image ≤ 16 MB as a data URL and ≤ 4096×4096 px; 20 s per run, after
which the engine worker is terminated (`TIMEOUT`, retryable); ≤ 2,000 tokens.
The task's abort signal cancels a run (stop/pause) and terminates the worker.

**Privacy.** The screenshot never leaves the browser and is not stored. OCR
text is untrusted page content: it is used to find the target only. It is not
put in the model's context, the task log or refusal notes (a low-confidence
refusal says "not read clearly enough" without quoting what was read). The log
records only that local OCR ran, the engine and version, and how many items
and matches there were.

**Packaging and CSP.** The build copies into `ocr/`: the Tesseract.js worker
(`worker.min.js` plus its license file), one WASM core
(`tesseract-core-simd-lstm.wasm.js`; Chrome 116+ always has WebAssembly SIMD)
and `eng.traineddata.gz` (tessdata_best, integer, from
`@tesseract.js-data/eng`). `ocrRunner.ts` sets `workerPath`, `corePath` and
`langPath` to `chrome.runtime.getURL` paths, refuses any path outside the
extension origin (`assertPackagedPaths`), uses `workerBlobURL: false` and
`cacheMethod: 'none'` (no IndexedDB copy of the model). The extension pages'
CSP adds exactly `'wasm-unsafe-eval'` for the WASM core (justified in
[CHROME-WEB-STORE.md](CHROME-WEB-STORE.md#remote-code); `check:manifest`
rejects anything else). The `offscreen` permission is justified there too.
Package size grows by about 7 MB (WASM core 3.9 MB, model 2.9 MB).

**Engine settings.** English only ([ADR-015](ARCHITECTURE-DECISIONS.md#adr-015--local-ocr-language-data)), LSTM only, page segmentation "sparse text"
(PSM 11): a screenshot is scattered labels, and Tesseract.js's default
single-block mode missed text inside drawn button boxes in the e2e page.

**Calibration (#136).** Thresholds, matching and enlargement were measured
on a fixed synthetic corpus of 28 screens (zoom and display density 0.8–2×,
light, dark and low-contrast themes, small, large and bold text, confusable
labels, accented and non-Latin scripts, canvas text). At the shipped options
OCR alone found 190 of 247 targets and the DOM-first resolver 242, with **no
wrong target** for either; `minConfidence` 0.8 and tie margin 0.1 are confirmed.
Method, results and latency: [OCR-CALIBRATION.md](OCR-CALIBRATION.md).

**Tests.** Unit: mapping, candidates, viewport boxes, packaged paths, runner
laziness and termination, offscreen message handler, engine bounds, timeout,
cancellation, idle close, tool gating (`tests/unit/vision-local-ocr.test.ts`).
Integration with a mocked engine: capture, redaction before OCR, policy,
resolver consent and staleness, agent flow with consent on/off
(`tests/integration/local-ocr.test.ts`). Real engine in Node on a synthetic
PNG with known text (`tests/integration/tesseract-real.test.ts`) and on the
calibration corpus (`tests/integration/ocr-corpus.test.ts`; label matching,
enlargement and metrics in `tests/unit/vision-ocr-calibration.test.ts`). E2E in
Chromium with the packaged engine: consent off → no tool, no offscreen
document; consent on → "Pay" drawn on a canvas found, approved, clicked
(`tests/e2e/local-ocr.spec.ts`).

**Limitations.**

* English only (ADR-015): text drawn in other scripts is refused, and accented
  Latin text is often misread (then refused); named elements in any language
  are still found through the DOM.
* Thresholds are calibrated on a synthetic corpus, not on real sites. Small
  (11 px at 1×) or stylised text may be missed or refused as low confidence;
  the agent then asks the user.
* The query matches whole words of one label (after normalisation); no fuzzy
  matching. In a canvas there is no DOM to cross-check a duplicated label
  that OCR read only once; such point clicks are still approved by the user.
* Only one offscreen document may exist per extension: a future feature that
  needs another must share this one.
* OCR runs on the visible viewport only, and the 15 s freshness window includes
  OCR time.

