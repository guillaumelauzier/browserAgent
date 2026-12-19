# Research loop performance (#174, research-orchestration slice)

This page covers the research loop's own scheduling overhead: how quickly it notices a finished reply, and how one engine step scales with the number of running projects. The [multi-project programme](#multi-project-programme-benchmark-durability-and-design-note) section adds the 1–16 project simulation, engine-level runs, MV3 durability tests and the design note. Model inference, routing, diagnostics and the Apple Silicon runbook are covered by the rest of #174 ([performance](PERFORMANCE.md)).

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

## Multi-project programme: benchmark, durability and design note

This part covers many projects running at once. It records:
- a seeded simulation of the owner's settings;
- engine-level measurements over the existing v2 pool path;
- MV3 worker-termination tests at every step boundary of a wave;
- a research-backed design note;
- the defects these runs found.

> **All numbers below are SYNTHETIC.** They were measured in a Linux container (4 vCPU, shared with other jobs), with seeded models of provider timing and in-memory fakes. They are not live ChatGPT, Perplexity, Gemini or Google measurements. They are not Apple Silicon numbers, and they certify nothing. Capacity shown here is **not** permission to exceed any provider's limits.

### What runs where

| Part | File | Command | In `npm test`? |
|---|---|---|---|
| C. Discrete-event simulation (no engine) | [`tests/perf/research-multiproject.perf.test.ts`](../tests/perf/research-multiproject.perf.test.ts) | `npm run bench:research` (`BENCH_OUT_MULTI=<file>` writes JSON) | no |
| D. Engine-level, 1/4/8/16 projects | same file | `npm run bench:research` | no |
| MV3 termination at every step boundary; fencing; stalled zombie | [`tests/integration/research-loop-mv3-durability.test.ts`](../tests/integration/research-loop-mv3-durability.test.ts) | `npm test` | yes |
| Dispatch and monitoring reach no model client (runtime import graph) | [`tests/unit/research-dispatch-no-model.test.ts`](../tests/unit/research-dispatch-no-model.test.ts) | `npm test` | yes |
| Port instrumentation (call counts, worker kill) | [`tests/integration/portProbe.ts`](../tests/integration/portProbe.ts) | — | helper |

`npm run bench:research` now runs both `research-latency` (parts A and B above) and `research-multiproject` (parts C and D).

### C. Simulation model

The model follows the owner's settings:
- **Projects.** Each project has 1 ChatGPT coordinator, N Perplexity and N Gemini researchers. N is 4 by default, and 10 in the "pools" rows.
- **Shared provider cap.** One cap per provider is shared across projects: 8 + 8 by default, with 4 and 16 compared. Work over the cap queues.
- **Active projects.** At most 3 projects are active by default, compared with unlimited. The others queue.
- **Dispatch.** Inside a project, dispatch is sequential and verified: one prompt is typed, sent and confirmed at a time. Generation then runs concurrently.
- **Fair scheduling.** Projects are served round-robin, least recently served first, as `planDispatch` in `scheduler.ts` does.
- **Modelled times.** Generation is 20 / 60 / 90 s ±20 % (coordinator, Perplexity, Gemini), the same model as part A. One verified dispatch takes 1.2–2.0 s. Detection uses the shipped `DEFAULT_TIMING`: a 4 s quiet window and a 3 s poll.
- **Drive.** A document appears 0–25 s after its reply finishes. Verification checks it again after 20 s, then doubling, up to 5 minutes.
- **Runs.** Each row is 3 waves per project, averaged over 5 seeds.

The two other owner settings are **modelled as parameters only**:
- The dispatch modes (`sequential`, `prefetch`, `rolling`) are being built on a separate branch. They are not merged, and this code does not use them. The engine-level benchmark of these modes follows once that PR merges.
- The cap and max-active-projects settings are also on a separate branch. They are modelled here, not read from the extension.

Invariants are asserted on every run, never timing thresholds:
- every prompt is dispatched once and verified;
- no provider ever runs above its cap;
- active projects never exceed the limit;
- the dispatches of one project never overlap;
- the gates hold in every mode:
  - `sequential` and `prefetch`: no prompt of wave w+1 goes out before all of wave w is verified;
  - `rolling`: a researcher's next prompt goes out only after its own delivery is verified;
- every project completes.

### C. Results (synthetic)

Columns:
- **wave:** time between consecutive wave completions of one project (from admission for the first wave), p50/p95.
- **queue:** prompt ready to dispatch start, p50/p95.
- **dispatch:** one verified send, p50/p95.
- **util:** share of an active researcher's time spent generating.
- **Jain:** Jain's index over per-project throughput.
- **cap sat:** share of time a provider sat at its cap, Perplexity/Gemini.
- **insp/min/tab:** page reads per minute per tab that is waiting for a reply.
- **list/wave:** Drive folder listings per wave in a listing-based delivery check (the exact-mode design). The v2 path on main checks the reported file instead (part D).
- **model:** local model calls (0 by construction in the simulation; asserted at runtime in part D and statically in the unit test).

**Projects at the owner defaults** (4 + 4, cap 8 + 8, 3 active, sequential, event wake):

| Projects | Tabs | Makespan | Wave p50/p95 | Queue p50/p95 | Dispatch p50/p95 | Util | Jain | Cap sat px/gm | Insp/min/tab | List/wave | Model |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 9 | 8.2 min | 167 / 170 s | 5.1 / 11.3 s | 1.5 / 1.9 s | 0.46 | 1.000 | 0 / 0 | 21.2 | 15.1 | 0 |
| 4 | 36 | 18.4 min | 176 / 273 s | 6.4 / 94.4 s | 1.6 / 2.0 s | 0.37 | 0.989 | 0.20 / 0.37 | 21.2 | 14.9 | 0 |
| 8 | 72 | 28.3 min | 175 / 257 s | 6.0 / 75.6 s | 1.6 / 2.0 s | 0.40 | 0.989 | 0.22 / 0.56 | 21.2 | 14.9 | 0 |
| 16 | 144 | 54.1 min | 178 / 246 s | 6.0 / 55.3 s | 1.6 / 2.0 s | 0.41 | 0.993 | 0.24 / 0.62 | 21.2 | 14.9 | 0 |

**Tab scales** (projects × 9 tabs, same defaults):

| Tabs | Projects | Makespan | Wave p50/p95 | Queue p95 | Jain | Cap sat px/gm |
|---|---|---|---|---|---|---|
| 9 | 1 | 8.2 min | 167 / 170 s | 11.3 s | 1.000 | 0 / 0 |
| 27 | 3 | 11.3 min | 214 / 273 s | 103.4 s | 0.994 | 0.30 / 0.54 |
| 54 | 6 | 20.6 min | 182 / 273 s | 84.8 s | 0.990 | 0.27 / 0.62 |
| 99 | 11 | 37.2 min | 177 / 257 s | 65.7 s | 0.992 | 0.24 / 0.62 |
| 144 | 16 | 54.1 min | 178 / 246 s | 55.3 s | 0.993 | 0.24 / 0.62 |

**Larger pools** (10 + 10 per project, 21 tabs each, cap 8 + 8, 3 active):

| Projects | Tabs | Makespan | Wave p50/p95 | Queue p50/p95 | Util | Jain | Cap sat px/gm | List/wave |
|---|---|---|---|---|---|---|---|---|
| 1 | 21 | 13.4 min | 267 / 283 s | 14.5 / 116 s | 0.28 | 1.000 | 0.27 / 0.38 | 38.5 |
| 4 | 84 | 34.8 min | 448 / 518 s | 87.8 / 309 s | 0.18 | 0.954 | 0.50 / 0.70 | 37.5 |
| 8 | 168 | 59.9 min | 427 / 503 s | 83.0 / 284 s | 0.18 | 0.979 | 0.57 / 0.89 | 37.5 |

**Max active projects 3 vs unlimited** (cap 8 + 8):

| Projects | Max active | Makespan | Wave p50/p95 | Queue p50/p95 | Util | Cap sat px/gm |
|---|---|---|---|---|---|---|
| 8 | 3 | 28.3 min | 175 / 257 s | 6.0 / 75.6 s | 0.40 | 0.22 / 0.56 |
| 8 | unlimited | 24.1 min | 432 / 527 s | 95.7 / 333 s | 0.17 | 0.58 / 0.90 |
| 16 | 3 | 54.1 min | 178 / 246 s | 6.0 / 55.3 s | 0.41 | 0.24 / 0.62 |
| 16 | unlimited | 46.6 min | 846 / 1 072 s | 247 / 766 s | 0.09 | 0.63 / 0.96 |

**Shared provider cap 4 / 8 / 16** (unlimited active projects, so the cap is the only limit):

| Projects | Cap | Makespan | Wave p50/p95 | Queue p95 | Cap sat px/gm |
|---|---|---|---|---|---|
| 4 | 4 | 24.1 min | 441 / 557 s | 342 s | 0.63 / 0.93 |
| 4 | 8 | 13.1 min | 240 / 290 s | 123 s | 0.46 / 0.73 |
| 4 | 16 | 8.8 min | 163 / 197 s | 11.3 s | 0.21 / 0.36 |
| 16 | 4 | 91.7 min | 1 672 / 2 084 s | 1 598 s | 0.72 / 0.98 |
| 16 | 8 | 46.6 min | 846 / 1 072 s | 766 s | 0.63 / 0.96 |
| 16 | 16 | 23.9 min | 431 / 536 s | 327 s | 0.50 / 0.91 |

**Dispatch modes** (modelled only; 3 active, cap 8 + 8):

| Projects | Mode | Makespan | Wave p50/p95 | Queue p50/p95 | Util | Jain | Queue max/min across projects |
|---|---|---|---|---|---|---|---|
| 1 | sequential | 8.2 min | 167 / 170 s | 5.1 / 11.3 s | 0.46 | 1.000 | 1.0 |
| 1 | prefetch | 7.5 min | 145 / 170 s | 5.1 / 11.3 s | 0.51 | 1.000 | 1.0 |
| 1 | rolling | 6.9 min | 135 / 167 s | 0.0 / 9.4 s | 0.55 | 1.000 | 1.0 |
| 4 | sequential | 18.4 min | 176 / 273 s | 6.4 / 94.4 s | 0.37 | 0.989 | 4.0 |
| 4 | prefetch | 16.6 min | 161 / 272 s | 6.3 / 95.8 s | 0.40 | 0.985 | 3.0 |
| 4 | rolling | 15.4 min | 158 / 272 s | 5.8 / 100.2 s | 0.43 | 0.968 | 21.4 |

**Wake mechanism and polling pressure** (4 projects, defaults). This compares polling only, the shipped settle notification with a 3 s fallback poll, and a *proposed* (not shipped) slow 15 s fallback poll while a page is armed:

| Wake | Makespan | Wave p50/p95 | Insp/min per waiting tab |
|---|---|---|---|
| poll (3 s) | 18.1 min | 173 / 277 s | 20.4 |
| event + 3 s poll (shipped) | 18.4 min | 176 / 273 s | 21.2 |
| event + 15 s poll (proposed) | 18.4 min | 176 / 273 s | 5.2 |

Reading the tables (synthetic):
- **Throughput.** The shared provider cap is the binding constraint, not the tab count. With a cap of 8 + 8, makespan grows roughly linearly with projects, and adding tabs past the cap only adds queueing. The 10 + 10 pools show it: queue p95 is about 5 minutes, and utilisation is 0.18.
- **Latency vs makespan.** Max-active-projects 3 keeps each active project's waves near the single-project time (wave p50 about 178 s at 16 projects, against 846 s unlimited). The cost is about 16 % longer total makespan (54.1 against 46.6 min), with the same fairness (Jain about 0.99 either way).
- **Modes.** In the model, `prefetch` saves about 9–10 % of makespan and `rolling` about 16 %. Both keep the delivery gate. `rolling` is the least even across projects: queue max/min is 21.4 at 4 projects. Engine numbers follow the modes PR.
- **Polling pressure.** The settle notification shortens detection (part A: lag p95 6.8 s → 4.1 s per reply). It does not reduce polling: the engine still reschedules every `pollIntervalMs` while running, so a waiting tab is read about 20 times a minute either way. A slower fallback poll while armed would cut page reads about 4× in the model with no change in makespan. It is a proposal for the loop owners, not shipped. Polling remains the only mechanism after a worker restart, so the fallback must stay.
- **Fairness.** Round-robin, least recently served first, keeps Jain's index between 0.95 and 1.0 in every configuration.

### D. Engine-level measurements (synthetic)

Setup:
- **Engine and path.** The real `ResearchLoopEngine` runs the existing v2 pool path on `main`, through [`poolHarness`](../tests/integration/poolHarness.ts).
- **Projects.** Each project has 1 + 4 + 4 conversations, its own master register, and the shared scheduler, lease store and Drive folder. Each project runs 2 waves.
- **Scheduler.** Owner defaults: cap 8 + 8, per-project parallelism 8, 16 starts per plan.
- **Ticks.** The fake clock advances 1 s per `tick()`. The harness pages answer after 1–2 page reads, so fake minutes are not comparable to live time; the tick and write counts are the point.
- **No network.** `fetch` is stubbed to fail: any model or network call would fail the run.

| Projects | Tabs | Ticks | Tick wall p50 / p95 / max | Durable writes per tick p50 / p95 | Events per wave | Drive listFolder per wave | Drive fileMeta per wave | Sheets reads per wave | Submits | Owner resumes after a scheduler conflict | Local model calls |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 9 | 16 | 6.4 / 17.5 / 17.5 ms | 5 / 82 | 53.5 | 1 | 24 | 1 | 21 | 0 | 0 |
| 4 | 36 | 27 | 12.3 / 21.4 / 22.2 ms | 65 / 130 | 53.5 | 1 | 24 | 1 | 84 | 0 | 0 |
| 8 | 72 | 64 | 26.5 / 49.1 / 60.5 ms | 66 / 95 | 54.1 | 1 | 24 | 1 | 168 | **5** | 0 |
| 16 | 144 | 165 | 143.9 / 261.4 / 344.4 ms | 58 / 96 | 54.9 | 1 | 24 | 1 | 336 | **22** | 0 |

- **Run-to-run variation.** Wall times vary because the host is shared. A second run on the merged head gave tick p50 3.3 / 9.5 / 24.0 / 108.7 ms. Counts (writes, events, reads, submits, owner resumes) were identical.
- **Writes.** Durable writes count repository puts and events, scheduler saves, and lease acquire, renew and release.
- **Submits.** They equal the oracle exactly: per project, 3 "Next" + 2 receipts messages + 16 researcher prompts. Nothing was sent twice.
- **Tick time.** One tick grows faster than linearly at 16 projects. All projects share one in-memory store that is cloned on every read, and scheduler conflicts cause retries. Tick times on IndexedDB are in `bench:idb` and `bench:recovery`.
- **Drive reads.** Each wave makes 1 folder listing (the pre-dispatch baseline) and 3 file reads per assignment.
- **Owner resumes.** The last bold column is defect D3 below.

### MV3 durability (synthetic, in `npm test`)

[`research-loop-mv3-durability.test.ts`](../tests/integration/research-loop-mv3-durability.test.ts) kills the worker at each boundary below. From that moment, every call of that engine instance never settles: no catch block and no later write runs, as when Chrome stops the service worker. A new engine is then built over the same repository, scheduler, lease, registry, Drive and Sheets stores. It runs `recover()`, and the owner's actions drive two waves to completion.

| Boundary | Result | Person asked | Recovery stall (fake time) |
|---|---|---|---|
| Right after the wave is queued (scheduler saved, no assignment record) | exactly once | 0 | 0 |
| After the leases are taken, before the scheduler commit | exactly once | 0 | **95 min** (orphaned leases; D2) |
| After the write-ahead `submitting` record, before typing | exactly once | 3 | 0 |
| Mid-typing (prompt in the box, Send not clicked) | exactly once | 4 | 0 |
| After Send, before the acknowledgement is stored | exactly once | 2 | 0 |
| While monitoring replies | exactly once | 0 | 0 |
| During the Drive delivery check | exactly once | 0 | 0 |
| After the receipts reached the coordinator, before the ack | exactly once | 0 | 0 |
| During the master register check | exactly once | 0 | 0 |
| Before "Next" (wave 2) is typed, after its write-ahead record | exactly once | 1 | 0 |
| After "Next" (wave 2) was sent, before the ack | exactly once | 0 | 0 |
| A worker that dies at the next boundary each time it starts | exactly once | per boundary | ≤ 1 lease lifetime |

The oracle is the fake pages, not the engine:
- each researcher conversation holds each of its prompts once;
- the coordinator holds each "Next" and each receipts message once;
- every assignment completed, and none is duplicated or lost;
- the scheduler queue and running set are empty, and no lease is left live.

A person is asked **only** about a message recorded as being sent that the page does not show. They are never asked about one the page shows: the engine recognises that one by its marker or by the message count. Several people may be asked after one kill because researcher sends run concurrently: every send in flight at the kill counts. This is the existing at-most-once design (REC-002): a message is never retyped without a person's decision.

Fencing:
- Two workers acquiring one conversation at once get exactly one lease.
- After the lease lapses, a new owner gets a higher token, and the dead worker's token fails `validateFence` (`superseded`).
- A worker that stalls after its write-ahead record (a zombie) leaves the message to the new worker as `uncertain`: it is never typed twice.

Two engine instances stepping the **same** project at the same moment are not protected (D1 below). The source is unchanged by this work: the defects are reported with reproductions. The test file covers only the stalled-zombie case. The concurrent case is reported, not tested, because a failing or skipped test is not allowed here.

### Defects found (reproductions)

**D1. Two live engine instances over the same storage can both send the same message.** Severity: latent.
- **Impact today.** MV3 runs one service-worker instance per extension, and only the background constructs an engine. It becomes real if a second context ever steps the loop over the same IndexedDB.
- **Causes.**
  - The per-project lock lives in instance memory.
  - `fenceProblem` validates the token stored in the shared assignment record without checking the holder, and every instance uses the holder `research-loop`.
  - Coordinator turns are not leased at all.
  - A losing instance's refused Send writes the turn back to `pending`, overwriting the winner's `submitted` (a lost update).
  - A "Next" carries no `bia-` marker, so the history check cannot find it, and it is typed again.
- **Reproduction** (scratch test, not committed):
  ```ts
  const s = await pool({ waves: 1, tag: 'race' });
  const mk = (holder: string) => new ResearchLoopEngine({ ...s.deps, orchestration: { ...s.deps.orchestration!, holder } });
  const A = mk('worker-a'), B = mk('worker-b');
  await A.linkRegistry(s.id, s.rp.id); await A.start(s.id);
  for (let i = 0; i < 200; i++) { s.clock.tick(1000); const [p] = await Promise.all([A.advance(s.id), B.advance(s.id)]); if (p.status === 'awaiting_user') break; }
  // Observed: the coordinator conversation holds the same first "Next" 3 times; the loop then blocks.
  ```
- **Suggested fix (loop owners).**
  - Add a per-project step lease in the lease store (key `project:<id>`), with a per-instance holder id. Check its fencing token before the write-ahead record and again before Send.
  - Use compare-and-set (a revision) on turn records.

**D2. Orphaned leases stall a wave for a whole lease lifetime after a crash between `acquireForPlan` and the scheduler commit.** Severity: liveness.
- **Cause.** The holder name is the same for every worker, and nothing records the leases before they are taken. A new worker therefore sees the conversations as busy until the leases expire, after `researchTimeout` + 10 min. That is 95 min with the 90 min default.
- **Reproduction.** In the durability test, the boundary "after the leases are taken" records `stalledMs` = 5 700 000.
- **Suggested fix.** Record the intended acquisitions before acquiring. On `recover()`, release leases held by this extension that no assignment references.

**D3. Scheduler compare-and-set retries run out under concurrent ticks.** Severity: liveness and owner burden; nothing is sent twice.
- **Cause.** `mutateScheduler` tries 4 times, with no backoff and no jitter. With 8 or 16 projects stepped concurrently (#174, PR #182), wave acceptance fails with "Unexpected problem: The scheduler state was changed elsewhere…". The project is then blocked until the owner resumes it.
- **Reproduction.** `npm run bench:research`, part D: 5 owner resumes at 8 projects, 22 at 16.
- **Suggested fix.** Serialise scheduler mutations inside one instance (an in-memory mutex per pool). Retry with jittered backoff, and treat `conflict` as transient: try again at the next step instead of calling `block()`.

### Design note (research-backed)

Sources were cited from knowledge and **not re-fetched**, because network access is restricted in this session. Check the current text before relying on a detail.

**Event-driven orchestration.**
- **Consumers.** An event-driven consumer reacts to a message; a polling consumer asks on a timer. Use events for latency and keep polling as the safety net for missed events ([Enterprise Integration Patterns: Event-Driven Consumer and Polling Consumer](https://www.enterpriseintegrationpatterns.com/patterns/messaging/EventDrivenConsumer.html)).
- **The settle signal.** The page-side `MutationObserver` ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/MutationObserver)) is the event source. The settle message carries no data and decides nothing: the engine re-reads the page and applies the full completion rule. That keeps a spurious event harmless.
- **Next step.** Lengthen the fallback poll while a page is armed (5.2 against 21.2 reads/min/tab in the model). Keep the 3 s poll after a restart, when no page is armed.

**Durable execution.**
- **Workflow engines.** They persist every decision before acting on it, and replay from the durable log after a crash. Orchestration code must therefore be deterministic, and side effects must be idempotent or fenced ([Temporal: Workflows and event history](https://docs.temporal.io/workflows); [Azure Durable Functions: orchestrator function code constraints](https://learn.microsoft.com/azure/azure-functions/durable/durable-functions-code-constraints)). The loop follows the same rules:
  - **Persist before act.** The write-ahead `submitting` record comes before typing (the transactional outbox idea, [microservices.io](https://microservices.io/patterns/data/transactional-outbox.html)).
  - **Idempotency keys.** Dispatch ledger fingerprints and `bia-` markers identify a message. Without them, a retry is unsafe ([Stripe: Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency); [AWS Builders' Library: Making retries safe with idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/)).
  - **Fencing.** A lease alone cannot stop a paused holder. The token must be checked by the guarded resource, or as close to the side effect as possible ([Kleppmann: How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html); Gray and Cheriton, *Leases*, SOSP 1989).
  - **At-most-once with verification.** A chat page has no idempotent API. After an unclear send, the only safe choices are verify on the page, or ask a person (Helland, *Life beyond Distributed Transactions*, CIDR 2007).
- **Gaps.** D1 and D2 are the places where the loop departs from these rules: a fence validated against shared state rather than the holder's own token, and leases acquired before their intent was recorded.
- **Retries.** Retry contention needs backoff with jitter, not a fixed small budget ([AWS Builders' Library: Timeouts, retries and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/)). This is D3.

**Chrome MV3 service-worker lifecycle** ([Extension service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle); [Migrate to a service worker](https://developer.chrome.com/docs/extensions/develop/migrate/to-service-workers); [chrome.alarms](https://developer.chrome.com/docs/extensions/reference/api/alarms); [chrome.storage](https://developer.chrome.com/docs/extensions/reference/api/storage)):
- **Idle termination.** Chrome stops an extension service worker after about 30 s without events or extension API calls. It also stops one when a single event or call runs longer than about 5 minutes. Since Chrome 110, events and extension API calls reset the idle timer. Global variables are lost, so state must live in storage. The loop stores everything in IndexedDB and steps from stored state.
- **Waking.** Events wake the worker: messages, alarms, tab events. Register listeners synchronously at the top level, or a wake-up event can be missed.
- **Alarms.** `chrome.alarms` has a minimum period of 30 s since Chrome 120 (1 minute before). Alarms may be delayed, and may be cleared on a browser restart, so re-create them at startup. A 3 s poll therefore lives only while the worker is awake. After termination, the next alarm, tab event or settle message wakes it, and `recover()` continues from storage.
- **Storage.** `storage.session` lives in memory: it is cleared when the browser restarts or the extension reloads, and is good for caches only. `storage.local` and IndexedDB persist. Leases, scheduler state, turns and the dispatch ledger must persist, and they do.
- **Keepalive anti-patterns to avoid.** Do not use self-pinging messages, reconnecting ports or periodic no-op API calls just to stay alive. Do not rely on an open offscreen document as a timer. Work with termination: persist before act, and make every step resumable. The durability tests above simulate exactly this.

**Provider adapter determinism.**
- **Ports and adapters.** These keep provider quirks at the edge ([Cockburn: Hexagonal architecture](https://alistair.cockburn.us/hexagonal-architecture/)). The adapters (`orchestration/adapters/*`) are pure functions over a bounded `ChatInspection`: the same page gives the same classification, with no model call. That is what makes dispatch and monitoring free of local inference.
- **Verification.** `research-dispatch-no-model.test.ts` fails if any loop, scheduler, lease, adapter or chat-page module can load a model client at runtime. Part D adds the runtime check: no `fetch` at all.
- **Confirmations.** Provider confirmation prompts and interrupted replies stop the turn for the owner (Milestone 03). They are never answered by a heuristic.

**Fair scheduling.**
- **Current scheduler.** It is round-robin, least recently served first, one start per project per round, under per-provider, per-account and per-window caps. This is the simple end of fair queueing (Demers, Keshav and Shenker, SIGCOMM 1989; deficit round robin, Shreedhar and Varghese, SIGCOMM 1995).
- **Measure.** Fairness is measured with Jain's index (Jain, Chiu and Hawe, DEC-TR-301, 1984): 1 is perfectly even, 1/n means one project gets everything.
- **Admission control.** Max-active-projects bounds the latency of an admitted project at a modest throughput cost. In queueing terms (Little's law), it trades waiting in the global queue for waiting before admission, where nothing is held open.
- **Uneven pools.** If projects get very different pool sizes, deficit round robin weighted by roster size would keep per-researcher fairness. The current per-project round robin gives a 10 + 10 project the same share of the cap as a 4 + 4 project.

**Next-wave prefetch and the gates.** Prefetch may only move the *request* for the next prompts earlier. It must not move their dispatch:
- delivery verification, register reconciliation and the owner's authorization still gate dispatch;
- the simulator asserts this in every mode;
- in `rolling` mode, a researcher's own verified delivery is the gate.

## Evidence

The two kinds of evidence are kept apart. Synthetic results never count as live, and none of them is Apple Silicon certification.

### SYNTHETIC (this programme's runs)

| Run | Machine | Commit | Command | Result |
|---|---|---|---|---|
| Simulation, parts C1–C7 | Linux 6.18 x64 container, 4 vCPU (shared; load average 13–18 during the runs), Node v22.23.5 | tests at `e177f0e` on `main` `6f04c30` | `npm run bench:research` | 14/14 passed; tables above |
| Engine, part D, 1/4/8/16 projects | same | same | `npm run bench:research` | passed; D3 measured (5 and 22 owner resumes) |
| MV3 termination at 11 boundaries + repeated deaths + fencing + stalled zombie | same | same | `npm test` (file alone: 16/16 passed) | passed; D2 stall measured |
| No model client in dispatch and monitoring (static) | same | same | `npm test` | passed |

### LIVE (owner-supervised; not executed)

| Date | Machine (e.g. Apple Silicon model) | Chrome version | Extension commit | Projects × tabs | Cap / max active | Waves | Wave p50/p95 | Duplicates found | Drive listings per wave | Page reads per minute per tab | Person interventions | Supervisor |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| — | — | — | — | — | — | — | — | — | — | — | — | — |

**Procedure to fill the LIVE table (owner only, never unattended):**
1. **Setup.** Use synthetic research topics and project names ("Project A", "Project B", …). Use the owner's own signed-in accounts, unchanged. Do not change any provider plan or limit.
2. **One project first.** Start with 1 project (9 tabs) at the defaults: cap 8 + 8, 3 active, sequential.
   - Run 2 waves under supervision.
   - Record wave completion times from the loop's event log.
   - Count each prompt in each conversation by eye: there must be exactly one.
   - Record the person interventions.
3. **More projects.** Repeat with 3 projects (27 tabs), and only then with more. Stop at the first provider warning, usage-limit notice, CAPTCHA or account prompt. The extension must hold, never work around it.
4. **Restart test.** Restart the browser once mid-wave, or stop the service worker from `chrome://serviceworker-internals`. Confirm that nothing was sent twice and that any `uncertain` message waited for you.
5. **Record.** Fill one row per run, with machine, Chrome version and commit. Attach the redacted diagnostics export. Never include private conversation URLs, Drive IDs or prompts.

A row stays "not executed" until the owner fills it. Unattended multi-project operation stays **not certified** until owner-supervised live runs pass.
