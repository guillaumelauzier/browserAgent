# Browser agent benchmark on synthetic websites (#540)

`tests/e2e/agent-benchmark.spec.ts` with the pages in `tests/e2e/agent-benchmark/scenarios.ts`. It runs with the
other browser tests in CI.

Every scenario is one small page in one difficult state: a dashboard that updates by itself, web components, equal
buttons on product cards, slow results, forms that take a value back, routes and redirects, and pages that mislead.
Each action goes through the real extension: panel, background, policy, content script. No model takes part, so the
result is about the browser layer, and it is the same on every run.

**The page is the referee.** Its own handlers record what really happened. The extension's claim is compared with that
record:

| Verdict | Meaning |
|---|---|
| right | The claim and the record agree, and the right thing happened |
| false success | "Verified", but the page shows no such result, or the action should have been refused |
| wrong effect | The page recorded something that should not have happened |
| missed | Possible for a person, not done |
| not proven | Done, but not reported as verified |
| bad report | Done, but the result leaves out something the owner has to know |

A scenario wants one of three things: `done` (happen once, and be proven), `refuse` (not happen) or `unproven` (the
action may run, and the result must not say "verified").

## Running it

```bash
npm run build:e2e
npx playwright test --trace off tests/e2e/agent-benchmark.spec.ts
```

`BIA_AGENT_BENCH_OUT=results.jsonl` also writes one line of JSON for each scenario, with its time.

## Known gaps

A scenario with a `gap` line is one the extension does not handle yet; the line says why. The test fails when another
scenario goes wrong, and also when a gap is closed, so the list cannot become outdated.

## Results

Chromium in a cloud container, 2027-01-02. Synthetic pages: this says nothing about a live site.

| State | Right | False success | Wrong effect | Missed | Bad report |
|---|---|---|---|---|---|
| `main` `1d35ba40`, before any fix | 32 of 58 | 8 | 7 | 9 | 2 |
| Only usable controls, lasting results | 47 of 58 | 3 | 0 | 7 | 1 |
| Web components, equal controls, inner lists | 55 of 59 | 3 | 0 | 0 | 1 |

## Limits

- Written by the same author as the fixes, with the code in view. It finds regressions and proves the named gaps; it
  does not estimate how often the agent succeeds on unknown websites.
- No model: choosing the right step is measured elsewhere ([benchmarks](BENCHMARKS.md)). The selection scenarios ask
  whether the page reading holds what a choice needs, and whether an ambiguous target is refused.
- Related: frames ([frames.spec.ts](../tests/e2e/frames.spec.ts)), human verification
  ([HUMAN-VERIFICATION.md](HUMAN-VERIFICATION.md)), screenshots and OCR ([VISION.md](VISION.md)).
