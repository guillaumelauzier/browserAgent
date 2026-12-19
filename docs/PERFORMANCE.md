# Performance and scalability (#59)

Status: the budgets below are the ones **already in the code** (with their source), plus proposals that are marked as such. The benchmark is synthetic and does the same work on every run (fakes only, no network). Its timings are measurements on one machine, not targets. No live provider, browser tab or service-worker restart was measured. Related: #20 (agent budgets), #36 (pool scheduler and leases), #39 (dispatch ledger), [testing](TESTING.md), [benchmarks catalog](BENCHMARKS.md).

## 1. Budgets

### Existing, enforced

| Area | Budget | Default | Configurable | Source |
|---|---|---|---|---|
| Agent tasks (#20) | Actions per task | 80 | Settings → Agent limits | `src/shared/types/settings.ts` (`DEFAULT_SETTINGS.agent`), enforced in `src/agent/orchestrator/taskGuards.ts` |
| | Model calls per task | 150 | yes | same |
| | Decisions per plan step | 25 | yes | same |
| | Tabs a task may have open | 5 | yes | `checkTabAccess` |
| | Running minutes per task | 30 | yes | `checkRunBudget` |
| M6 research dispatch | Simultaneous API requests (all sessions) | 3 | constructor option (`SessionGate.maxConcurrent`) | `src/research/adapters/SessionGate.ts` |
| | Requests per session at once | 1 (serialised) | no | same |
| | Minimum gap between requests to one session | 1 000 ms | constructor option (`minIntervalMs`) | same |
| | Sessions | 20 | no | `SessionRegistry.MAX_SESSIONS` |
| | Assignments per round / per session | 10 / 3 | no | `DEFAULT_DELEGATION_LIMITS` (`delegation.ts`) |
| | Requests per project | 60 | per project (`maxRequests`, up to 10 000; tokens up to 10⁸) | `DEFAULT_BUDGET` (`usage.ts`) |
| | Research request timeout | 120 s | per session | `DEFAULT_RESEARCH_TIMEOUT_MS` (`SessionRegistry.ts`) |
| M7 research loop | Roster | 1 coordinator + 2 agents per project (fixed) | no | `LOOP_AGENTS` (`loop/types.ts`) |
| | Assignments per round / per agent | 6 / 3 | no | `PROTOCOL_LIMITS` (`loop/protocol.ts`) |
| | Browser tabs per project | one per conversation (≤ 3), reused by URL | no | `LoopProject.tabs`, `ChatDriver.open` |
| | Step interval while running | 3 000 ms (`setTimeout`), plus a 1-minute `chrome.alarms` wake-up | `LoopTiming` | `DEFAULT_TIMING`, `extension/background/index.ts` |
| | Reply quiet time / typing attempts / corrections | 4 000 ms / 3 / 1 | `LoopTiming` | `DEFAULT_TIMING` |
| | Drive re-check backoff | 20 s doubling to 5 min | `LoopTiming` | `DEFAULT_TIMING` |
| | Research / coordinator / publication timeout | 90 / 10 / 30 min | per project (1 min–24 h / 1–120 min / 1 min–24 h) | `ResearchLoopEngine.ts`, `DEFAULT_VERIFICATION` |
| | Publication follow-ups per assignment | 2 | no | `MAX_PUBLICATION_FOLLOWUPS` (`capabilities.ts`) |
| | Quota cooldown without a stated time | 30 min | no | `DEFAULT_QUOTA_COOLDOWN_MS` |
| | Automatic rounds in continuous mode | 10 (1–100) | per project | `ResearchLoopEngine.setMode` |
| | Dispatch attempt log per turn | 30 entries | no | `MAX_ATTEMPT_LOG` (`loop/dispatch.ts`) |
| Protocol input | Reply size / prompt size | 1 000 000 / 20 000 chars | no | `PROTOCOL_LIMITS`, `DEFAULT_DELEGATION_LIMITS` |

### Proposed (not implemented)

| Budget | Proposal | Why |
|---|---|---|
| Memory | Track IndexedDB size per project and warn before the browser's quota. No in-process heap budget is enforced today | The extension stores full answers and turns without truncation by design |
| Per-step latency | Record step duration in the ops view and alert when a step exceeds a bound the owner sets | Section 3 shows steps get slower as projects are added |
| Cross-project work per step | Cap or index the cross-project Drive-claim check (`claimedFiles` over every project's detail) | Each verification step reads every other project (section 3) |
| Fair multi-project scheduling with per-provider budgets and conversation leases | #36 | `tick()` is a sequential round-robin, so a slow step delays every later project in that tick |
| Service-worker recovery time | Measure `recover()` on a store with many projects | Not measured |

## 2. Benchmark

`npm run bench:loop` runs [`tests/perf/loop-scale.perf.test.ts`](../tests/perf/loop-scale.perf.test.ts) with [`vitest.perf.config.ts`](../vitest.perf.config.ts) (Node environment, `--expose-gc`). It is not part of `npm test`. `BENCH_OUT=<file>` writes the raw JSON and `BENCH_SHA=<sha>` labels it.

- **A. Dispatch scheduler**: the M6 `AssignmentDispatcher` with its `SessionGate` (cap 3, no minimum interval, so no real sleeps), `MemoryResearchRepository`, and a fake API adapter that answers after two macrotask turns. A roster of N researcher sessions gets 3 assignments each, all issued at once in round-robin order. **N = 32 and 128 exceed the product limits** (20 sessions, 10 assignments per round), so these sizes measure how the components scale, not a supported configuration.
- **B. Research loop engine**: the M7 `ResearchLoopEngine` roster is fixed at one coordinator and two agents per project, so it cannot be given 8, 32 or 128 agents. Roster N is modelled as **N/2 independent projects** with their own fake conversations and Drive folders. The engine's own `tick()` drives them with a fake clock (+1 s per tick) until every project has finished setup, two rounds and completion. Each `advance()` call made by `tick()` is timed.

The test asserts these invariants and fails if one breaks. Timings are only reported:

| Invariant | A | B |
|---|---|---|
| Bounded work | exactly one adapter call per assignment, all `completed` with `attempts = 1` | per project, exactly 4 coordinator sends (setup + 3 × Next) and 2 sends per agent; all projects `completed` |
| Backpressure | peak concurrent ≤ 3; never 2 requests at once for one session | — (sequential steps) |
| Fairness / starvation | the k-th request of every session starts among the first k·N starts | every running project gets exactly one step per tick (max gap 1 tick) |

### Measured results

Environment: Node v22.23.5, linux x64, `Intel(R) Xeon(R) Processor @ 2.10GHz` (`os.cpus()[0].model`, 4 vCPUs), Vitest 5.1.2, GC exposed. Source under test: commit `e1aaa1f0b6d6df8b3eb24be57e2e31a546e1c070`. The #59 commit adds only the benchmark, its config and docs; `src/` is unchanged. Three runs back to back on 2026-12-19 (00:37:34Z, 00:37:41Z, 00:37:47Z). Ranges are min–max over the three runs; a single value means all three runs agreed. All 10 benchmark cases (8 measured plus 2 unrecorded warm-ups) passed in each run.

**A. Dispatch scheduler.** Latency is dispatch call → stored outcome. Start wait is dispatch call → adapter called, which includes repository reads and the gate queue.

| Roster N | Assignments | Adapter calls | Peak concurrent (cap 3) | Peak per session | Issue→done p50 / p95 ms | Issue→adapter start p50 / p95 / max ms | Max per-session wait ÷ mean | Wall ms | Heap growth MB |
|---|---|---|---|---|---|---|---|---|---|
| 2 | 6 | 6 | 2 | 1 | 0.383–0.432 / 0.422–0.469 | 0.331–0.349 / 0.389–0.438 / 0.389–0.438 | 1.02 | 0.5 | 0 |
| 8 | 24 | 24 | 3 | 1 | 1.425–1.827 / 1.581–2.02 | 1.369–1.757 / 1.538–1.967 / 1.551–1.984 | 1.03–1.04 | 1.7–2.1 | 1.1 |
| 32 | 96 | 96 | 3 | 1 | 20.714–25.498 / 21.541–26.74 | 20.655–25.42 / 21.456–26.673 / 21.547–26.745 | 1.01 | 21.8–27.2 | 5.8 |
| 128 | 384 | 384 | 3 | 1 | 296.726–308.501 / 300.135–312.517 | 296.651–308.372 / 300.069–312.444 / 300.428–312.81 | 1 | 301.5–313.7 | 65.9–66.9 |

**B. Research loop engine.** A step is one `advance()` called by `tick()`. Queue wait is tick start → that project's step start.

| Roster N | Projects | Ticks to complete | Steps (per project) | Step p50 / p95 / max ms | Queue wait in tick p50 / p95 / max ms | Max tick gap | Wall ms | Heap growth MB |
|---|---|---|---|---|---|---|---|---|
| 2 | 1 | 18 | 18 (18) | 0.254–0.29 / 0.896–1.052 / 0.896–1.052 | 0.01–0.011 / 0.019–0.03 / 0.019–0.03 | 1 | 7.6–8.1 | 0 |
| 8 | 4 | 18 | 72 (18) | 0.223–0.237 / 1.221–1.405 / 1.717–2.004 | 0.334–0.369 / 3.009–3.525 / 3.895–4.413 | 1 | 36.3–38.7 | 9.5–9.6 |
| 32 | 16 | 18 | 288 (18) | 0.21–0.227 / 2.782–3.283 / 3.804–5.554 | 1.726–1.958 / 28.449–36.271 / 43.179–53.206 | 1 | 279.7–332.7 | 7.4 |
| 128 | 64 | 18 | 1152 (18) | 0.242–0.3 / 12.493–13.212 / 20.606–23.685 | 8.847–10.449 / 530.514–577.903 / 846.362–891.734 | 1 | 4461.4–4705.4 | 15.8–22.9 |

Heap growth is the peak `process.memoryUsage().heapUsed` sampled during the run, minus the value after a forced GC at the start. Treat it as indicative only: GC can run during the run, and the in-memory repository clones records on every read, which IndexedDB does not do.

## 3. Observations (from the numbers above)

- **Bounded work and backpressure held at every size.** There were no duplicate sends, and the gate never exceeded 3 concurrent requests or 1 per session. No session or project was starved: each k-th request started within the first k·N starts, and every project got one step per tick.
- **A grows faster than linearly.** With 4× the assignments (96 → 384), the run took about 12–14× longer. Each send reads the whole project detail (`repo.detail`) to rebuild prior exchanges (#23), so total work grows roughly with the square of a round's size. This is small at the supported limit of 10 assignments; larger rosters (#28) will need an index or incremental context.
- **B's per-step p95 grows with the number of projects**, from ≈1 ms at 1 project to ≈13 ms at 64. The Drive-verification step loads every other project's detail to enforce the cross-project file claim (#43, `ResearchLoopEngine` → `claimedFiles`). Median steps stay at ≈0.2–0.3 ms.
- **`tick()` runs projects one after another.** A project's wait within a tick is the sum of the steps before it: at 64 projects, p95 ≈ 0.55 s and max ≈ 0.9 s on this machine with the in-memory store. With real tabs, page inspection and IndexedDB each step costs more, so fairness across many projects needs the #36 scheduler (per-provider budgets, leases, independent projects in parallel).
- The loop's roster cannot exceed two agents per project today. Scaling to 4×4 or 10 agents per provider cannot be measured until #28/#35 land.

## 4. Not measured

Real browser tabs and content-script inspection, IndexedDB latency, MV3 service-worker suspension and `recover()` time, provider latency or quotas, and side-panel UI memory. These need an instrumented Playwright run or authorized live tests. They are tracked as proposed scenarios in [BENCHMARKS.md](BENCHMARKS.md).
