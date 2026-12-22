# Performance and scalability (#59)

Status: the budgets below are the ones **already in the code** (with their source), plus proposals that are marked as such. The benchmarks are synthetic and do the same work on every run (fakes or local mock pages only, no network). Their timings are measurements on one machine, not targets. Service-worker recovery and IndexedDB latency are measured over **fake-indexeddb in Node**, not Chrome (sections 5 and 6). Real tabs are measured in headless Chromium against local mock pages (section 7). No live provider and no real MV3 worker suspension was measured. Related: #20 (agent budgets), #36 (pool scheduler and leases), #39 (dispatch ledger), [testing](TESTING.md), [benchmarks catalog](BENCHMARKS.md).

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
| | Simultaneous API requests to one local origin (localhost, 127.0.0.1, ::1, `*.localhost`, `*.local`; PERF-14) | 1, as Ollama's `OLLAMA_NUM_PARALLEL` default; never above the overall cap. Remote origins: the overall cap only | constructor option (`SessionGate.localMaxConcurrent`) | same (`AssignmentDispatcher` passes the session's API base URL) |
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
| Service-worker recovery time | Record `recover()` duration in the ops view; budget it once measured in Chrome | Measured over fake-indexeddb only (section 5): it grows faster than linearly with the number of projects |
| Event history write cost | Count events per project instead of reading them all on every `addEvent` | Each write reads the project's whole timeline (section 6) |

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

- A real MV3 service-worker suspension in Chromium (the worker killed mid-step). Section 5 simulates it in Node; REC-005 in [BENCHMARKS.md](BENCHMARKS.md) stays proposed.
- Chrome's own IndexedDB. Section 6 uses fake-indexeddb, whose numbers are relative only.
- The loop driving real tabs (typing, page inspection, replies) at scale. Section 7 measures only opening and reusing session tabs.
- Provider latency or quotas, side-panel UI memory, and browser memory with many tabs open.

These need an instrumented browser run or authorized live tests.

Inference latency, prompt size and model routing are covered separately by #174: the [inference baseline](PERFORMANCE-BASELINE.md) (`npm run bench:inference`, synthetic with modelled latency), the [performance architecture](PERFORMANCE-ARCHITECTURE.md) and the [backlog](PERFORMANCE-BACKLOG.md).

## 5. Service-worker recovery (fake-indexeddb)

`npm run bench:recovery` runs [`tests/perf/sw-recovery.perf.test.ts`](../tests/perf/sw-recovery.perf.test.ts). It is not part of `npm test`.

**Method.** Engine #1 runs N projects over a fresh fake-indexeddb database until they reach the states below. Then the "worker dies": engine #1 and its database connection are discarded. A new `IndexedDbLoopRepository` and `ResearchLoopEngine` are constructed over the same database, and `recover()` runs, as `extension/background/index.ts` does when the worker starts. The fake chat pages survive, because tabs are browser state. `chrome.storage` is not involved: the loop keeps its state only in IndexedDB. Session tabs, which use `chrome.storage.local`, are optional for the engine and are not wired in. Projects get these states in turn, so N = 1 has only the first one:

| State | At the crash | Expected right after `recover()` |
|---|---|---|
| submitting, seen | Gemini's prompt reached the page; the turn was left `submitting` | `submitted`, acknowledged from history; not typed again |
| submitting, unseen | Gemini's turn left `submitting`; the page shows nothing | `uncertain` |
| in flight | both research prompts `submitted`, replies pending | keeps waiting |
| uncertain | Gemini's turn already `uncertain` | still `uncertain` |
| paused | the owner paused the loop, research in flight | not stepped |

**Measured.** "Recover" is from construction to `recover()` resolving: open the database, list projects, and run the first `tick()`, one step per running project. At that point no turn is left `submitting`. "DB open" is construction to the database being open. A step is one `advance()` during that first tick.

**Invariants asserted on every repetition** (the test fails if one breaks): nothing is typed or submitted during recovery; every `submitting` turn is reconciled by the first tick (seen → `submitted`, unseen → `uncertain`); every running project is stepped once and paused projects are not stepped; uncertain turns stay `uncertain` for 10 more ticks with nothing sent to those conversations. On the first repetition of each size the run continues: the owner marks every uncertain turn "not sent" and resumes the paused loops. Every project must then complete, with exactly one copy of each prompt in each conversation (4 coordinator messages and 2 per agent).

Environment: Node v22.23.5, linux x64, `Intel(R) Xeon(R) Processor @ 2.10GHz` (4 vCPUs), Vitest 5.1.2, fake-indexeddb 6.2.9. Benchmark commit `02f0d2a885c04bf2e4d8c46f076455e792f6cf72`; `src/` is unchanged from main `745f64d`. Three runs on 2026-12-19 (01:08:39Z, 01:10:02Z, 01:11:25Z); every case passed in each. Ranges are min–max of each statistic over the three runs. Repetitions per run: 15 (N = 1), 10 (8), 7 (32), 5 (64). With 5 or 7 repetitions, p95 is the slowest repetition.

| Projects | States (seen / unseen / in flight / uncertain / paused) | Steps in first tick | DB open p50 ms | Recover p50 ms | Recover p95 ms | Step p50 / p95 ms | Ticks to complete after the owner reconciles |
|---|---|---|---|---|---|---|---|
| 1 | 1 / 0 / 0 / 0 / 0 | 1 | 0.024–0.034 | 1.0–1.6 | 1.5–6.0 | 0.69–0.87 / 0.79–1.27 | 9 |
| 8 | 2 / 2 / 2 / 1 / 1 | 7 | 0.044–0.049 | 13.8–15.0 | 19.9–30.8 | 1.58–1.65 / 3.9–5.4 | 20 |
| 32 | 7 / 7 / 6 / 6 / 6 | 26 | 0.051–0.060 | 166–178 | 180–202 | 6.1–6.7 / 8.8–10.7 | 20 |
| 64 | 13 / 13 / 13 / 13 / 12 | 52 | 0.054–0.067 | 677–720 | 698–792 | 12.2–13.3 / 17.3–18.0 | 20 |

Observations:

- **No blind resend at any size.** Nothing was typed during recovery. Every interrupted send was settled from the page in the first tick, and uncertain turns waited for a person.
- **Recovery time grows faster than linearly**: 1.0–1.6 ms at 1 project and 677–720 ms at 64. The first tick steps every running project in sequence, and each step gets slower as projects are added (p50 0.7 ms → 13 ms), as in section 3 B: verification reads every other project's detail for the Drive-claim check. So total work grows roughly with N². Opening the database is not the cost.
- In Chrome, each of those reads crosses to the browser's IndexedDB, and a woken worker has a limited time before it can be suspended again. This is why the proposed recovery budget (section 1) should be set from a Chrome measurement, not from these numbers.

## 6. Loop store latency (fake-indexeddb, relative only)

`npm run bench:idb` runs [`tests/perf/indexeddb-latency.perf.test.ts`](../tests/perf/indexeddb-latency.perf.test.ts). It is not part of `npm test`.

> **fake-indexeddb in Node is not representative of Chrome's IndexedDB.** Chrome stores data in LevelDB on disk, in another process, with structured clone across IPC. These numbers only compare operations with each other, across scales, and against the in-memory repository on the same machine. Do not read them as Chrome latencies.

**Method.** One loop is run to completion with the engine and fakes: 3 rounds, 4 assignments, 8 turns with their prompts and replies. Its records are copied P times with fresh ids, and each project's timeline is padded to 300 events. That gives 316 records per project (0.08 MB of JSON). Each operation is then timed on both `IndexedDbLoopRepository` and `MemoryLoopRepository`: 200 samples for single-record operations, 64 for `detail`, 30 for full-store reads. The test checks that every project's records read back.

Same environment and commit as section 5. Three runs on 2026-12-19 (01:11:59Z, 01:12:31Z, 01:13:02Z). Values are fake-indexeddb p50 / p95 in ms, as min–max over the three runs:

| Operation | 1 project (316 records) | 8 (2 528) | 32 (10 112) | 64 (20 224 records, 5.4 MB) | Memory repository p50 at 64 |
|---|---|---|---|---|---|
| getProject | 0.022–0.024 / 0.048–0.058 | 0.015–0.020 / 0.024–0.033 | 0.013–0.016 / 0.020–0.027 | 0.014–0.018 / 0.023–0.035 | 0.010–0.011 |
| putProject | 0.033–0.038 / 0.072–0.100 | 0.026–0.027 / 0.036–0.048 | 0.024–0.028 / 0.042–0.057 | 0.026–0.032 / 0.042–0.066 | 0.011–0.012 |
| getTurn | 0.013–0.015 / 0.029–0.044 | 0.009–0.010 / 0.013–0.016 | 0.008–0.010 / 0.013–0.016 | 0.010–0.014 / 0.014–0.027 | 0.005 |
| putTurn | 0.019–0.023 / 0.045–0.107 | 0.016–0.020 / 0.027–0.067 | 0.014–0.017 / 0.023–0.032 | 0.016–0.019 / 0.029–0.044 | 0.004 |
| addEvent (300 events in the project) | 1.15–1.36 / 2.62–2.90 | 1.22–1.39 / 2.03–2.56 | 1.14–1.39 / 1.58–2.02 | 1.38–1.51 / 1.88–2.53 | 0.002 |
| detail (one project) | 1.81–1.87 / 3.27–3.67 | 1.36–1.74 / 1.77–2.51 | 1.48–1.76 / 2.02–2.31 | 1.44–1.86 / 1.82–2.77 | 1.04–1.10 |
| listProjects | 0.018–0.019 / 0.094–0.102 | 0.078–0.090 / 0.122–0.262 | 0.331–0.379 / 0.484–0.631 | 0.609–0.712 / 0.923–1.191 | 0.66–0.73 |
| listTurnsByState | 0.041–0.044 / 0.085–0.119 | 0.258–0.283 / 0.332–0.428 | 1.25–1.41 / 2.05–2.45 | 2.74–2.78 / 4.04–4.05 | 0.008–0.009 |

Filling the store took 189–218 ms (1 project), 1 560–1 637 ms (8), 5 964–6 537 ms (32) and 12 557–13 760 ms (64), almost all of it in `addEvent`.

**addEvent near the 2 000-event cap** (one project, events added one by one): the first 100 writes took p50 0.12–0.14 / p95 0.23–0.27 ms; the last 100 before the cap 6.8–7.7 / 8.4–8.6 ms; 100 writes at the cap, each dropping the oldest event, 7.3–8.9 / 8.8–10.1 ms. The test checks that exactly 2 000 events remain and the oldest were dropped.

Observations (relative):

- **Point reads and writes stay flat** from 1 to 64 projects. Records are keyed by id.
- **`addEvent` is the most expensive write.** It reads every event of the project to enforce the cap, so its cost grows with the project's history, not the number of projects: about 50–70× slower near 2 000 events than at the start. A long-running project pays this on every event the engine records.
- **`listTurnsByState`**, used by `recover()`, reads every turn of every project and then filters. It grows linearly with the store (0.04 → 2.8 ms p50 here). An index on `state` would make it independent of history.
- **`detail` does not depend on the number of projects**: it uses the `projectId` index. Its cost is the project's own record count.

## 7. Real tabs: session tabs in headless Chromium (opt-in)

`BENCH_E2E=1 npm run bench:tabs` builds the e2e extension and runs [`tests/e2e/perf-session-tabs.spec.ts`](../tests/e2e/perf-session-tabs.spec.ts) with the existing Playwright harness. Without `BENCH_E2E` the spec is skipped, so `npm run test:e2e` and CI do not run it. It creates N loop projects through the real background (`loopCreate`, three local mock conversations each from `tests/e2e/mockChat.mjs`). It then times `loopTabsOpen` for all projects (#66): open each tab, wait for it to load, check the URL and inspect the page, then group the new tabs by project. Next it times a second `loopTabsOpen`, which must reuse every tab. The spec asserts that every tab opened (`opened = 3N`, no failure or attention), that every tab was reused the second time, and that the mock server received no message. Then it closes the tabs and deletes the projects.

Environment: Playwright 1.63.0, `HeadlessChrome/158.0.0.0` on the same machine and commit as section 5. Three runs on 2026-12-19 (01:13:37Z, 01:14:19Z, 01:14:49Z), 5 repetitions each; p95 is the slowest repetition. Ranges are min–max over the three runs.

| Projects | Tabs | Open p50 ms | Open p95 ms | Reuse p50 ms | Reuse p95 ms |
|---|---|---|---|---|---|
| 1 | 3 | 392–396 | 397–446 | 6.6–8.1 | 8.1–15.1 |
| 4 | 12 | 1 579–1 610 | 1 586–1 631 | 18–24 | 19–33 |
| 8 | 24 | 3 171–3 231 | 3 182–3 253 | 43–48 | 45–52 |

Opening costs about 130 ms per tab and grows linearly, because tabs are opened one after another. Reusing open tabs is about 50–80× cheaper. The local mock pages are small; real provider pages load more slowly. The batch cap is 30 new tabs (`DEFAULT_SESSION_TAB_LIMITS.maxPerBatch`), so 8 projects is close to the largest batch one click can open.

## 8. Google integration calls (#174 Google perf PR-1, #5)

- **Call records.** `DriveClient` and `SheetsClient` report one `IntegrationCallRecord` (`src/agent/types.ts`) per logical request, retries included; `GoogleAuth` reports one per token acquisition. A record holds the API (`drive`, `sheets`, `oauth`), the kind of call (`meta`, `list`, `export`, `values`, `grid`, `write`, `format`, `token`), the lane (`default`), a status class, `ms`, `retries`, `waitedMs` and `rateLimited`. A caller that joined a read already in flight gets a record marked `shared`. Records are rebuilt from allow-listed fields (`src/integrations/integrationCallMetrics.ts`), so they never hold a URL, an id, a range, an e-mail address or a token. They stay in a bounded in-memory ring of 500 (`recentIntegrationCalls()`). Nothing is persisted, and the task diagnostics model is not changed. A 403 `rateLimitExceeded` is classed `rate_limited`, never `denied`.
- **Token memo and single-flight renewal.** `GoogleAuth` keeps the session-stored grant in memory. Serving a live token reads no storage, and concurrent calls that need a new token share one acquisition. The memo is cleared on disconnect, on a client ID change and when the API rejects its token (401). A new grant, including a sign-in as another account, replaces it whole. A token is never served within 60 s of its expiry. `chrome.storage.session` stays the source of truth when the service worker restarts. The "disconnected" flag (owner decision 2026-12-20: after Disconnect nothing signs in until Connect) lives in `chrome.storage.local` so it survives a browser restart; it is read once per worker, and only before a new sign-in (a held live grant is served without it). That one read is why `tokenReads` in `bench:google` is 2, not 1, in the scenarios that start without a grant (synthetic / fixture, not live-certified).
- **In-flight GET dedup.** A Drive metadata or listing read, or a Sheets read, that is identical to one in flight shares its request. "Identical" means the same URL and the same token, so the same account. Nothing is cached after the request settles. File content (Drive `export` and `alt=media`), id reservations and writes are never shared. A read begun after a write never joins a read begun before it. A read of a file issued after a content read of that file ended never joins a read begun before or during it, so verification's "changed while it was read" metadata check always gets a fresh answer. Folder (ancestry) metadata still shares. Each caller gets its own copy, and an error reaches every caller that shared the request.
- Counts are in [BENCHMARKS.md](BENCHMARKS.md#google-integrations-benchgoogle). All of them are synthetic: fake fetch, Linux container. Nothing here is live-certified.

## 9. Questions and checks about the current page, without the model (#238)

A query or assertion about the current page ("How many visible Delete buttons are there?", "Is the Save button enabled?", "What are the options in the Country dropdown?") is answered in code from **one** page read, with **0 model calls**. The owner's live test took 6 model calls, 8,029 prompt tokens, 29 s of planning and 13 s of inference for the same count, while the browser read took 5 ms.

**Why it reached the planner.** The words of the request decide its scope. "Delete" is the button's name, but it is also a write verb (`WRITE_WORDS` in `src/agent/scope.ts`). So "count the visible Delete buttons" was scoped `act` ("asks for a change"). The complexity rules then found it `unclear`, and it took the full pipeline: interpret and plan, model decisions, model summary. A wording without a write word, such as "What are the options in the Country dropdown?", fared no better. It is read-only, but it does not say "this page", so it was scoped "reads, but not only the current page" and planned by the model. Neither the snapshot nor `inspect_page` exposes a `<select>`'s options to the model.

`npm run bench:domquery` asserts 0 model calls, 0 retries, 0 prompt tokens, one browser read and p95 < 1 s for every supported kind. This includes a ~500-element page and a 200-option dropdown. Median 0.8–2.6 ms, p95 ≤ 25.6 ms (the first run includes warm-up), evaluation in code 0.02–0.27 ms. These numbers are synthetic, measured in the Linux container with a simulated content script, and not live-certified. The per-kind table, the supported phrasings and the fallbacks are in [DOM-QUERIES.md](DOM-QUERIES.md#measured-synthetic).

## 10. Task performance figures (#245)

The task card's **Performance** section, the copied performance report and the diagnostics export (`tasks[].perf`) show the same figures, computed by `summarizePerformance` ([`src/agent/perf/performanceSummary.ts`](../src/agent/perf/performanceSummary.ts)) from the task's model call records ([`src/agent/perf/callLedger.ts`](../src/agent/perf/callLedger.ts)).

### Definitions

| Figure | Definition |
| --- | --- |
| Wall-clock time | Task created to task finished (to now while unfinished). Includes waits for the owner (plan approval, questions). |
| Running time | The agent's runs summed, the current run included. Excludes waits between runs. |
| Plan approval wait | Elapsed time between runs while the plan awaits approval. Included in wall-clock time. |
| Other waits | Wall-clock time − running time − plan approval wait: paused, waiting for a reply, queued. Not reported for records without running time. |
| Action approval wait | Time inside a run from the controller's approval request through its resolution, including a rejection or timeout. Recorded when the action settles and included in running time. |
| Model requests | One call of the orchestrator's instrumented provider. Each request has exactly one record from the moment it is counted: `in_flight` until it settles, then `ok`, `timeout`, `error` or `aborted`. Completed + failed + aborted + in flight = requests. |
| Retry requests | Requests that retry the previous one: a correction round (the model called no tool or a bad one) or the reasoning-budget retry. Each has its own record (`retryOf`) and is also counted as completed, failed or aborted. |
| Provider resends | Resends inside a provider request after timeouts, network or HTTP errors, including the first fallback from Ollama native to the compatible endpoint. The original request's record counts them (`resends`) and its duration includes them. For requests that reach the transport, HTTP attempts = requests + resends. |
| Model time (cumulative request duration) | Sum of request durations (in-flight requests up to now). |
| Model in flight | Union of request intervals: time at least one request was pending. |
| Peak / mean concurrency | Most requests pending at once; model time ÷ time in flight. Model time can exceed wall-clock time only with a mean concurrency above 1. |
| Planning / inference model time | Model time of planning-phase requests; of decision and answer requests. |
| Time to first token | Client time from the initial send until the answering stream's first reasoning, content or tool-call delta, including earlier sends and backoff for the same request. Available for streamed responses. |
| Prompt processing, generation, model loading | The server's own durations (Ollama `prompt_eval_duration`, `eval_duration`, `load_duration`; llama.cpp `timings`) summed over requests. Inside the request durations. A request whose server reports no generation time counts from first token to end of stream, measured by the client. When a task has both kinds, generation and tokens per second sum them and are labelled as such. |
| Browser execution | Recorded browser action handling (`stages.browserMs`) including target resolution, checks and execution, with recorded approval waits excluded. Earlier records can contain inclusive dispatch time. Background observations before a model decision are outside this total. |
| Other running time | Running time − model in flight − browser execution − recorded action approval waits (0 when negative). Includes agent work and checkpoint overhead. |

Every count comes from the records. `recent` keeps the latest 20 records for display; an older settled record is folded into `TaskMetrics.evicted` before it is dropped, so totals stay exact. The task's own counters (`model.calls`, `model.retries`, `model.failures`, `model.totalMs`, `stages`) are kept for older code, and `checkPerfConsistency` compares them with the records.

The [synthetic performance matrix](PERFORMANCE-MATRIX.md) exercises these figures in both execution modes and publishes first-run and repeat-run measurements.

### Invariants (`checkPerfConsistency`)

`calls_vs_records`, `attempt_split`, `retries_vs_records`, `failures_vs_records`, `model_time_vs_records`, `phase_time_vs_records`: counters equal what the records give. `window_math`: model in flight ≤ model time ≤ model in flight × peak concurrency. `concurrency_unexplained`: model time above running time needs a peak concurrency above 1. `model_window_exceeds_running_time`, `browser_exceeds_running_time`, `running_exceeds_wall_time`, `waits_exceed_wall_time` (running time + plan approval wait), `server_time_exceeds_request_time`: each part fits inside what contains it. Timing tolerance: 50 ms + 1 %. A broken invariant shows as a warning in the Performance section and is listed, with its numbers, in the copied report.

### The owner's report (live, Qwen3:8b; not reproduced here)

Reported: 22.53 s task time, 38.30 s model time, 30.95 s generation, 4 model calls next to 3 call records, 2 retries. Before #245:

- **Task time without the current run.** `summarizePerformance` used `task.activeMs` as the task time, and the orchestrator adds a run's time to `activeMs` only when the run ends (`ExecutionOrchestrator.run`, `finally`). Model time (`model.totalMs`) grows per request. Read while a run was going (or after the worker died mid-run), the task time lacked the whole current run, here the execution run after plan approval, while model and generation time included it. With one request at a time, 38.30 s of model time cannot fit in 22.53 s of running time.
- **A counted request without a record.** The instrumented provider counted a request (`model.calls++`) before sending it, but wrote its record only when it settled. Read while a request was pending, or after the worker died mid-request, the counts showed one more call than records.
- **Retries mixed two kinds.** "Retries" added correction rounds and reasoning-budget retries (each its own request and record) to provider resends (inside one request, no record), and a record's outcome `retry` stood for either.

Now a request has its record from the moment it is counted, the running time includes the current run (`TaskRecord.runningSince`), recovery after a worker restart settles a lost request as aborted and counts the lost run up to the last save, and the two kinds of retry are reported apart.

### Regression benchmark (synthetic)

`npm run bench:telemetry` ([`tests/perf/telemetry-consistency.perf.test.ts`](../tests/perf/telemetry-consistency.perf.test.ts)): fake providers with controlled durations on a virtual clock, fake browser, Linux container. **Synthetic, not live.**

| Scenario | Wall s | Running s | Model time s | In flight s | Peak / mean concurrency | Requests (completed / failed / retried / resends) | Browser s | Violations |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A. Owner shape: overlap, 1 failed and retried | 25.00 | 25.00 | 28.00 | 24.00 | 2 / 1.17 | 4 (3 / 1 / 1 / 1) | 0.50 | none |
| A′. Owner report replayed as records (before #245) | 22.53 | 22.53 | 38.30 | 38.30 | 1 / 1.00 | 3 recorded, 4 counted | 0 | `calls_vs_records`, `retries_vs_records`, `concurrency_unexplained`, `model_window_exceeds_running_time` |
| B. Sequential via the orchestrator (budget retry, correction round, plan approval wait 7 s) | 27.04 | 20.04 | 20.00 | 20.00 | 1 / 1.00 | 5 (4 / 1 / 2 / 0) | 0 | none |
| B′. Same task, read during the summary request | 25.04 | 18.04 | 18.00 | 18.00 | 1 / 1.00 | 5, 1 in flight | 0 | none (before #245: task time 6 s, model time 16 s, 5 calls, 4 records) |
| C. Deterministic task, no model | 0.24 | 0.24 | 0 | 0 | 0 / – | 0 | 0.12 | none |

