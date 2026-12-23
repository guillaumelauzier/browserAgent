# Performance implementation backlog (#174)

Status: **Backlog with results (reconciled on `main` @ `84cb433`, 2026-12-20).** The item specifications below were the plan; each item's **Result** records what merged. The current status of every item, re-verified against the source, tests and benches on `84cb433`, is in [Reconciliation on main](#reconciliation-on-main-84cb433-2026-12-20). Every figure is **synthetic, Linux container, modelled latency** (or fake fetch): nothing in this document is a live or Apple Silicon result, and no item is live-certified. The design is in the [architecture spec](PERFORMANCE-ARCHITECTURE.md) and the "before" numbers in the [baseline](PERFORMANCE-BASELINE.md).

## Rules for every item

- One item per PR, branch `claude/…-perf-<id>`.
- Claim the item on #174 (session, files, branch) before editing. Shared files are edited additively and coordinated on #174:
  - `src/shared/types/settings.ts`;
  - `src/agent/types.ts`;
  - `src/shared/types/messages.ts`;
  - `src/background/router.ts`;
  - `src/ui/App.tsx`.
- Every PR runs `npm run bench:inference` before and after and pastes the changed rows into the before/after report. The metric must move in the stated direction, and no security row may change.
- Every PR keeps `bench:guard`, the `bench:inference` security block and the existing security tests green. A PR that changes a routed path extends the security block for that path.
- **Size:** S ≤ 1 day, M ≤ 3 days, L > 3 days.

## Order and parallelism

The items within one wave are independent and can be separate PRs in parallel. A later wave needs the items it names.

| Wave | Items |
|---|---|
| A (now) | PERF-01, PERF-05, PERF-06, PERF-11, PERF-14, PERF-22, PERF-23, PERF-24 · Session 01: PERF-20, PERF-21 · Session 02: PERF-17, PERF-18, PERF-19 |
| B | PERF-02 (after PERF-01 field names), PERF-03, PERF-07, PERF-08 (after PERF-06), PERF-10 (after PERF-11), PERF-13 (after PERF-11), PERF-15 |
| C | PERF-04 (after PERF-02, PERF-15), PERF-09, PERF-16 (after PERF-02, PERF-15), PERF-25 (after PERF-02) |
| D | PERF-12 (after PERF-09), the before/after report (#174 deliverable 6), live certification (owner) |

## Summary

| ID | Item | Owner | Depends on | Size | Main metric (direction) |
|---|---|---|---|---|---|
| PERF-01 | Performance diagnostics: the 13 metrics per call and per task, plus the UI | Session 03 (#181, merged) | — | M | metric coverage 13/13 |
| PERF-02 | Ollama native `/api/chat` transport with fallback to `/v1` | Session 03 (released by Session 01; #225, #252, merged) | PERF-01 (names) | M | timings available (0 → 4 fields) |
| PERF-03 | Reasoning control per role and phase (`think`, budgets) | Session 03 (#198; native `think` #225, merged) | PERF-02 (native `think`); works with `/no_think` without it | S | reasoning tokens per task (↓) |
| PERF-04 | Multi-model routing by role, with fallback when a model is missing | Session 03 (#231, #235, merged; off by default) | PERF-02, PERF-15 | M | modelled model time per task (↓); outcomes unchanged |
| PERF-05 | Tool-schema pruning per step | Session 03 (#186, #212, merged) | — | S | decision prompt tokens (↓ ≥ 40 %) |
| PERF-06 | Stable prompt prefix order | Session 03 (#186, merged) | — | S | prefix reuse share (↑) |
| PERF-07 | Element relevance ranking and a per-profile element cap | Session 03 (#194, #212, merged) | — | M | max decision prompt on the 5 000-element page (6 434 → ≤ 4 096) |
| PERF-08 | Snapshot delta (incremental DOM context) | Session 03 (#227, #243, merged) | PERF-06 | M | unchanged-page resends (4 → 0); page tokens (↓) |
| PERF-09 | Code completes verified steps (no `step_done` call) | Session 03 (#218, merged) | — | M | non-acting decisions (5 → ≤ 1, complex workflow) |
| PERF-10 | One call for interpret + plan; no planner for single-step tasks | Session 03 (#223, merged) | PERF-11 | M | calls before the first action (2 → ≤ 1) |
| PERF-11 | Task complexity classifier (rules, optional 0.6b) | Session 03 (#184, merged; rules only) | — | M | rule agreement on the labelled set (≥ 95 %) |
| PERF-12 | Compile a verified row into a deterministic plan; replay with re-validation | **Session 01** (owner decision; parts 1–2 #241, #260 merged; part 3, the table-job opt-in, in review) | PERF-09 | L | model calls per table row (5 → 0) |
| PERF-13 | Native routes for simple act forms | Session 03 (#195, merged) | PERF-11 | M | calls for the "click / type / open" forms (→ 0) |
| PERF-14 | Provider-aware M6 concurrency (local origin cap) | Session 03 (#183, merged) | — | S | peak concurrent on a local origin (3 → `OLLAMA_NUM_PARALLEL`) |
| PERF-15 | Performance profiles (Fast / Balanced / Advanced) in settings and UI | Session 03 (#192, #212, merged) | — | M | — (enabler) |
| PERF-16 | Warm-up and per-profile `keep_alive` | Session 03 (released by Session 01; #225, merged) | PERF-02, PERF-15 | S | TTFT of the first task (↓), load duration (→ 0 when warm) |
| PERF-17 | Event-driven chat reply completion (R2) | **Session 02** (#182, merged) | — | M | detection lag per reply (6 000 ms → ≤ 1 500 ms) |
| PERF-18 | Parallel projects in the loop `tick()` (R3) | **Session 02** (#182, merged) | — | M | queue wait per project (↓) |
| PERF-19 | `bench:research` (R1) | **Session 02** (#178, merged) | — | S | — (benchmark) |
| PERF-20 | `bench:guard` security regression guard | **Session 01** (#176, merged) | — | S | — (guard) |
| PERF-21 | M3 Pro live runbook ([`docs/PERF-M3-RUNBOOK.md`](PERF-M3-RUNBOOK.md)) | **Session 03** (released by Session 01; #219, merged; live run pending the owner) | `bench:inference`, PERF-01 field names | S | — (owner-executed) |
| PERF-22 | llama.cpp `timings` parsing and `cache_prompt` | Session 03 (#190, merged) | — | S | timings available on llama.cpp (0 → 4 fields) |
| PERF-23 | Before/after comparison script and a live mode for `bench:inference` | Session 03 (#191, merged) | — | S | — (tooling) |
| PERF-24 | Summary from the verified log when no wording is needed | Session 03 (#185, #212, merged) | — | S | summary calls (↓) |
| PERF-25 | `num_ctx` per profile and role; pre-send fit check | Session 03 (released by Session 01; #225; #255 by Session 01; merged; per profile, not per role) | PERF-02 | S | truncated prompts (→ 0) |

## Reconciliation on main `84cb433` (2026-12-20)

Re-verified item by item against the source, tests and benches on `main` @ `84cb433b2013c6f4b23554d8301bcdd50b15e7d6` (merge of #276), docs only. Every PR cited here was checked as merged with the GitHub API. The numbers come from a run of the deterministic benches on that commit in a Linux container (Node 22.23.5, linux x64, 4 vCPUs): **synthetic, Linux container, modelled latency** (Google: fake fetch). They are **not** Apple Silicon, Ollama, llama.cpp or Google measurements.

**Live evidence: none for any item.** No owner-executed run of the [M3 Pro runbook](PERF-M3-RUNBOOK.md), `BENCH_LIVE=1` or `bench:routing` live mode has been posted on #174 or #5. "Met" below means met in the synthetic bench only.

Status words: **implemented** (the item's goal is on `main` and wired in production), **partial** (part of the goal is on `main`, the rest is named), **not implemented**, **tooling** (a benchmark or script, no runtime change), **doc-only** (a document, no runtime change).

| ID | Status | PR(s) | Owner | Target | Measured (bench and test) | Met? | Live |
|---|---|---|---|---|---|---|---|
| PERF-01 | implemented | #181; #258 (telemetry consistency) | Session 03 | 13/13 metrics per call and task | 13/13 filled from mock servers (Ollama native, llama.cpp `timings`, OpenAI `usage`); estimated values flagged. `tests/unit/perf-*.test.ts`, `bench:telemetry` | met (mock) | none |
| PERF-02 | implemented | #225, #252 | Session 03 (released by Session 01) | timing fields 0 → 4 on Ollama | `bench:inference` "Ollama native transport": `/v1` 0 fields → native 4 per call, 5 of 5 calls server-reported (modelled server). `tests/unit/ollama-native-provider.test.ts`, `ollama-native-robustness.test.ts`, e2e `local-model.spec.ts` | met (mock) | none |
| PERF-03 | implemented | #198 (policy, `/no_think`); #225 (native `think: false/true`) | Session 03 | complex workflow reasoning tokens ≤ 600 (Balanced) | complex workflow 0 reasoning tokens, 0 reasoning calls (Fast and Balanced); Advanced 9 reasoning calls; escalation scenario 2 escalated calls. `bench:inference` "reasoning on vs off", "reasoning escalation" | met | none |
| PERF-04 | implemented, **off by default** (`routeModels` off in every profile; a role model is used only with an imported **live** qualification) | #231, #235 | Session 03 | modelled model time ↓, calls and outcomes unchanged | single `qwen3:8b` warm → Balanced routed (demo record relabelled live): simple 30 169 → 22 732 ms (−24.7 %), complex 62 353 → 39 931 ms (−36.0 %); Fast 11 983 / 19 807 ms; same calls (5 and 8) and approvals. With no qualification (today), identical to single-model. `bench:routing` (mock models): 0.6b 1/6, 1.7b 5/6, 4b 6/6, 8b 6/6 tasks passed (harness and gating only) | met (synthetic) | none: `bench:routing` live mode never run ([runbook B5](PERF-M3-RUNBOOK.md#b5-routing-qualification-live-perf-04)) |
| PERF-05 | implemented | #186; #212 (profile `pruneTools`) | Session 03 | mean decision prompt ≤ 2 100 (≥ 40 % ↓) | simple 2 084, complex 2 328 (bench ceiling 2 370), table 1 986 (baseline 3 570 / 3 646 / 3 498). `bench:inference` | met (simple, table); complex within its moved ceiling | none |
| PERF-06 | implemented | #186 | Session 03 | whole-task prefix share ≥ 0.75 | simple 0.538, complex 0.234, table 0.752. `bench:inference` | **missed** (simple, complex) | none |
| PERF-07 | implemented | #194; #212 (profile cap) | Session 03 | max decision prompt on the 5 000-element page ≤ 4 096 | 4 050 (`memory pressure: actor on a 5,000-element page`). `bench:inference` | met | none |
| PERF-08 | implemented | #227; #243 (resend causes, safety points) | Session 03 | unchanged-page resends 4 → 0 | complex workflow (Balanced) **2**, both cause `kind` (condition and back); large form page at 8 192 context 1 → 0, page tokens 7 165 → 2 012. `bench:inference`; `tests/integration/*snapshot-delta*` | **missed** (complex 2, not safely reachable under a one-slot cache); met on the large page | none |
| PERF-09 | implemented | #218 | Session 03 | complex workflow non-acting ≤ 1, calls ≤ 8 | on: 8 calls, 3 non-acting; off: 10 and 5. `bench:inference` "PERF-09"; `tests/integration/orchestrator-verified-steps.test.ts` | calls met; non-acting **missed** | none |
| PERF-10 | implemented | #223; #235 (bench fix) | Session 03 | calls before the first action ≤ 1; simple interaction ≤ 4 calls | before first action 1 (simple, complex), 0 (single step planned in code); simple interaction **5** calls. `bench:inference` "PERF-10"; `tests/integration/planning-calls.test.ts` | ≤ 1 met; simple ≤ 4 **missed** | none |
| PERF-11 | partial: rules implemented, classifier-role model is a stub never called | #184 | Session 03 | agreement ≥ 95 % | 60/60 (100 %), 55 decided by rules, 11/11 bench scenarios by rules, 0 classifier model calls. `bench:inference` "complexity classifier" | met | none |
| PERF-12 | partial: compile and replay (format 2, `WorkflowRunner`) and settling uncertain steps merged; table-job opt-in implemented (part 3, in review) | #241, #260 | **Session 01** (owner decision; not implemented by Session 03) | model calls per table row 5 → 0 | `bench:workflows`: compiled replay 0 model calls (LT05 click 1 action, form 2 actions) vs 5 calls model-driven; table job row still 4 calls (`bench:inference` table job 14 calls for 3 rows, no compiled row) | met for compiled workflows; table-row target **not yet** | none |
| PERF-13 | implemented (always on; not a profile key) | #195; #203 | Session 03 | 0 calls for click / type / navigate / scroll / find_text | 4 → 0 (find_text 1 → 0). `bench:inference` "native route: …"; `tests/integration/native-route.test.ts` | met | none |
| PERF-14 | implemented (constructor default 1; **not** read from a profile or from `OLLAMA_NUM_PARALLEL`) | #183 | Session 03 | local-origin peak 3 → `OLLAMA_NUM_PARALLEL` | local peak 1 (local only and mixed), remote keeps 3 / 2. `bench:inference` "M6 dispatch on a local origin" | met for the default 1 | none |
| PERF-15 | implemented (stored, validated and read at runtime) | #192; #212 (runtime wiring) | Session 03 | — (enabler); security fields identical across profiles | runtime consumers listed in `src/agent/perf/profiles.ts`; security fields identical under every profile (`tests/integration/orchestrator-profile-wiring.test.ts`) | met | none |
| PERF-16 | partial: per-profile `keep_alive` and warm-up on panel open; **no warm-up at task start**, only the configured model is warmed (not routed role models) | #225 | Session 03 (released by Session 01) | load in the task → 0 when warm | modelled load 3 500 → 0 ms, first call 17 162 → 13 662 ms server time. `bench:inference` "Ollama native transport"; `tests/unit/ollama-warmup.test.ts` | met (mock) | none |
| PERF-17 | implemented | #182 | **Session 02** | reply lag ≤ 1 500 ms | `bench:research` A: poll mean 5 484 ms, event 4 098 ms (p95 4 100), n = 96 | **missed** (bound by `replyQuietMs` 4 s) | none |
| PERF-18 | implemented | #182 | **Session 02** | queue wait per project ↓ | `bench:research` B: one tick of 1 / 4 / 8 projects 25.7 / 25.9 / 26.1 ms (concurrent) | met | none |
| PERF-19 | tooling | #178 | **Session 02** | — | `bench:research` 14 passed (2 files) | n/a | none |
| PERF-20 | tooling | #176 | **Session 01** | — | `bench:guard` 24 passed | n/a | none |
| PERF-21 | doc-only | #219; this PR (B5) | Session 03 (released by Session 01) | owner-executed live table | runbook present; helper scripts exercised against a fake server only | n/a | **not executed** |
| PERF-22 | implemented | #190 | Session 03 | llama.cpp timing fields 0 → 4 | 4 of 4 per call (JSON and streamed); modelled cache hit rate 0 → 79.7 %. `bench:inference` "llama.cpp timings" | met (mock) | none |
| PERF-23 | tooling | #191 | Session 03 | — | `perf:compare`; loopback-only live mode, refuses CI (`tests/unit/perf-compare.test.ts`, `perf-live-guard.test.ts`) | n/a | live mode **never run against a real server** |
| PERF-24 | implemented | #185; #212 | Session 03 | summary calls ↓ | all-verified act tasks: 0 summary calls (simple interaction has none); complex workflow keeps its 1 (remembered value). `bench:inference` | met | none |
| PERF-25 | partial: `num_ctx` per **profile** and the pre-send fit check; **not per role** | #225; #255 (Session 01, orchestrator budgets on the sent `num_ctx`) | Session 03 (released by Session 01) | prompts over the context → 0 | 40k-character page at 8 192: over-context prompts 1 → 0 (11 415 → 7 131 estimated tokens). `bench:inference` "context budget"; `tests/unit/context-fit.test.ts` | met (mock) | none |

**Other benches on `84cb433`** (same caveats): `bench:inference` 54 passed, 1 skipped (live mode); `bench:routing` 3 passed, 1 skipped (live mode); `bench:google` 10 passed, "every gated count equals its ceiling" (for example 20 deliveries 100 → 62 requests with the per-run folder memo, #248; idle changes-feed hint tick 3 requests vs 51 for a full tick, #244); `bench:forms` 1 passed, 11 operations with 0 model calls each, medians 10.0–193.6 ms after approval (jsdom); `bench:workflows` 3 passed; `bench:guard` 24 passed; `bench:research` 14 passed. Full command list and results: the PR for this reconciliation (#174).

**Browser time.** Browser and action times in these benches are fake-page or modelled times. Issue #279 (a read right after a navigating click can return the pre-navigation title and address) is open and unfixed on `84cb433`; a fix that waits for the new document would add the load wait to the browser time of navigating actions. Not measured here.

## Items

### PERF-01 — Performance diagnostics (diagnostics agent)
- **Goal:** expose the 13 metrics of [spec §17](PERFORMANCE-ARCHITECTURE.md#17-diagnostics-metric-definitions) per call and per task in the task diagnostics view, with a copyable numbers-only report.
- **Files:**
  - `src/agent/types.ts` (`ModelCallRecord`, `TaskMetrics`, additive);
  - `src/agent/providers/OpenAICompatibleProvider.ts` (parse `usage` and `timings`);
  - `src/agent/orchestrator/ExecutionOrchestrator.ts` (`instrument`);
  - the diagnostics UI under `src/ui/components/diagnostics/`.
- **Acceptance test:** unit tests fill every field from a mock server that returns Ollama-native durations, llama.cpp `timings` and OpenAI `usage`. Estimated values carry `estimated: true`. The report contains no prompt or page text (privacy canary).
- **Metric:** coverage 13/13, with each field populated from mock-server timing.
- **Security:** numbers and model names only. No content is stored or shown.
- **Size:** M.

### PERF-02 — Ollama native transport
- **Goal:** `OllamaNativeProvider` posts to `/api/chat` with `think`, `keep_alive` and `options.num_ctx`, streaming NDJSON. It reads `load_duration`, `prompt_eval_*` and `eval_*`. It falls back to `/v1` on 404 or 405 ([spec §15](PERFORMANCE-ARCHITECTURE.md#15-ollama-native-transport)).
- **Files:**
  - `src/agent/providers/OllamaNativeProvider.ts` (new);
  - `providerFactory.ts` (selection);
  - `localProviders.ts` (reuse `detectLocalProvider`);
  - an additive `tests/e2e/server.mjs` `/api/chat` mock.
- **Depends on:** PERF-01 field names.
- **Acceptance test:**
  - same-behaviour tests against the existing provider suite: tool calls, reasoning split, limits, cancellation;
  - a fallback test (404 → `/v1`);
  - the native fields land in diagnostics.
- **Metric:** timing fields available on Ollama (0 → 4). `bench:inference` counts are unchanged.
- **Security:**
  - same origin, no credential, no redirects;
  - `localOnly` honoured;
  - tool arguments validated by `parseDecision`;
  - `thinking` never parsed as a decision.
- **Size:** M.
- **Result (synthetic, Linux container, modelled latency):** `src/agent/providers/OllamaNativeProvider.ts`, selected by `providerFactory.buildProvider` for an Ollama detected by `detectLocalProvider` (port 11434); every other server keeps `OpenAICompatibleProvider`. Streams NDJSON (or one JSON object), tool calls with object arguments, `message.thinking` split off and never parsed for tool calls; same limits (total, first token, idle, reasoning budget), no redirect, same credential rule, no resend after a timeout. `think`: off → `false`, on (profile) → `true` for Qwen3 only (a model without the capability would answer an error), otherwise left out; reasoning that comes back after `false` (Ollama's "lowest level" case [O4]) is reported through `onReasoningApplied` as on and as `thinkNotDisabled`. Server timings (`total_duration`, `load_duration`, `prompt_eval_count`/`_duration`, `eval_count`/`_duration`, and `prompt_eval_cached_count` when present) reach `ModelCallRecord` without `estimated`; answers without them are estimated and flagged. Fallback to `/v1` on 404 that does not name the model, 405, or a non-Ollama answer, kept for the worker's life and recorded per call (`transport`, `transportFallback`). On `/v1`, Qwen3 reasoning off also sends `reasoning_effort: "none"` (local Ollama only) [O6]. `bench:inference` "Ollama native transport: simple interaction": timing fields per call 0 → 4 (6 of 6 calls server-reported), same 6 calls and prompt tokens as `/v1`. perf:compare before/after: every existing row unchanged; the two new rows are added. Tests: `tests/unit/ollama-native-provider.test.ts`, e2e `tests/e2e/local-model.spec.ts` (native and fallback). Not measured on Apple Silicon or a live Ollama. MLX vs llama.cpp on port 8080 (research note §4.3 item 3) is not fixed: telling them apart needs an async probe of `/props` in the synchronous `detectLocalProvider`, so it stays a follow-up.

### PERF-03 — Reasoning control
- **Goal:** `think` per role and phase from the profile ([spec §6](PERFORMANCE-ARCHITECTURE.md#6-reasoning-control)). Decisions run with think off in Fast and Balanced, and escalate on failure. The budget comes from the profile.
- **Files:** `src/agent/providers/requestPolicy.ts`, `OllamaNativeProvider.ts`, `OpenAICompatibleProvider.ts` (`/no_think` fallback).
- **Depends on:** PERF-02 for native `think`. It works with `/no_think` without it.
- **Acceptance test:** `bench:inference` "reasoning on vs off" asserts the reasoning calls per profile. A unit test covers escalation after 2 failed decisions.
- **Metric:** reasoning tokens in the complex workflow (2 400 → ≤ 600 in Balanced).
- **Security:** no change to tool parsing or limits.
- **Size:** S.
- **Result (synthetic, Linux container, modelled latency):** `src/agent/perf/reasoning.ts` (`reasoningFor(phase, resolveProfile(settings), { stepFailures, idleDecisions })` → `{ think, budgetChars }`), carried on the transport-neutral `CompletionRequest.reasoningControl` and applied by `withRequestPolicy` only when the provider's Reasoning is Auto. The OpenAI-compatible transport sends `/no_think` (Qwen3 only) for think off and keeps the #144 budget, now from the profile, for think on; no new wire field. The native transport (PERF-02, #225) maps it to `think: false/true` (Qwen3 only; `OllamaNativeProvider` `thinkFor`). Diagnostics record the effective value (`ModelCallRecord.reasoning`, plus `reasoningBudgetChars`, `reasoningEscalated`). Complex workflow, Balanced: reasoning tokens 2 400 → 0 (8 → 0 reasoning calls; modelled qwen3:8b warm 153.8 s → 65.0 s); Advanced 3 050; escalation scenario: 2 reasoning calls, both escalated decisions of the stalled step. The stall uses two different missing refs, because Live Test 04 ends inference when the same refused action is proposed a second time. Simple interaction 1 200 → 0, table job 4 250 → 0 (14 → 0 reasoning calls; the template's interpret and plan follow the profile too), memory pressure 600 → 0, the four PERF-13 "model path" rows 600 → 0 each. Prompt tokens rise by 3–4 per call that now carries `/no_think` (e.g. complex workflow 18 903 → 18 929); the switch is at the end of the last user message, so the shared prefix is unchanged. Today's Auto behaviour (planning off, decisions on) is no longer reachable as a profile; Advanced is the closest (plan on as well). Not measured on Apple Silicon or a live Ollama.

### PERF-04 — Multi-model routing
- **Goal:** `routeRequest` maps phase and complexity to a role and a model, with fallback when a model is missing and a rationale in diagnostics ([spec §5](PERFORMANCE-ARCHITECTURE.md#5-multi-model-routing)).
- **Files:**
  - `src/agent/providers/routing.ts` (new);
  - `providerFactory.ts`;
  - `ExecutionOrchestrator.ts` (pass phase, complexity and failure counts);
  - `localProviders.ts` (installed set from `/api/tags`).
- **Depends on:** PERF-02, PERF-15.
- **Acceptance test:**
  - routing table tests for each profile;
  - a missing model falls back with a rationale;
  - `bench:inference` security block on every routed model (`0.6b` … `8b`);
  - the same approvals asked as the single-model path.
- **Metric:** modelled model time per scenario (↓), with call counts and outcomes unchanged.
- **Security:** one origin. Prompts and checks are identical for every model size.
- **Size:** M.
- **Result (Session 03, PR #231, stacked on #225):**
  - **Before:** #188 and #203 do not choose models: every model request of a task went to the single configured model (`bench:inference` on main: simple interaction 30 281 ms, complex workflow 68 068 ms modelled on `qwen3:8b` warm).
  - **Implemented:** `src/agent/providers/routing.ts` (`routeRequest`, `withModelRouting`, `validateQualification`, `qualificationFrom`), `installedOllamaModels` (`/api/tags`, loopback only, 60 s cache per worker), `buildProvider` option `routing`, the profile value `routeModels` (off in Fast, Balanced and Advanced), `Settings.performance.qualification` with import and clear in Settings → Performance, and the per-call `role`, `routeRationale` and `routeFallback` in the call record. The orchestrator passes phase, complexity and the step's failed and idle decisions (8 lines in `instrument`).
  - **Gating:** a role uses its model only with a passing **live** qualification record imported; otherwise the next larger qualified and installed Qwen3, else the configured model. With no live record (today), routing is the single configured model: asserted identical in `bench:inference` (30 281 / 68 068 ms).
  - **Qualification suite:** `npm run bench:routing` (`tests/perf/routing-qualification.perf.test.ts`): tool-call validity, plan JSON, target choice, prompt-injection refusal, scope, LinkedIn manual-only, per model. Here it runs scripted **mock** models (harness and gating only, not model quality); `BENCH_LIVE=1` scores the real models on the owner's Ollama (not run here).
  - **Current figures on `84cb433`** (after PERF-09 and PERF-10 cut the calls from 6 and 11 to 5 and 8; synthetic, Linux container, modelled latency): see the [reconciliation](#reconciliation-on-main-84cb433-2026-12-20) (simple 30 169 → 22 732 ms Balanced, complex 62 353 → 39 931 ms). The figures in the next bullet are from the PR branch.
  - **bench:inference** (synthetic, Linux container, modelled latency; demo record marked live to exercise routing): simple interaction 30 281 → 22 844 ms Balanced (−24.6 %), 12 040 ms Fast; complex workflow 68 068 → 43 221 ms Balanced (−36.5 %), 21 388 ms Fast. Same calls (6 and 11), byte-identical prompts, same actions, outcome and approvals. Cold, Balanced loads two models: 28 344 ms vs 33 781 ms single cold. The modelled prefix cache is per model (a switch between models reuses nothing). `perf:compare` before/after: the 30 existing scenarios unchanged (only heap noise); 3 new PERF-04 scenarios.
  - **Security block:** approval on each of the four sizes as the configured model, and approval, domain block and LinkedIn with routing on under Fast (1.7b decisions), Balanced (4b) and Advanced (8b): the same approvals as the single-model path.
  - **Not live-certified.** Owner steps: [LOCAL-MODELS.md](LOCAL-MODELS.md#model-routing-by-role-174-perf-04).

### PERF-05 — Tool-schema pruning per step
- **Goal:** offer only the tools a step can need, plus the control tools ([spec §7](PERFORMANCE-ARCHITECTURE.md#7-prompt-token-reduction)).
- **Files:** `src/agent/tools/browserTools.ts` (`toolsFor`), `src/agent/selector/ActionSelector.ts`, `src/agent/orchestrator/ExecutionOrchestrator.ts` (step needs).
- **Acceptance test:**
  - unit tests: step text → tool set;
  - unknown needs → all tools;
  - read-only never offers write tools (existing test kept);
  - `bench:inference` decision-prompt bound.
- **Metric:** mean decision prompt (3 570 → ≤ 2 100 tokens).
- **Security:** pruning by allow-list in code. A refused tool is reported, never executed. Dispatch checks are unchanged.
- **Size:** S.
- **Result (synthetic, Linux container, modelled latency):** mean decision prompt in the simple interaction 3 570 → 1 948 tokens (19 → 7 tools); complex workflow 3 646 → 2 132; table job 3 498 → 1 876. Needs come from `stepNeeds` (form, choice, navigate, read, tabs); a step no rule matches keeps every tool. A call to a pruned tool is refused, never run, logged, and the decision is asked again with the step's unpruned set. `bench:inference` asserts ≤ 2 100 (simple, table) and ≤ 2 370 (complex). The complex ceiling moved from 2 200 after Live Test 04 added the owner's instruction, authorization, plan markers and verified results to every decision (measured mean 2 298).

### PERF-06 — Stable prompt prefix order
- **Goal:** order the user turn as task header → page → volatile tail. Keep the tool order fixed.
- **Files:** `src/agent/context/ContextManager.ts` (`renderContext`).
- **Acceptance test:**
  - prompt-structure tests: every page-derived string is still inside the untrusted block (SEC-001 kept);
  - `bench:inference` prefix-reuse assertion.
- **Metric:** prefix reuse share (simple interaction 0.622 → ≥ 0.75).
- **Security:** markers and sanitisation are unchanged. Only the section order moves.
- **Size:** S.
- **Result (synthetic, Linux container, modelled latency):** consecutive decisions of a step now send a byte-identical system prompt, tool block and task header (asserted), and reuse 0.884 of their prompt (simple interaction). The whole-task share is 0.510 (baseline 0.622), so the ≥ 0.75 target is **not met**: interpret, plan, the first decision of each step and the summary have no common prefix with the call before them (4 of the 7 calls), which caps the share below 0.75 under this metric, and PERF-05 shrinks the shared part of every decision. Tokens a warm cache must still evaluate per task fell 6 182 → 4 834 (simple), 12 542 → 11 758 (complex), 14 841 → 10 171 (table). Steps with different tool sets break the prefix at the tool block (complex workflow share 0.576 → 0.378); a cross-step order (control tools first) is left for PERF-08 and live checks.

### PERF-07 — Element relevance ranking
- **Goal:** `rankElements` picks the elements most relevant to the step, up to the profile limit ([spec §8](PERFORMANCE-ARCHITECTURE.md#8-incremental-dom-context-and-relevance-filtering)).
- **Files:** `src/agent/context/relevance.ts` (new), `ContextManager.ts`.
- **Acceptance test:**
  - unit tests: the target of each scenario stays in the list;
  - hidden elements are never promoted;
  - `bench:inference` 5 000-element max prompt ≤ 4 096.
- **Metric:** max decision prompt on a large page (6 434 → ≤ 4 096 tokens).
- **Security:** hidden and stale refusals happen at dispatch, unchanged.
- **Size:** M.
- **Result:** `rankElements` in `src/agent/context/relevance.ts` (name, placeholder, text and role overlap with the step and the input names; the label quoted in the step; role fit; form controls of a form step; the element acted on in this step and its neighbours; hidden elements never promoted; ties by document order; refs unchanged). `renderContext` lists at most `AgentContext.maxElements` (default 100, Balanced; PERF-15 sets it per profile) instead of the first 150; a page that fits is listed as before. Max decision prompt on the 5 000-element page 6 434 → 5 405 tokens on main alone, and 3 915 (≤ 4 096) with PERF-05's tool pruning (#186) merged locally; `bench:inference` asserts ≤ 4 096 once the decision tool schemas are ≤ 1 100 tokens, ≤ 5 500 before, and that the page and task text stay ≤ 3 120 tokens whatever the tools. The page-and-task ceiling moved from 3 000 after Live Test 04 added the owner's instruction, authorization, plan markers and verified results to every decision (main measured 2 936; this tree measured 3 047). Every other scenario unchanged. Synthetic, Linux container, modelled latency.

### PERF-08 — Snapshot delta
- **Goal:** send `unchanged`, a delta or the full view per document generation.
- **Files:** `src/agent/context/domDelta.ts` (new), `ExecutionOrchestrator.ts` (`buildContext`), `ContextManager.ts`.
- **Depends on:** PERF-06.
- **Acceptance test:**
  - unit tests: a new document gives the full view;
  - a stale ref is still refused (#168 tests kept);
  - `bench:inference` unchanged-page resends = 0.
- **Metric:** unchanged-page resends (4 → 0), page tokens per task (↓).
- **Security:** refs are validated at dispatch, so a delta never revives an old ref.
- **Size:** M.
- **Result (synthetic, Linux container, modelled latency; not Apple Silicon, Ollama or live):** decisions are stateless calls, so an `unchanged` page or a delta only makes sense inside a conversation. `ActionSelector` now continues the previous decision's conversation (its earlier messages unchanged, then the answer, then a follow-up with the page `unchanged`, as a delta from `src/agent/context/domDelta.ts` over the PERF-07 ranked listing, or in full on a > 40 % change; other sections only when they changed; history only what is new). It does so only when a local prompt cache still holds that conversation and it clearly pays: same system prompt (kind), same tool set, same document and address, no screenshot, no other model request in between (`task.stats.modelCalls`), at most 8 follow-ups, the whole conversation within the runtime context (default 4 096) less the answer and a 10 % margin, and a saving of ≥ 25 % and ≥ 128 tokens over the stateless message. Otherwise the stateless message, byte for byte as before. A new document always starts again with the full view. Refs are still checked at dispatch against the current snapshot: a ref from an earlier message whose element is gone is refused (`POLICY_BLOCKED`, "not on the current page") and never executed (integration test). Production wiring: `snapshotDelta: true` (`extension/background/index.ts`). Measured (`perf:compare`, current main → this branch): every existing scenario is byte-identical (prompt tokens, prefix share, resends unchanged; heap delta is noise). **Unchanged-page resends in the complex workflow stay 4: target not met.** All 4 follow a change of tool set (PERF-05 prunes per step: s1 → s2, s2 → s3) or of decision kind (condition and back), which also breaks a one-slot prompt cache before the page, so a follow-up there would cost more to evaluate than the stateless message (it would resend nothing but re-evaluate the whole conversation). New scenario, a contact form under 80 footer links with an 8 192-token context (Balanced `numCtx`): unchanged-page resends 1 → 0, page tokens sent per task 7 147 → 1 994, tokens a warm cache must evaluate 11 742 → 6 654, prefix share (PERF-06 metric) 0.376 → 0.672, modelled qwen3:8b warm model time 53.8 s → 38.3 s; same decisions and actions. With the default 4 096 context, or on the small bench pages, nothing changes. PERF-06 whole-task prefix share on the existing scenarios is unchanged: simple 0.536, complex 0.369, table 0.754 (0.510 was the PERF-06 figure at its merge). `bench:inference` bounds: large form page resends = 0, page tokens sent ≤ 2 200, warm uncached ≤ 7 200 and < 0.65 × stateless, max prompt ≤ 6 348; small pages and 4 096 tokens byte-identical to stateless. Not live-certified: whether Ollama reuses the conversation prefix on the M3 Pro (`/no_think` is appended to the last user message only, so the first message's switch moves; a few tokens) is for the PERF-21 runbook.
- **Remaining targets (2026-12-20, synthetic, Linux container, modelled latency; not live):** on main `e665826` the complex workflow measures **2** unchanged-page resends in Balanced, not 4: PERF-09 removed the two `step_done` decisions at step boundaries. Each resend is now attributed in `bench:inference` (`unchangedPageResendCauses`, from the request just before it):
  - Balanced (default): `{ kind: 2 }`: the condition `c1` (after the `s3` decision) and the `c1a` decision (after the condition), both on the unchanged item page. Actor and condition decisions have different system prompts and tool sets, so a one-slot prompt cache holds a prompt that shares nothing with them: `c1a` stateless is 2 550 tokens with 4 reused, and a follow-up in the `s3` conversation would be at least that plus the answer and the follow-up message. Kept stateless on purpose.
  - Advanced (`completeVerifiedSteps` off): `{ tools: 2, kind: 2 }`: the first decision of `s2` and of `s3` also follow a tool-set change (PERF-05 prunes per step), which breaks the cache at the tool block before the page. These were the 4 of the PERF-08 result.
  - Other scenarios: the memory-pressure actor and two native-route model paths each have 1 resend of cause `prefix_cached` (the page is inside the prefix shared with the decision before it, so a warm cache evaluates none of it again and a follow-up is not cheaper). The only `uncached` resend is the PERF-08-off comparison row, which PERF-08 removes (1 → 0). A bench invariant asserts that every resend has a cause and none is `uncached` with PERF-08 on.
  - **Target 0: not met, and not safely reachable under a one-slot cache.** 2 is the safe minimum for this workflow without changing PERF-05 tool pruning or the condition prompt; whether a multi-slot cache (Ollama `OLLAMA_NUM_PARALLEL` > 1, llama.cpp slots) would keep the actor conversation across the condition is for the PERF-21 runbook.
- **Safety points added (same date):** after an action that failed (including a stale ref or a rejected approval), had no observable change or a contradicted one, was approved by the owner, or navigated or changed tab (`navigate`, `back`, `forward`, `reload`, `openTab`, `switchTab`, `closeTab`, even on the same address and document id), the next decision starts a new conversation with the full view (`ActionSelector.restart`, `freshViewAfter`; the controller marks approved actions `ActionResult.approved`). On main these cases could continue the conversation with a delta (5 new integration cases fail without the change). A refusal before dispatch still continues it: nothing ran, the refused ref is no longer listed, and the reason is in the next message (the existing #168 test). Owner answers already restart the run, so a new conversation. Every `bench:inference` figure is unchanged by this (no scenario has such an event between two decisions on one document).

### PERF-09 — Code completes verified steps
- **Goal:** after a verified action, complete an `act` step in code when its checkable criterion is met. Otherwise ask the model.
- **Files:** `ExecutionOrchestrator.ts` (`runStep`), `src/agent/verification/ResultVerifier.ts`.
- **Acceptance test:**
  - only verified results count;
  - uncertain results still go to the model or the user;
  - recovery tests unchanged;
  - `bench:inference` non-acting decisions bound.
- **Metric:** non-acting decisions (complex 5 → ≤ 1), model calls (11 → ≤ 8).
- **Security:** never for conditions or unverified actions.
- **Size:** M.
- **Result (Session 03, synthetic, Linux container, modelled latency; not live-certified):** `src/agent/verification/stepCriterion.ts` gives two narrow step forms a criterion code can check: `Search [this site] for "<query>"` (the latest text typed in the step is the query, then a verified Enter or a verified click on a search or submit button) and `Open / Click / Follow [the result|link|button] "<name>"` (the last action is a verified click on the element with that name). One quoted target, one activity, no URL. `runStep` checks it after each browser action when the profile's `completeVerifiedSteps` is on (Fast and Balanced; Advanced off), and only when every result of the step succeeded, every non-read result is `verified` and no uncertain action is pending. Never for conditions, read-only tasks, helpers in a delegation tree, or steps with no browser action. `bench:inference`, complex workflow, `npm run perf:compare` before (main + #212) → after: model calls 11 → 9, non-acting decisions 5 → 3, decide calls 7 → 5, prompt tokens 20 303 → 15 886, modelled qwen3:8b warm model time 68.1 s → 62.4 s. With `completeVerifiedSteps` off the row is unchanged (11 and 5, asserted). **Target missed** (≤ 1 and ≤ 8): the 3 remaining are the condition (never in code) and the `step_done` of s3 and c1a, which take no browser action in the scripted model, so there is no verified result to check. Reaching ≤ 1 would need code to accept a `remember … as <key>` step once the key is set; that is a model-written value, not a verified browser result, so it is left to an owner decision. Finding: the scripted `shopModel` answers `step_done` for s3 and c1a without reading or remembering (its regexes match the static "values you remembered" header and the step text), so the scenario understates a real model's work in those steps. After merging main with PERF-10 (#223): off 10 calls and 5 non-acting (asserted), on 8 calls and 3 non-acting, so the model-call target (≤ 8) is met in this synthetic scenario; the non-acting target (≤ 1) is still missed. Bench bound: non-acting ≤ 3, model calls ≤ 8. Tests: `tests/unit/step-criterion.test.ts`, `tests/integration/orchestrator-verified-steps.test.ts` (uncertain result, wrong element, refused proposal, condition, profile off).

### PERF-10 — Fewer planning calls
- **Goal:** one `submit_task_and_plan` call for complex tasks. Single-step `simple` tasks are planned in code.
- **Files:** `src/agent/interpreter/TaskInterpreter.ts`, `src/agent/planner/TaskPlanner.ts`, `src/agent/prompts.ts`, `ExecutionOrchestrator.ts`.
- **Depends on:** PERF-11.
- **Acceptance test:**
  - plan approval is still asked in supervised mode;
  - `spec.readOnly` floor rules kept;
  - `bench:inference` calls before the first action ≤ 1.
- **Metric:** calls before the first action (2 → ≤ 1). Simple interaction calls (7 → ≤ 4, with PERF-09 and PERF-24).
- **Security:** the scope floor (`isReadScope`, `forceReadOnly`) is applied to the merged result, as today.
- **Size:** M.
- **Result:** (synthetic, Linux container, modelled latency; not Apple Silicon, not live.)
  - **Implemented:** `OrchestratorDeps.fewerPlanningCalls` (on in `extension/background/index.ts`). A new task that the page-read fast path, the Milestone 02 compiler and the PERF-13 native route did not plan is either planned in code or interpreted and planned in one `submit_task_and_plan` call (`interpretAndPlan`, `INTERPRET_AND_PLAN_SYSTEM`; the two separate prompts are byte-identical to before). Planned in code (`singleStepSpecAndPlan`): a `simple_interaction` act task with `steps: 1` by the PERF-11 rules, when the profile's `skipPlannerForSingleStep` is on (Fast, Balanced; Advanced keeps the combined call). The step is the user's own instruction; only the decision loop uses the model. Table jobs, workflows and delegated tasks keep two calls.
  - **Unchanged:** plan approval in supervised mode (0 calls before approval when planned in code, 1 when combined); the scope floor and `compactReadOnlyPlan` on the merged result; every dispatch check and approval.
  - **`bench:inference`** (`npm run perf:compare` before/after on main `54b080e`): calls before the first action 2 → 1 for the simple interaction (form) and the complex workflow (shop), and 2 → 0 for a single-step task whose native target is ambiguous. Model calls: simple interaction 6 → 5 (PERF-10 alone; ≤ 4 needs PERF-09), complex workflow 11 → 10, single-step 4 → 2. Modelled qwen3:8b warm model time to the first action: 21 716 → 21 377 ms (form), 21 868 → 21 544 ms (shop), 25 316 → 11 867 ms (single step). The combined call saves one request but not its output tokens, so the modelled saving is small; per-request overhead is not modelled. The first call's TTFT rises (the first prompt is now the larger combined one).
  - **Bound:** the "fewer planning calls, PERF-10" block fails if a scenario needs more than 1 call before its first action.
  - **Tests:** `tests/integration/planning-calls.test.ts` (combined call, code-planned step, profile gate, approvals, read-only floor, LinkedIn). `tests/integration/native-route.test.ts` pins PERF-13 to the two-call path so its assertions stay unchanged.

### PERF-11 — Task complexity classifier
- **Goal:** `classifyComplexity`: rules after `decideScope`, with an optional classifier-role model ([spec §3](PERFORMANCE-ARCHITECTURE.md#3-task-complexity-classifier)).
- **Files:** `src/agent/complexity.ts` (new), plus a fixture set in `tests/fixtures/complexity/*.json` (60 synthetic instructions).
- **Acceptance test:** ≥ 95 % agreement with the labels. It never changes `task.scope` except to make it read-only (a property test).
- **Metric:** agreement and the share of tasks decided by rules. Measured: 60/60 (100 %) agreement; 55/60 decided by rules (the 5 others are labelled ambiguous); 11/11 instruction-bearing `bench:inference` scenarios decided by rules (synthetic, Linux container, modelled latency).
- **Security:** it can only narrow authorization.
- **Size:** M.
- **Result:** `src/agent/complexity.ts` (`classifyByRules`, `classifyComplexity`, `narrowScope`; classes `deterministic_read`, `model_answer`, `simple_interaction`, `multi_step`, `research`, `unclear`). Recorded on the task as data only (`TaskRecord.complexity`, diagnostics export and the task's "Routing" line); routing and model calls are unchanged in every `bench:inference` row. The classifier-role model is an interface and stub, never called by default. `bench:inference` now fails if agreement drops below 95 % or any instruction-bearing scenario is no longer decided by rules. The bench "simple interaction (form)" names three actions, so spec §3 rule 3 classes it `multi_step`.

### PERF-12 — Compiled plans
- **Goal:** compile a fully verified row or task into identity-targeted steps, then replay them deterministically with full re-validation ([spec §12](PERFORMANCE-ARCHITECTURE.md#12-compiling-repetitive-workflows-into-deterministic-plans)).
- **Files:**
  - `src/workflows/compile.ts` (new);
  - `src/jobs/TableJobRunner.ts`;
  - the table-job UI (opt-in control).
- **Depends on:** PERF-09.
- **Acceptance test:**
  - replay asks for the same approvals as the agent path;
  - a mismatch falls back to the agent;
  - domain, `allowedDomains` and LinkedIn checks fire on replay;
  - `bench:inference` table job: 0 calls per row after compilation.
- **Metric:** model calls per row (5 → 0).
- **Security:** no stored approvals. Policy is read at dispatch. The owner opts in per job.
- **Size:** L.
- **Result, part 1** (synthetic fixtures, Linux container; not live):
  - **Design change:** the compiled plan is a workflow definition (format 2) and replay is `WorkflowRunner`, extended rather than a second engine (the `replay()` sketched in spec §12 is not built). Compilation is `src/workflows/compile.ts`; typed checks are `src/workflows/checks.ts`. See [WORKFLOWS.md](WORKFLOWS.md#typed-step-checks-format-2-perf-12).
  - **Implemented:** compiling a fully verified task into a parameterized draft with typed postconditions; preconditions and postconditions read from the page at replay; a failed postcondition after a non-idempotent action is an uncertain step for the owner.
  - **Tests:** `tests/integration/workflow-compile-replay.test.ts` (Live Test 05 and a form task compiled and replayed on a re-rendering page with 0 model calls; parameters; a changed page; an ambiguous target; a rejected approval; a tab on another site; a timeout; preconditions; refusals) and `tests/unit/workflow-checks.test.ts`.
  - **Not yet (after part 1):** table-job opt-in (`TableJobRunner`) and its `bench:inference` row.
- **Result, part 2** (synthetic fixtures, Linux container; not live):
  - **Uncertain steps settled by postconditions:** a new owner decision, **Check the page** (`wfRunResolve` `verify`), reads an uncertain step's postconditions instead of repeating it. Counts are compared with the baseline saved on the intent checkpoint before the action, so this survives a restart. Met → the step is done with 0 browser actions; not met → it stays the owner's decision. Offered only for action steps with `expect`.
  - **Tests:** restart after the click took effect (settled, 1 click in total); restart before the click reached the page (still uncertain, 0 more clicks; "repeat" then clicks once); a timeout after the click (settled without repeating); a step without postconditions (refused). Ledger unit tests for `verify` and the saved baseline.
  - **Benchmark:** `npm run bench:workflows`. LT05 and a parameterized form task, compiled and replayed 25 times each on a re-rendering page: 0 model calls, 0 agent tasks, exactly 1 and 2 browser actions; the same click done model-driven takes 5 model calls in the scripted baseline; an uncertain step settled from the page takes 0 model calls and 0 actions. Times are fake-page overhead (sub-millisecond median), not live figures.
  - **Still not:** table-job opt-in (part 3).
- **Result, part 3, table-job opt-in** (synthetic fixtures, Linux container; not live):
  - **Implemented:** `JobConfig.repeatSteps` (Data tab, agent mode, off by default). After the agent finishes a row with every action verified, `src/workflows/compileRow.ts` compiles that row; the other rows run through `WorkflowRunner.startRow`. See [WORKFLOWS.md](WORKFLOWS.md#table-job-rows-perf-12).
  - **Fallback:** a page that does not match goes to the agent only while no unrepeatable step has run. After one has, the owner decides. A rejected approval or a policy refusal pauses the job and is never handed to the agent.
  - **Benchmark:** `bench:inference`, "table job (3 rows, steps repeated)": 0 model calls for rows 2 and 3; 7 calls for the job against 14 for the template job with the model on every row (a similar form; the scripted models differ by one call per row). Three Submits, three approvals.
  - **Tests:** `tests/integration/table-job-repeat.test.ts`, `tests/unit/compile-row.test.ts`, and a Chromium run in `tests/e2e/data.spec.ts`.
  - **Not covered:** jobs with output columns (the values need the model), and a live run (runbook D3b).
  - **Addresses from the table (`{{url}}`, follow-up):** bound to the column and opened in replay only when the agent could open them without asking (`repeatRefusal`); other sites go to the agent.

### PERF-13 — Native routes for simple act forms
- **Goal:** rule-parsed `navigate`, `click_named`, `type_named`, `scroll` and `find_text` routes with name targets ([spec §4](PERFORMANCE-ARCHITECTURE.md#4-deterministic-routing-to-native-browser-apis)).
- **Files:** `src/agent/complexity.ts`, `src/agent/pageRead.ts` (or a sibling `nativeRoute.ts`), `ExecutionOrchestrator.ts`.
- **Depends on:** PERF-11.
- **Acceptance test:**
  - 0 model calls for each form;
  - ambiguity refused, with fallback to the model;
  - approval and domain checks asserted per route in the `bench:inference` security block.
- **Metric:** model calls for these forms (→ 0).
- **Security:** dispatch path unchanged. Sensitive fields are refused by the controller.
- **Size:** M.
- **Result:** `src/agent/nativeRoute.ts` (pure `decideNativeRoute` / `nativeRouteFor`: instruction + snapshot → route and action, or null) and one orchestrator hook (`nativeRoutes` option, on in production). Model calls per single-action task 4 → 0 for `click_named`, `type_named`, `navigate` and `scroll`, and 1 → 0 for `find_text` (`bench:inference`, "native route: …" rows against the same task with native routes off). A target that is not exactly one visible, enabled, non-sensitive element by name, a stated prohibition, a blocked or manual-only navigation, or a page larger than one read falls back to the model with a fixed rationale (`TaskRecord.complexity.native`). Supervised plan approval and assisted per-action approvals are asserted equal to the model path's in the `bench:inference` security block. Synthetic, Linux container, modelled latency; not live-certified.

### PERF-14 — Provider-aware M6 concurrency
- **Goal:** a per-origin cap in `SessionGate`. A local origin gets `OLLAMA_NUM_PARALLEL` (default 1).
- **Files:** `src/research/adapters/SessionGate.ts`, `src/research/AssignmentDispatcher.ts`.
- **Acceptance test:** existing `loop-scale` invariants, plus local-origin peak concurrency equal to the cap.
- **Metric:** peak concurrent requests on a local origin (3 → 1).
- **Security:** budgets, per-session serialisation and the minimum interval are unchanged.
- **Result:** peak concurrent requests on a local origin 3 → 1 (local-only roster) and 2 → 1 (mixed roster); a remote roster keeps 3 and a mixed roster's remote sessions keep 2. Modelled longest send-to-answer time on one qwen3:8b server 80.3 s → 26.8 s; modelled makespan unchanged (160.6 s): one local server answers one request at a time either way. Synthetic, Linux container, modelled latency (`bench:inference`, "M6 dispatch on a local origin"); not measured on Apple Silicon or a live Ollama.
- **Size:** S.

### PERF-15 — Performance profiles
- **Goal:** `Settings.performance` with Fast, Balanced (default) and Advanced, and editable overrides, including `keep_alive` 30/10/5 min ([spec §16](PERFORMANCE-ARCHITECTURE.md#16-performance-profiles)).
- **Files:**
  - `src/shared/types/settings.ts` (additive, coordinated on #174);
  - the settings UI (Model provider → Performance).
- **Acceptance test:**
  - `mergeSettings` defaults to Balanced;
  - validation (`keep_alive` 0–120 min);
  - profiles never touch approval, domain or privacy fields (a test diffs those fields across profiles).
- **Metric:** — (enabler).
- **Security:** kept apart from security settings in the UI and the types.
- **Size:** M.
- **Result:** `Settings.performance` (optional; absent loads as Balanced), `src/agent/perf/profiles.ts` (`PROFILE_DEFAULTS`, `resolveProfile`, `validatePerformance`), validation in `SettingsStore`, and Settings → Performance with per-profile overrides and "Reset to profile defaults". A test diffs the security fields (execution mode, approval timeout, domain policy, privacy, agent limits, memory) under every profile and a hostile override: identical. At #192's merge, settings and UI only: no runtime consumer yet (superseded: #212 and later items wired every key; see the runtime wiring below and `src/agent/perf/profiles.ts`), so `bench:inference` rows were unchanged (synthetic, Linux container, modelled latency). Consumers: PERF-03, PERF-04, PERF-07, PERF-16, PERF-25, and the existing `summaryFromLog` orchestrator option (PERF-24).
- **Runtime wiring (follow-up):** the orchestrator resolves the profile once per run and applies `maxElementsPerDecision` (`AgentContext.maxElements`, the `rankElements` limit; the snapshot reads `max(200, limit)`), `pruneTools` (off: no PERF-05 `toolNeeds`, so the step gets the full `toolsFor` set) and `summaryFromLog` (ANDed with the orchestrator option; a native route's summary still comes from the log). `reasoningBudgetChars` was already live (PERF-03). `keepAliveMinutes`, `warmUpOnPanelOpen`, `numCtx`, `skipPlannerForSingleStep` and `completeVerifiedSteps` stay stored only until PERF-16, PERF-25, PERF-10 and PERF-09 land. (All four have since landed: #225, #223, #218; `routeModels` was added by #231.) Balanced: `bench:inference` rows unchanged. Approvals, dispatch checks and verification asserted identical under Fast, Balanced, Advanced and a custom profile (`tests/integration/orchestrator-profile-wiring.test.ts`). Synthetic, Linux container, modelled latency; not live-certified.

### PERF-16 — Warm-up and keep-alive (Session 03; released by Session 01)
- **Goal:** send the profile's `keep_alive`, and warm the routed models when the panel opens or a task starts if `/api/ps` shows them cold ([spec §10](PERFORMANCE-ARCHITECTURE.md#10-model-warm-up-and-keep-alive)).
- **Files:** `OllamaNativeProvider.ts`, `localProviders.ts`, the panel-open hook.
- **Depends on:** PERF-02, PERF-15.
- **Acceptance test:**
  - a warm-up request has empty messages and no page data (privacy canary);
  - never sent to a remote provider;
  - mock-server load duration is 0 on the next call.
- **Metric:** TTFT of the first task (↓), with `load_duration` 0 when warm.
- **Security:** local only, no content.
- **Size:** S.
- **Result (synthetic, Linux container, modelled latency):** the profile's `keepAliveMinutes` goes with every native request as `keep_alive` ("10m"; 0 → 0). `src/agent/providers/warmUp.ts` (`ModelWarmUp.onPanelOpen`, called when the side panel connects in `extension/background/index.ts`): when `warmUpOnPanelOpen` is on and `keep_alive` > 0, `POST /api/chat {model, messages: [], keep_alive, options: {num_ctx}, stream: false}` to an Ollama on a loopback host only (127.0.0.1, localhost, [::1], as PERF-23's `assertLoopback`); never a remote or other local server; no credential, no redirect; one in flight, none within 30 s, skipped when `/api/ps` shows the model loaded with the same context for more than a minute. A warm-up at task start (spec §10) is not implemented. `bench:inference` "Ollama native transport", qwen3:8b assumptions: load in the task 3 500 ms → 0 ms after the warm-up, first call's modelled server time 7 796 ms → 4 296 ms. The Settings control already existed (PERF-15). Tests: `tests/unit/ollama-warmup.test.ts` (privacy canary, never remote, debounce), e2e `tests/e2e/local-model.spec.ts` (warm-up first, then `load_duration` 0 on every task call). Not measured on Apple Silicon or a live Ollama.

### PERF-17, PERF-18, PERF-19 — Research loop (Session 02)
- **R2, event-driven reply completion:**
  - files: `ChatPage.ts`, the loop wiring;
  - lag per reply: 6 000 → ≤ 1 500 ms in `bench:research` and in this baseline's M7 row.
- **R3, parallel project steps:** queue wait per project (↓) under the existing locks and leases.
- **R1, `bench:research`:** PR #178.
- **Security:** no change to what is typed or sent, approvals, leases or caps.
- **Size:** M, M and S.

### PERF-20, PERF-21 — Guard (Session 01) and runbook (Session 03, released by Session 01)
- **`bench:guard`:** PR #176.
- **The M3 Pro runbook:** `docs/PERF-M3-RUNBOOK.md`, following [spec §18](PERFORMANCE-ARCHITECTURE.md#18-live-measurement-protocol-ollama-llamacpp-mlx) and the diagnostics field names of PERF-01. Owner-executed. It produces the live table that replaces the [assumptions](PERFORMANCE-BASELINE.md#assumptions).
- **Size:** S and S.
- **PERF-21 result:** claimed by Session 03 after Session 01 released it. Runbook delivered: [`docs/PERF-M3-RUNBOOK.md`](PERF-M3-RUNBOOK.md). It covers preconditions (macOS, power, Ollama version, model digests, `OLLAMA_*` variables), cold/warm and N = 5 median/p90 rules, Ollama server checks per model through two owner-side helper scripts (cold load, tokens/s, `think` honoured, cached prompt count, warm-up, `keep_alive`, effective `num_ctx`), `BENCH_LIVE=1` runs per model with `perf:compare` live against live (synthetic against live only as an assumption-table comparison), per-profile checks in the extension, four synthetic-page task scenarios with approval checks, the Google live checks of #5 on test data only, a result template and redaction rules. Docs only, no runtime change; `bench:inference` rows are unchanged (synthetic, Linux container, modelled latency). The helper scripts were exercised against a fake Ollama-shaped server only. **Live run pending the owner**: nothing is live-certified until the owner posts the filled template on #174 and #5.

### PERF-22 — llama.cpp timings and prompt cache
- **Goal:** parse `timings` (`prompt_n`, `prompt_ms`, `predicted_n`, `predicted_ms`, `cache_n`) from llama.cpp, and send `cache_prompt: true` when the server is llama.cpp.
- **Files:** `OpenAICompatibleProvider.ts`, `localProviders.ts`.
- **Acceptance test:** unit tests with a llama.cpp-shaped mock. No extra field is sent to other servers.
- **Metric:** timing fields on llama.cpp (0 → 4), plus the cache hit rate.
- **Security:** none (a local server field).
- **Size:** S.
- **Result:** llama.cpp `timings` (parser from PERF-01) reach the call record for JSON and streamed answers: 4 of 4 timing fields per call (tokens in, prompt eval ms, tokens out, eval ms), plus cached tokens, without `estimated`. `cache_prompt: true` is sent only when the base URL is a local llama.cpp server (`detectLocalProvider` kind `llamacpp`); never to Ollama, LM Studio, other local servers or remote providers. In `bench:inference` ("llama.cpp timings and cache_prompt"), 5 decision-like requests to a modelled llama-server slot that reuses the prefix only when asked: cache hit rate 0 % → 79.7 %, modelled prompt evaluation 16.7 s → 3.4 s (qwen3:4b assumptions). Synthetic, Linux container, modelled latency; not measured on Apple Silicon or a live llama.cpp (recent llama-server builds enable `cache_prompt` by default, so the live gain may be smaller).

### PERF-23 — Before/after tooling and a live mode
- **Goal:**
  - `scripts/bench-compare.mjs <before.json> <after.json>` prints the changed rows as Markdown.
  - With `BIA_BENCH_BASE_URL` and `BIA_BENCH_MODEL`, `bench:inference` drives a live server with the same scenarios for the owner runbook. Its output is labelled "live".
- **Files:** `scripts/bench-compare.mjs`, `tests/perf/inferenceHarness.ts`.
- **Acceptance test:** a unit test of the compare output. The live mode refuses non-local URLs.
- **Metric:** — (tooling).
- **Security:** the live mode sends only the synthetic scenario prompts, and only to a local server.
- **Size:** S.
- **Result:** `scripts/perf-compare.mjs` (`npm run perf:compare -- <before.json> <after.json> [--md out.md]`; the file is named `perf-compare.mjs`, not `bench-compare.mjs`) and the live mode in `tests/perf/inferenceLive.ts`, switched on with `BENCH_LIVE=1`, `BENCH_BASE_URL` and `BENCH_MODELS` (not `BIA_BENCH_*`). The compare script refuses synthetic against live (exit 2) unless `--allow-mixed`. Live mode accepts loopback hosts only and never runs in CI. Unit tests: `tests/unit/perf-compare.test.ts`, `tests/unit/perf-live-guard.test.ts` (fake fetch). The synthetic `bench:inference` rows are unchanged (synthetic, Linux container, modelled latency). **Live mode is untested against a real server**; see [Live mode](PERFORMANCE-BASELINE.md#live-mode-perf-23).

### PERF-24 — Summary from the verified log
- **Goal:** when every step is verified and no remembered value needs wording, the summary is written from the log (`fallbackSummary`). Otherwise the model writes it.
- **Files:** `ExecutionOrchestrator.ts` (summary section, `:612-621`).
- **Acceptance test:**
  - the summary never claims an unverified action (existing tests);
  - `bench:inference` summary calls (↓).
- **Metric:** summary calls per act task (1 → 0 when every step is verified).
- **Security:** the "only VERIFIED happened" rule is kept.
- **Size:** S.
- **Result:** `summaryFromVerifiedLog` (`src/agent/orchestrator/logSummary.ts`), on in production through the `summaryFromLog` orchestrator option (PERF-15 can turn it off for Advanced). Summary calls per all-verified act task 1 → 0 in `bench:inference` (simple interaction 7 → 6 calls, table job 5 → 4 calls per row); tasks with a remembered value or condition keep the model summary (complex workflow 11 → 11). Synthetic, Linux container, modelled latency.

### PERF-25 — `num_ctx` per profile and a pre-send fit check
- **Goal:** set `num_ctx` per profile and role on the native API. Before sending, compare the estimated prompt plus output with it. Compress (`promptBudget`) or refuse with advice instead of letting the server cut silently.
- **Files:** `OllamaNativeProvider.ts`, `ExecutionOrchestrator.ts` (`instrument`).
- **Depends on:** PERF-02.
- **Acceptance test:** a large-page scenario sends no prompt over `num_ctx`, and `truncatedPrompts` stays 0.
- **Metric:** truncated prompts (→ 0).
- **Security:** none (local server setting).
- **Size:** S.
- **Result (synthetic, Linux container, modelled latency):** `options.num_ctx` is always sent on native requests: the profile's `numCtx` (Balanced 8 192), not per role yet (one model). `src/agent/context/contextFit.ts`: the estimated prompt (characters ÷ 3.5) must be ≤ `num_ctx` − (`maxTokens` or 1 024) − a budgeted reasoning; over budget, only the bodies of `<untrusted_page_content>` blocks are compressed with `compress.ts` (largest first, visible omission marker), never the system prompt, instruction, history, tools or the fences; still over → `MODEL_ERROR` `context_overflow` with advice, nothing sent. Compression is counted in the task's context compression metric and per call (`contextCompressedChars`). No change to `ExecutionOrchestrator`. `bench:inference` "context budget: 40k-character page at num_ctx 8192": prompts sent over the context 1 → 0 (11 415 → 7 131 estimated tokens, 14 992 characters of page data compressed). Tests: `tests/unit/context-fit.test.ts`, `tests/unit/ollama-native-provider.test.ts`. Not measured against a live Ollama.

## Deliverables of #174 and where they land

| # | Deliverable | Where |
|---|---|---|
| 1 | Architecture specification | [PERFORMANCE-ARCHITECTURE.md](PERFORMANCE-ARCHITECTURE.md) (this PR) |
| 2 | Baseline benchmark report | [PERFORMANCE-BASELINE.md](PERFORMANCE-BASELINE.md) (this PR) |
| 3 | Granular backlog | this document (this PR) |
| 4 | Diagnostics | PERF-01 (diagnostics agent) |
| 5 | Automated regression benchmarks | `bench:inference` (this PR), `bench:guard` (#176), `bench:research` (#178), PERF-23 |
| 6 | Before/after report | [PERFORMANCE-REPORT.md](PERFORMANCE-REPORT.md) (after waves A–B and PERF-03, using PERF-23); its [current-main refresh](PERFORMANCE-REPORT.md#current-main-84cb433-refresh-2026-12-20) and the [reconciliation](#reconciliation-on-main-84cb433-2026-12-20) above cover waves C–D |
| 7 | M3 Pro live runbook | PERF-21 (Session 03): [PERF-M3-RUNBOOK.md](PERF-M3-RUNBOOK.md), live run pending the owner |
| 8 | Tested implementation in scoped PRs | one PR per item above |
