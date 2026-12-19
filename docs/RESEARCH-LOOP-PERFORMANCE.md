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

## Baseline (`main` @ `ec19776`, before the changes)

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

## Changes (#174, R2 and R3)

1. **Page-reported quiet time.** The content script watches the chat page with a `MutationObserver` and reports `quietMs`, the time since the page last changed. Quiet time now counts only from when the page is first watched, never from before (`ChatPage.watch`). When the page is not generating and the reply text is either seen for the first time or unchanged since the last step, the quiet window starts at the page's last change (`quietSince`), not at the engine's step. A text that changed since the last step still starts its window at that step, whatever the page reports.
   - The completion rule is unchanged: a new reply, nothing generating, the same text for `replyQuietMs`, and the page quiet.
   - The same rule applies in the engine (`ResearchLoopEngine`) and in the adapters' `completion` (`orchestration/adapters/common.ts`).
2. **Settle notification.** While the loop waits for a reply, it reads the page with `settleMs = replyQuietMs`. The page then reports once, as `CHAT_SETTLED_MESSAGE`, when nothing is generating (no Stop button) and the page has been quiet that long. A report lapses after 30 minutes and is re-armed by the next read.
   - The background (`settleWake.ts`) accepts the message only from this extension's content script in a tab's top frame. It then steps the loop, at most once a second.
   - The message carries no data and decides nothing: the engine still reads the page and applies the full rule. A page that sends a spurious report only gets an early read.
   - Polling remains the fallback, and it is the only mechanism after a worker restart.
3. **Concurrent projects in `tick()`.** Each project already has its own lock. Leases, the compare-and-set scheduler state, account-wide caps, budgets, usage-limit holds and approval gates still decide what may be sent. Researcher turns within a wave were already concurrent.

None of these changes how or when a message is typed or sent. None changes the Start button, budgets or provider limits.

## Before and after (synthetic)

These were measured with the same benchmark on the same machine. "Poll" means the engine is woken only by its own timer, which is also the fallback when no notification arrives. "Event" adds the settle notification with a modelled 50 ms message delay.

| Measure | Baseline (`ec19776`) | After, poll | After, event |
|---|---|---|---|
| Reply detection lag, mean (n = 96) | 7.3 s | 5.5 s | 4.1 s |
| Reply detection lag, p95 | 8.8 s | 6.8 s | 4.1 s |
| Project wall time, mean (2 rounds) | 312.1 s | 301.9 s | 293.3 s |
| Orchestration overhead per project, mean | 52.5 s | 42.3 s | 33.7 s (−36 %) |
| One tick, 1 / 4 / 8 projects | 25.5 / 102.1 / 204.5 ms | 25.6 / 26.0 / 26.0 ms | (same) |

- **Detection floor.** The event mode's lag equals `replyQuietMs` (4 s): the loop now notices a reply as soon as the rule allows.
- **Lowering it further.** That would mean shortening the completion window. This is a reliability trade-off for the owner: providers pause mid-reply. It is not changed here.
- **Remaining overhead.** Most of it is the Drive verification wait (`verifyIntervalMs`, 20 s, doubling). It is a separate follow-up, because Drive checks spend Google API quota.

Live numbers depend on the providers' real pages and must come from an owner-run session. These synthetic results are not a live certification.
