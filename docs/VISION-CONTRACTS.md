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
| `ocrCandidates(result, query)` | Exact normalised match keeps the engine's confidence; a containing match is weighted 0.85. |

`OcrProvider` now declares its `engine` and returns `unknown`, so every result passes `validateOcrResult` before use. `OcrWord` is deprecated.

Limitations: no OCR engine is bundled or wired to the agent; thresholds are defaults, not calibrated against a real engine; coordinates still need the #17 freshness and scaling checks before any click (enforced by `resolveVisualTarget` below).

## DOM-first visual target resolution (#3)

Source: [visualTarget.ts](../src/vision/visualTarget.ts). Tests: [vision-visual-target](../tests/unit/vision-visual-target.test.ts) (23).

`resolveVisualTarget(request)` is the single entry point that turns candidates read from a screenshot (OCR, vision model, set-of-marks) into something the agent may act on. It returns a DOM `ref`, a `clickAt` action (last resort), or a refusal with a typed reason. Checks run in this order and each one fails closed:

| Step | Rule | Refusal (`reason` → error code) |
|---|---|---|
| 1. DOM by name | A single visible, enabled, non-sensitive element whose accessible name (or text, when unnamed) equals the query is used by ref (`basis: 'dom_text'`). No screenshot is read, so no screenshot consent is needed. | — |
| 2. Consent | Anything else reads the screenshot and needs `consent.screenshots` (the caller passes `settings.privacy.allowExternalModelScreenshots`, read at resolution time). A tie between DOM elements is not broken by a screenshot without consent. | `consent_denied` → `CONSENT_REQUIRED` |
| 3. Capture and freshness | The candidates' `CaptureIdentity` must be the frame's capture (tab, URL, document, image size, capture time). The frame must pass `checkFreshness` against a viewport snapshot taken now (document, URL, size, scroll, zoom, age ≤ 15 s). | `capture_mismatch` / `stale_capture` → `STALE_REF` (retryable after a new screenshot) |
| 4. Selection | `selectVisualTarget`: nothing, low confidence (< 0.8) and near ties elsewhere on screen refuse. | `no_match`, `low_confidence` → `TARGET_NOT_FOUND`; `ambiguous` → `AMBIGUOUS_TARGET` |
| 5. Masks | The target centre is mapped through the frame's single scale factor to viewport CSS px. A centre within 4 px of a sensitive field or an unread frame (the areas screenshots black out) refuses; a snapshot without its `sensitive` list refuses. | `masked` → `POLICY_BLOCKED` |
| 6. DOM by position | The innermost visible element under the centre is used by ref (`basis: 'dom_at_target'`). Elements that overlap without nesting, a ref-tagged candidate whose element moved, or a hit that is none of several same-named elements refuse. A disabled or sensitive element refuses instead of being clicked around. | `ambiguous`, `stale_capture`, `not_interactable`, `masked` |
| 7. Point | Only when no element is under the target and the caller set `consent.pointFallback`: a `clickAt` in CSS px with the frame's view as `expect`. It still goes through the content-side hit test, the policy (always sensitive), the approval preview and pixel verification (VISION.md §4). | `no_dom_element` → `TARGET_NOT_FOUND` |

`visualRefusalError` converts a refusal into an `AgentError`. Nothing in this module captures, clicks or calls a model.

Limitations: not yet called by the orchestrator (the agent's `click_at` still uses `pointToAction` on the attached look); the name match is exact after normalisation, with no fuzzy matching; the consent input is the existing external-screenshot setting, and a separate local-only OCR consent belongs to the screenshot consent boundary (#15).
