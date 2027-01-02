# QA runtime checks

When Resource Timing exposes a fetch or XHR HTTP error, the audit records a redacted route and status for review. Several requests with the same retained route and status share one evidence entry. An optional lookup can return an HTTP error during a working journey, so this is a hypothesis about impact. Unavailable status and a successful response do not prove that the intended task completed. The check reads existing timing entries and captures no payload or headers.

The quick smoke check and Full UX audit use the runtime modules in `src/qa/runtime/` (#352). Browser evidence comes from synthetic local pages. A runtime sample is attributed to the exact address, including URL parameters and fragment, during its observation window.

A runtime check watches one open page for a short time and reports what plain page assertions miss: slow loading, layout shift, blocked main thread, failed files, blank or lost canvases, broken images, stalled video, missing captions, and movement that ignores reduced motion.

Every value is a **lab observation**: one tab, one machine, one time window. It is not field data and not a Core Web Vitals score.

Quick smoke checks and full UX audits include runtime evidence. Their saved settings accept `runtimeTargets` for explicitly named elements and `watchScriptErrors: true` for a bounded, opt-in listener. Errors captured by that listener belong to the post-navigation observation window. Page measurements appear with their sample context. The extension's own orchestration time stays separate. Missing resource timing or an unfinished image leaves the corresponding check unverified.

An example target is `{ "component": "product-scene", "selector": "#scene", "kind": "canvas", "webgl": true, "signal": { "attribute": "data-state", "ready": "ready", "failed": "failed" } }`. It must match one element of the top document. The runtime observer reads the declared signal and any available pixels from the displayed canvas.

```text
runRuntimeCheck ──▶ observePage (in the page) ──▶ PageCapture ──toSample──▶ RuntimeSample ──┬─ sampleObservations ─▶ RawObservation (#354)
                                                                                            └─ compareWithBudget ──▶ budgetObservation ──▶ RawObservation
```

| File | Contents |
|---|---|
| `contract.ts` | Declared parts, limits, sources, sample |
| `pageObserver.ts` | The functions that run in the page |
| `runCheck.ts` | Clearance, start, stop, interruption |
| `sample.ts` | Address and text redaction, one value per metric |
| `budgets.ts` | Repeated samples against an owner budget |
| `pictureTime.ts` | How long pictures take, over up to 3 loads, against a limit of the owner |
| `observations.ts` | The adapter to the findings model |

## Access and safety

- The observer is injected with `chrome.scripting` for one check. There is no new permission, no `debugger` or `webRequest`, and no request or response body is read.
- The caller clears the address with the site policy and the owner first and passes it as `clearedUrl`. The tab must show that address at the start and at the end, and the observer checks the origin again inside the page. Manual-only sites are refused.
- It runs in the extension's isolated world and in the top document only.
- It never asks a page's canvas for a drawing context. On a canvas without one, that would create it and break the page's own later call.
- One check per tab at a time, 0.5 to 30 seconds. At most 200 entries per source, 200 images, 10 videos and 30 declared parts. What is not kept is counted in `dropped`, and a value that may be too low because of it never passes a budget.
- Everything is disconnected at the end of the window, on cancel, on an error and when the page is left. A check that was cut short gives no sample.
- Addresses become a kind and a route template (`image /product/:id`). Page text goes through the redaction of [QA findings](QA-FINDINGS.md).
- Time spent by the extension is returned separately (`agent`) and is never part of the sample.

## What is collected

Checked in Chromium 158 from the isolated world:

| Source | Seen there | Covers |
|---|---|---|
| Largest content paint, layout shift, long tasks, long animation frames, interactions, files | Yes, with element or script | From the start of the page, as far as the browser kept it |
| Failed images, scripts, styles, tracks (`error` events) | Yes | From the start of the check |
| WebGL context lost and restored | Yes | From the start of the check. An earlier loss is not seen |
| Font, image, video, track and CSS animation state | Yes | At the end of the check; video also during it |
| Uncaught script errors and unhandled rejections | **No** | Reported as unsupported |

`watchPageErrors: true` is the one opt-in for the page's own world. It adds listeners for uncaught errors there for the time of the check. The page can see and imitate what it reports, so treat it as untrusted. Errors before the check started are not seen.

A source the browser lacks is listed as unsupported in the sample, and a metric without a value is listed with the reason. A page in the background gives no timing values.

Not covered: frames, shadow DOM for undeclared parts, and movement drawn by scripts.

## Declared parts

The caller lists the parts that matter: a stable name, a selector that matches one element, and what is expected of it (`playing`, `captions`, `stillWithReducedMotion`, `webgl`, a site signal). Expectations are not guessed. Undeclared images, videos and lost WebGL contexts are still reported, under `undeclared-images`, `undeclared-videos` and `undeclared-canvases`.

| Rule | Definite failure | Not enough for a failure |
|---|---|---|
| `canvas-draws` | The site's own signal, or a visual check by the owner | One colour or no size: hypothesis. Unreadable pixels, or one colour in WebGL: untested |
| `component-ready` | The site's own signal | No signal: untested |
| `webgl-context-recovers` | Lost, and not restored for at least 1 s | Lost just before the end: untested |
| `image-loads` | Finished loading with no picture | Still loading: untested |
| `font-loads` | The browser reports a font error | Still loading: untested |
| `video-plays` | A media error, or no data for 2 s while it should play | Has data but is paused: hypothesis (automatic playback rules) |
| `captions-available` | No captions or subtitles track, or its file failed | |
| `stays-still` | Animations or video still running at the end, with reduced motion on | Reduced motion off, or a canvas: untested |
| `files-load` | A script, style, background image or similar failed | Requests made by scripts are left out: a 404 can be intended. So is the `/favicon.ico` that the browser asks for by itself |
| `no-uncaught-errors` | An uncaught error (opt-in) | |

Checks that passed are returned too, with the same wording, so a later failure shows as intermittent. The extension cannot switch on reduced motion; the browser or the test has to.

An owner's visual check (`OwnerVisualCheck`) replaces the automatic result for that part. The caller is responsible for having asked the owner.

## Budgets

The owner sets a limit per metric and load profile: `cold`, `warm` or `slow-network`. There are no default limits.

- The median of at least 5 samples is compared with the limit. If the middle half of the samples lies on both sides of it, the result is inconclusive.
- Samples from different builds, pages, window sizes or load set-ups are not mixed.
- The result names the slowest measured step of the largest content paint, and likely contributors: `medium` confidence when they took part in at least two thirds of the samples, otherwise `low`. It never states a cause.

**The extension cannot clear the cache or slow the network.** The caller arranges the profile and describes it in `profile.how`. In the tests, `slow-network` is a fixed delay per file in the synthetic server, not a throttled connection.

## Time of pictures

Rule `image-in-time`, one result per page. Used by [Run a check](RUN-PANEL.md) when the owner sets a limit; there is no default.

- **Measured:** the time from the request of an `<img>` picture to its end, as the browser reports it. A picture that was asked for and is still missing counts by the time it was waited for.
- **Repeated:** a page with a picture over the limit is loaded again with `chrome.tabs.reload({ bypassCache: true })`. Over the limit in 2 loads: failed. Once over and twice within: passed. A picture from the browser's own store shows no time, so it is loaded again too.
- **Untested:** the page was in the background, or the picture could not be timed often enough.
- **Left out:** pictures up to 2 pixels wide, which only count visits; broken ones, which `image-loads` reports; CSS backgrounds; pictures not asked for because they are below the visible part.
- Chrome hides the size of pictures from another site. A stored one of those looks like a quick one, so a slow one can be missed.
- Pictures whose addresses differ only in an identifier share a name, and the slowest of them counts.

It is a measurement on one computer and one network, not what visitors experience.

## Tests

`tests/e2e/qa-fieldwork-evidence.spec.ts` uses a local workshop site with seeded and working builds at desktop, tablet and phone widths. It checks the layout, native link destination, request status and uncaught script error using the production checkers. It also checks that an expected optional HTTP error stays out of confirmed asset failures. The labeled cells cover only those observations. A separate trusted-key check verifies that the fallback opens the intended menu without activating another control, and that a disappearing dialog does not earn a focus-containment pass.

- `tests/e2e/qa-runtime.spec.ts`: one synthetic page (`tests/fixtures/qa-runtime/gallery.html`) in real Chromium. Without a fault it must give no finding of any kind; each fault changes one thing and must give exactly the expected finding. The spec bundles the modules like the extension and runs them in its page.
- `tests/unit/qa-runtime-*.test.ts`: limits, disconnecting, refusals, redaction, aggregation, budgets.
- `tests/unit/qa-picture-time.test.ts` and `tests/e2e/qa-picture-time.spec.ts`: the time of pictures, stored ones and one slow load included.

## Measured

`npm run bench:qa-runtime`: a fixed workload (200 rows added with a forced layout each, 20 images) on a synthetic local page, observer off and on in alternating order, 40 pairs, Chromium 158, Intel Xeon 2.80 GHz (4 vCPUs, shared Linux container).

| | p50 | p95 |
|---|---|---|
| Workload, observer off | 168.8 ms | 416.7 ms |
| Workload, observer on | 178.1 ms | 451.1 ms |
| Difference per pair | −0.4 ms | 95.2 ms |
| Starting the observer, in the page | 0.3 ms | 0.6 ms |
| Reading states after the window | 0.8 ms | 1.1 ms |

The machine's own variation is much larger than any difference, so this shows no clear cost and does not prove that there is none. Reading canvas pixels was not part of this workload.

## Depends on

The shared contracts (#337), project profiles (#344), and journeys (#349) are not merged. `RunContext` in `observations.ts` holds what they will supply; that file is the one to change when they land.
