# Performance regression matrix

This matrix covers the telemetry in #174 and #245. The fixtures exercise the existing deterministic routes and the model-backed recovery path through the orchestrator, browser controller, approval manager and OpenAI-compatible provider. Page content, storage and model responses come from local test doubles.

## Reproduce

```sh
npm ci
npx vitest run -c vitest.perf.config.ts --silent=false \
  tests/perf/telemetry-consistency.perf.test.ts \
  tests/perf/performance-matrix.perf.test.ts
```

CI runs the same command. Each of the five scenarios runs in supervised and autonomous mode. Each pair uses fresh page state and a newly constructed controller and provider for the cold sample. The warm sample reuses the controller, provider and orchestrator with the same page state restored. Five pairs per scenario and mode give 100 tasks across 20 cells. Node and the test runner are already active at the start of every sample.

The fixture inserts a 20 ms approval delay wherever it expects a prompt. Supervised rows wait for plan approval. The compound row uses the approve-changes policy in both modes and waits for action approval. The recovery row returns one HTTP 503 for the summary stream, requests 40 ms of backoff and waits 12 ms before the first SSE chunk after resending. The fixture explicitly reports 0 of 120 cached prompt tokens on cold runs and 60 of 120 on warm runs. That exercises cache reporting, with no actual model cache or inferred speedup.

## Measured results

Node v22.24.0, Linux x64 cloud workspace. Times are milliseconds. Wall and browser columns show median / p95. Plan and action wait columns show medians. With five samples per cell, the nearest-rank p95 is the largest observed value.

| Mode | Scenario | Cold wall | Warm wall | Cold browser | Warm browser | Cold plan / action wait | Warm plan / action wait |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Supervised | Read | 22.91 / 43.78 | 22.33 / 26.21 | 0 / 1 | 0 / 0 | 20 / 0 | 20 / 0 |
| Supervised | Write | 28.29 / 42.93 | 27.23 / 29.32 | 5 / 5 | 4 / 5 | 20 / 0 | 20 / 0 |
| Supervised | Compound | 52.05 / 94.23 | 50.62 / 87.43 | 5 / 41 | 5 / 37 | 21 / 20 | 21 / 20 |
| Supervised | Negative assertion | 23.03 / 31.82 | 22.56 / 24.15 | 0 / 0 | 0 / 0 | 20 / 0 | 21 / 0 |
| Supervised | Recovery | 109.72 / 186.20 | 107.36 / 115.01 | 17 / 20 | 18 / 20 | 21 / 0 | 21 / 0 |
| Autonomous | Read | 1.41 / 2.05 | 1.51 / 1.83 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Autonomous | Write | 6.11 / 6.53 | 5.83 / 6.33 | 4 / 5 | 4 / 5 | 0 / 0 | 0 / 0 |
| Autonomous | Compound | 27.14 / 28.48 | 27.21 / 27.85 | 4 / 5 | 5 / 5 | 0 / 20 | 0 / 20 |
| Autonomous | Negative assertion | 1.14 / 3.39 | 1.21 / 18.57 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Autonomous | Recovery | 84.69 / 92.70 | 84.23 / 88.38 | 18 / 19 | 17 / 19 | 0 / 0 | 0 / 0 |

| Scenario | Reported route | Recorded actions | Verified / unverified / failed | Model requests / HTTP sends |
| --- | --- | ---: | ---: | ---: |
| Read headings | Deterministic read | 1 | 0 / 0 / 0 | 0 / 0 |
| Type and verify the field value | Compiled routine | 1 | 1 / 0 / 0 | 0 / 0 |
| Click, wait for the result and count | Compiled routine | 1 | 1 / 0 / 0 | 0 / 0 |
| Assert three buttons when two are visible | Native read | 1 | 1 / 0 / 0 | 0 / 0 |
| Recover after no effect, failed verification and failed dispatch | Configured model | 4 | 1 / 1 / 2 | 7 / 8 |

The negative assertion returned `assertion_failed` in both modes. The one verified result is the page read and evaluation. The write and compound rows each performed exactly one mutation. The recovery row finished after a verified click and reported one provider resend. Its median TTFT was 54 ms cold and 53 ms warm under supervision, and 53 ms in both autonomous cells. The matrix prints per-cell active time, model time, route and retry totals, TTFT and cache data as JSON. The separate telemetry suite exercises overlapping and failed requests, and reasoning-budget and correction retries with a virtual clock. The integration suite covers aborted requests.

## Regressions and limits

- On base `1a2f8121f429`, the autonomous write and compound rows displayed “deterministic read” despite mutating the page. The baseline compound sample reported 72 ms of browser time, including an independently observed 20.51 ms approval wait. With the split, the autonomous compound medians were 25 ms inclusive dispatch, 20 ms action approval and 4–5 ms browser handling. The two timings use separate runs, so the measured split and the browser trace establish the attribution error.
- The previous provider reported 17 ms supervised and 16 ms autonomous TTFT on the recovery sample. The fixture measured 56.73 ms and 57.30 ms from the original sends. The first 503 had reset the stored TTFT clock. The final timing includes the 503 and backoff across both supported streaming transports. Ollama's first native-to-compatible fallback also counts as an additional send. The remembered compatible route sends directly on later requests.
- The matrix fails on an extra action, incorrect outcome or count, unexpected model request, incorrect cache numerator or denominator, or out-of-budget wall time. Each deterministic sample must finish under 500 ms and each recovery sample under 1,000 ms. Reported wall time must match the task's lifetime and fit inside the measured time from task submission through the final status read. Plan approval must cover the observed wait and fit between runs. Action approval must agree with the approval event timestamps within 8 ms and TTFT with the first chunk trace within 12 ms. Browser time must equal the sum of recorded controller action durations with action approvals removed.
- The measurements use real elapsed time on synthetic services. Chrome E2E exercises the extension on separate local fixtures. Hardware startup, real model cache behavior and the original owner's live timings still require an owner rerun.
