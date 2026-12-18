# Vision contracts (M4)

Contracts for screenshots, OCR and visual targets that later vision features must use. They are pure, unit-tested functions: nothing here captures, sends or recognises images on its own. Parent: #3. Related: screenshot freshness and coordinate scaling (#17, branch `claude/laughing-bardeen-uhc55x`, not merged at the time of writing) and set-of-marks screenshots (branch `claude/gracious-ride-2htbhc`).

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

Limitations: no OCR engine is bundled or wired to the agent; thresholds are defaults, not calibrated against a real engine; coordinates still need the #17 freshness and scaling checks before any click.
