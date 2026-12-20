# Performance implementation backlog (#174)

Status: **Plan (proposed).** No item is implemented by this document. The design is in the [architecture spec](PERFORMANCE-ARCHITECTURE.md) and the "before" numbers in the [baseline](PERFORMANCE-BASELINE.md). The baseline is synthetic, from a Linux container with modelled latency.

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
| C | PERF-04 (after PERF-02, PERF-15), PERF-09, PERF-16 (after PERF-02, PERF-15; Session 01), PERF-25 (after PERF-02) |
| D | PERF-12 (after PERF-09), the before/after report (#174 deliverable 6), live certification (owner) |

## Summary

| ID | Item | Owner | Depends on | Size | Main metric (direction) |
|---|---|---|---|---|---|
| PERF-01 | Performance diagnostics: the 13 metrics per call and per task, plus the UI | Session 03 diagnostics agent | — | M | metric coverage 13/13 |
| PERF-02 | Ollama native `/api/chat` transport with fallback to `/v1` | unclaimed | PERF-01 (names) | M | timings available (0 → 4 fields) |
| PERF-03 | Reasoning control per role and phase (`think`, budgets) | Session 03 | PERF-02 (native `think`); works with `/no_think` without it | S | reasoning tokens per task (↓) |
| PERF-04 | Multi-model routing by role, with fallback when a model is missing | unclaimed | PERF-02, PERF-15 | M | modelled model time per task (↓); outcomes unchanged |
| PERF-05 | Tool-schema pruning per step | Session 03 prompt agent | — | S | decision prompt tokens (↓ ≥ 40 %) |
| PERF-06 | Stable prompt prefix order | Session 03 prompt agent | — | S | prefix reuse share (↑) |
| PERF-07 | Element relevance ranking and a per-profile element cap | unclaimed | — | M | max decision prompt on the 5 000-element page (6 434 → ≤ 4 096) |
| PERF-08 | Snapshot delta (incremental DOM context) | Session 03 (#227, merged) | PERF-06 | M | unchanged-page resends (4 → 0); page tokens (↓) |
| PERF-09 | Code completes verified steps (no `step_done` call) | **Session 03** (PERF-09 agent) | — | M | non-acting decisions (5 → ≤ 1, complex workflow) |
| PERF-10 | One call for interpret + plan; no planner for single-step tasks | Session 03 (#223, merged) | PERF-11 | M | calls before the first action (2 → ≤ 1) |
| PERF-11 | Task complexity classifier (rules, optional 0.6b) | unclaimed | — | M | rule agreement on the labelled set (≥ 95 %) |
| PERF-12 | Compile a verified row into a deterministic plan; replay with re-validation | unclaimed | PERF-09 | L | model calls per table row (5 → 0) |
| PERF-13 | Native routes for simple act forms | unclaimed | PERF-11 | M | calls for the "click / type / open" forms (→ 0) |
| PERF-14 | Provider-aware M6 concurrency (local origin cap) | unclaimed | — | S | peak concurrent on a local origin (3 → `OLLAMA_NUM_PARALLEL`) |
| PERF-15 | Performance profiles (Fast / Balanced / Advanced) in settings and UI | unclaimed | — | M | — (enabler) |
| PERF-16 | Warm-up and per-profile `keep_alive` | **Session 01** | PERF-02, PERF-15 | S | TTFT of the first task (↓), load duration (→ 0 when warm) |
| PERF-17 | Event-driven chat reply completion (R2) | **Session 02** | — | M | detection lag per reply (6 000 ms → ≤ 1 500 ms) |
| PERF-18 | Parallel projects in the loop `tick()` (R3) | **Session 02** | — | M | queue wait per project (↓) |
| PERF-19 | `bench:research` (R1) | **Session 02** (PR #178) | — | S | — (benchmark) |
| PERF-20 | `bench:guard` security regression guard | **Session 01** (PR #176) | — | S | — (guard) |
| PERF-21 | M3 Pro live runbook (`docs/PERF-M3-RUNBOOK.md`) | **Session 01** | `bench:inference` (this PR), PERF-01 field names | S | — (owner-executed) |
| PERF-22 | llama.cpp `timings` parsing and `cache_prompt` | unclaimed | — | S | timings available on llama.cpp (0 → 4 fields) |
| PERF-23 | Before/after comparison script and a live mode for `bench:inference` | Session 03 | — | S | — (tooling) |
| PERF-24 | Summary from the verified log when no wording is needed | Session 03 summary agent | — | S | summary calls (↓) |
| PERF-25 | `num_ctx` per profile and role; pre-send fit check | unclaimed | PERF-02 | S | truncated prompts (→ 0) |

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

### PERF-03 — Reasoning control
- **Goal:** `think` per role and phase from the profile ([spec §6](PERFORMANCE-ARCHITECTURE.md#6-reasoning-control)). Decisions run with think off in Fast and Balanced, and escalate on failure. The budget comes from the profile.
- **Files:** `src/agent/providers/requestPolicy.ts`, `OllamaNativeProvider.ts`, `OpenAICompatibleProvider.ts` (`/no_think` fallback).
- **Depends on:** PERF-02 for native `think`. It works with `/no_think` without it.
- **Acceptance test:** `bench:inference` "reasoning on vs off" asserts the reasoning calls per profile. A unit test covers escalation after 2 failed decisions.
- **Metric:** reasoning tokens in the complex workflow (2 400 → ≤ 600 in Balanced).
- **Security:** no change to tool parsing or limits.
- **Size:** S.
- **Result (synthetic, Linux container, modelled latency):** `src/agent/perf/reasoning.ts` (`reasoningFor(phase, resolveProfile(settings), { stepFailures, idleDecisions })` → `{ think, budgetChars }`), carried on the transport-neutral `CompletionRequest.reasoningControl` and applied by `withRequestPolicy` only when the provider's Reasoning is Auto. The OpenAI-compatible transport sends `/no_think` (Qwen3 only) for think off and keeps the #144 budget, now from the profile, for think on; no new wire field. The native transport (PERF-02) is to map it to `think: false/true`. Diagnostics record the effective value (`ModelCallRecord.reasoning`, plus `reasoningBudgetChars`, `reasoningEscalated`). Complex workflow, Balanced: reasoning tokens 2 400 → 0 (8 → 0 reasoning calls; modelled qwen3:8b warm 153.8 s → 65.0 s); Advanced 3 050; escalation scenario: 2 reasoning calls, both escalated decisions of the stalled step. The stall uses two different missing refs, because Live Test 04 ends inference when the same refused action is proposed a second time. Simple interaction 1 200 → 0, table job 4 250 → 0 (14 → 0 reasoning calls; the template's interpret and plan follow the profile too), memory pressure 600 → 0, the four PERF-13 "model path" rows 600 → 0 each. Prompt tokens rise by 3–4 per call that now carries `/no_think` (e.g. complex workflow 18 903 → 18 929); the switch is at the end of the last user message, so the shared prefix is unchanged. Today's Auto behaviour (planning off, decisions on) is no longer reachable as a profile; Advanced is the closest (plan on as well). Not measured on Apple Silicon or a live Ollama.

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
- **Result:** `Settings.performance` (optional; absent loads as Balanced), `src/agent/perf/profiles.ts` (`PROFILE_DEFAULTS`, `resolveProfile`, `validatePerformance`), validation in `SettingsStore`, and Settings → Performance with per-profile overrides and "Reset to profile defaults". A test diffs the security fields (execution mode, approval timeout, domain policy, privacy, agent limits, memory) under every profile and a hostile override: identical. Settings and UI only: no runtime consumer yet, so `bench:inference` rows are unchanged (synthetic, Linux container, modelled latency). Consumers: PERF-03, PERF-04, PERF-07, PERF-16, PERF-25, and the existing `summaryFromLog` orchestrator option (PERF-24).
- **Runtime wiring (follow-up):** the orchestrator resolves the profile once per run and applies `maxElementsPerDecision` (`AgentContext.maxElements`, the `rankElements` limit; the snapshot reads `max(200, limit)`), `pruneTools` (off: no PERF-05 `toolNeeds`, so the step gets the full `toolsFor` set) and `summaryFromLog` (ANDed with the orchestrator option; a native route's summary still comes from the log). `reasoningBudgetChars` was already live (PERF-03). `keepAliveMinutes`, `warmUpOnPanelOpen`, `numCtx`, `skipPlannerForSingleStep` and `completeVerifiedSteps` stay stored only until PERF-16, PERF-25, PERF-10 and PERF-09 land. Balanced: `bench:inference` rows unchanged. Approvals, dispatch checks and verification asserted identical under Fast, Balanced, Advanced and a custom profile (`tests/integration/orchestrator-profile-wiring.test.ts`). Synthetic, Linux container, modelled latency; not live-certified.

### PERF-16 — Warm-up and keep-alive (Session 01)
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

### PERF-17, PERF-18, PERF-19 — Research loop (Session 02)
- **R2, event-driven reply completion:**
  - files: `ChatPage.ts`, the loop wiring;
  - lag per reply: 6 000 → ≤ 1 500 ms in `bench:research` and in this baseline's M7 row.
- **R3, parallel project steps:** queue wait per project (↓) under the existing locks and leases.
- **R1, `bench:research`:** PR #178.
- **Security:** no change to what is typed or sent, approvals, leases or caps.
- **Size:** M, M and S.

### PERF-20, PERF-21 — Guard and runbook (Session 01)
- **`bench:guard`:** PR #176.
- **The M3 Pro runbook:** `docs/PERF-M3-RUNBOOK.md`, following [spec §18](PERFORMANCE-ARCHITECTURE.md#18-live-measurement-protocol-ollama-llamacpp-mlx) and the diagnostics field names of PERF-01. Owner-executed. It produces the live table that replaces the [assumptions](PERFORMANCE-BASELINE.md#assumptions).
- **Size:** S and S.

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

## Deliverables of #174 and where they land

| # | Deliverable | Where |
|---|---|---|
| 1 | Architecture specification | [PERFORMANCE-ARCHITECTURE.md](PERFORMANCE-ARCHITECTURE.md) (this PR) |
| 2 | Baseline benchmark report | [PERFORMANCE-BASELINE.md](PERFORMANCE-BASELINE.md) (this PR) |
| 3 | Granular backlog | this document (this PR) |
| 4 | Diagnostics | PERF-01 (diagnostics agent) |
| 5 | Automated regression benchmarks | `bench:inference` (this PR), `bench:guard` (#176), `bench:research` (#178), PERF-23 |
| 6 | Before/after report | [PERFORMANCE-REPORT.md](PERFORMANCE-REPORT.md) (after waves A–B and PERF-03, using PERF-23); to be refreshed after waves C–D |
| 7 | M3 Pro live runbook | PERF-21 (Session 01) |
| 8 | Tested implementation in scoped PRs | one PR per item above |
