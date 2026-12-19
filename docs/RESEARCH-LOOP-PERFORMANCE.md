# Research loop performance (#174, research-orchestration slice)

This page covers the research loop's own scheduling overhead: how quickly it notices a finished reply, and how one engine step scales with the number of running projects. Model inference, routing, diagnostics and the Apple Silicon runbook are covered by the rest of #174 ([performance](PERFORMANCE.md)).

**Every number here is synthetic.** It comes from a Linux container driving the engine against in-memory fake chat pages and a fake Drive, with modelled generation times. These are not live ChatGPT, Perplexity, Gemini or Apple Silicon measurements, and nothing here is a live certification.

## Benchmark

```bash
npm run bench:research
```

It runs [`tests/perf/research-latency.perf.test.ts`](../tests/perf/research-latency.perf.test.ts) with `vitest.perf.config.ts`. It is not part of `npm test`. `BENCH_OUT=<file>` writes the raw JSON. Runs are deterministic (seeded).

- **A. Reply-completion detection lag (fake clock).** One unlinked loop runs setup, 2 rounds of 2 researchers, and completion, with the shipped `DEFAULT_TIMING`. The engine is woken exactly when it asks (`schedule(ms)`), as the service worker's timer does. Modelled generation times are 20 s (coordinator), 60 s (Perplexity) and 90 s (Gemini), each ±20 %, over 12 seeded runs.
  - **Lag:** when the engine marks a turn `replied`, minus when the reply finished.
  - **Overhead:** project wall time minus the critical path of pure generation, that is, what a zero-latency orchestrator would take. It includes the Drive verification wait.
- **B. One tick across projects (real clock).** Each page inspection costs 25 ms of real time, a modelled content-script round trip. The benchmark measures the wall time of one `tick()` with 1, 4 and 8 projects that are all waiting for a reply.

Invariants are asserted, never timing thresholds:
- every reply is detected once, after it finished;
- there are no duplicate sends;
- every project completes;
- one tick inspects each running project once.

## Baseline (`main` @ `ec19776`)

| Measure | Value |
|---|---|
| Reply detection lag, all replies (n = 96) | mean 7.3 s, p50 7.2 s, p95 8.8 s, max 8.9 s |
| Coordinator replies / researcher replies | mean 7.2 s / 7.4 s |
| Project wall time (2 rounds) | p50 312.1 s, against an ideal of 259.9 s |
| Orchestration overhead per project | mean 52.5 s (about 20 % of the run) |
| Page inspections per reply | mean 19.5 |
| One tick, 1 / 4 / 8 projects (25 ms per inspection) | 25.5 / 102.1 / 204.5 ms, so linear: projects are stepped one after another |

Where the lag comes from:
- The engine inspects the page every `pollIntervalMs` (3 s).
- It accepts a reply only after seeing the same text on two of its own polls at least `replyQuietMs` (4 s) apart.
- The first poll after the reply finishes starts that window, and the window can only close on a later poll.
- The result is a lag between 6 and 9 s on every reply, several times per round.

Projects are stepped sequentially in `tick()`. A slow page or Drive check in one project delays every other project's step by the same amount.

## Planned changes

The changes come in the follow-up PR. Each will be measured with the same benchmark.

1. **Page-reported quiet time.** The content script already watches the chat page with a `MutationObserver` and reports `quietMs`, the time since the page last changed. When the page is not generating and has been quiet for `replyQuietMs`, the reply text has been unchanged for at least that long. The window can then start at `now − quietMs` instead of at the engine's next poll. The completion rule stays the same: a reply exists, nothing is generating, the text is unchanged for `replyQuietMs` and the page is quiet.
2. **Settle notification.** After a message is sent, the chat page tells the background when the reply has stopped (not generating, quiet for `replyQuietMs`). The engine then steps that project at once. A notification can only cause an earlier check. The engine still inspects the page and applies the full rule, so a page that sends a spurious notification gains nothing. Polling remains the fallback, and it is the only mechanism after a restart.
3. **Concurrent projects in `tick()`.** Each project already has its own lock. Leases, account-wide caps, the scheduler, usage-limit holds and approval gates still decide what may be sent.

None of these changes how or when a message is typed or sent. None changes the Start button, budgets or provider limits.
