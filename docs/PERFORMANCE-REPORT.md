# Inference performance: before-and-after report (#174)

> **Synthetic, Linux container, modelled latency — NOT Apple Silicon live certification.** No Ollama, no GPU, no Apple Silicon and no real model were used. Model calls, prompt tokens, reasoning tokens, prefix reuse, browser operations, approvals and outcomes are **measured** on this code base with a scripted model and synthetic pages. Every second below is **modelled**: those counts multiplied by the placeholder [assumption tables](PERFORMANCE-BASELINE.md#assumptions). Live numbers come only from the owner's M3 Pro runbook (PERF-21, Session 03, released by Session 01) and `BENCH_LIVE` ([live mode](PERFORMANCE-BASELINE.md#live-mode-perf-23)).

Status: **Historical** (2026-12-19, `main` @ `6f04c30`), with a [current-main refresh](#current-main-84cb433-refresh-2026-12-20) on `84cb433`. Deliverable 6 of #174. Docs and measurement only: this report changes no runtime code. The sections after the refresh describe `6f04c30` and are kept unchanged for the record; where they say an item is pending, the refresh and the [backlog reconciliation](PERFORMANCE-BACKLOG.md#reconciliation-on-main-84cb433-2026-12-20) supersede them.

## Purpose

#174 asked for a before-and-after report once the first waves of the [backlog](PERFORMANCE-BACKLOG.md) had merged. This report:

- runs the same benchmark (`bench:inference`) on the baseline and on current `main`, and compares them with `perf:compare`;
- attributes each change to the merged PERF item that caused it, by re-running the benchmark on every merge commit in between;
- states which targets were met and which were missed;
- records the security evidence and the behaviour changes the owner decided;
- lists what remains, including live certification.

## Method and exact commits

| | Commit | Why this commit |
|---|---|---|
| **Before** | `24232be` (`24232be6f28c3aa2e58ea42b0907e8071fa9b397`), merge of #180 | The [baseline](PERFORMANCE-BASELINE.md) was taken on `ec19776`, but `bench:inference` did not exist there: #180 added it. `24232be` is the first commit on `main` with the harness. Its rows are identical to the baseline document's tables (every count, token total and modelled second), because the merges between `ec19776` and `24232be` (#169, #175, #176, #177, #178, #179) did not touch the agent pipeline. |
| **After** | `6f04c30` (`6f04c30a95f9819ed0f649143010ba0ed3332b30`), merge of #198 | `origin/main` when this report was written. |

- **Harness.** Each run used its own commit's harness, unchanged. At `24232be` the harness already wrote `BENCH_OUT` JSON but had no top-level `mode` field (added by #191). Nothing was converted or copied: `perf:compare` reads the mode of a pre-#191 file from `env.label`, which is `synthetic, Linux container, modelled latency` in both files. Both files are synthetic, so the mixed-mode refusal did not apply.
- **Attribution.** `bench:inference` was also run on each of the 15 first-parent merge commits between before and after, in merge order, each with its own harness. A metric's change is attributed to the merge where it moved. The per-item numbers in the PR bodies were taken on their branches, before later items merged, so some differ slightly from the in-order figures here; both are given where they differ.
- **Determinism.** The before run and the after run were each repeated: the two files of each pair were identical apart from the run timestamp.
- **Later `main`.** #199 and #200 merged while this report was written (`6a2186e`; Drive verification ports and migration tests, no agent-pipeline change). `bench:inference` there gives the same rows as `6f04c30` apart from Node heap deltas.
- **Environment.** Node v22.23.5, linux x64, `Intel(R) Xeon(R) Processor @ 2.10GHz` (4 vCPUs), Vitest 5.1.2, `--expose-gc`. Run on 2026-12-19.

## Summary

> Synthetic, Linux container, modelled latency — NOT Apple Silicon live certification.

- **Act tasks need far less model time.** Modelled qwen3:8b warm time is down 58–81 % on the four act scenarios. Most of it comes from reasoning off in Balanced (PERF-03), then from smaller prompts (PERF-05/06/07) and dropped summary calls (PERF-24).
- **Prompts are 36–46 % smaller,** and the largest single prompt on the 5 000-element page is now 3 918 tokens, under Ollama's default 4 096 context (it was 6 434).
- **Single-action forms make 0 model calls** (PERF-13) where the model path made 4 (`find_text`: 1).
- **Outcomes, browser operations and approvals are unchanged.** Every act scenario performs the identical browser-operation sequence before and after, and the simple interaction still asks for exactly one approval (the Submit click).
- **Two targets were missed.** The PERF-06 prefix-share target (≥ 0.75), and the §11 call-count targets, which wait for PERF-09 and PERF-10. M7 reply detection (PERF-17, Session 02) reached 4.1 s, not the ≤ 1.5 s target.

## Current main (`84cb433`) refresh (2026-12-20)

> Synthetic, Linux container, modelled latency — NOT Apple Silicon live certification. No live run exists for any item.

`npm run bench:inference` on `main` @ `84cb433` (54 passed, 1 skipped: live mode), the same scenarios as the tables below. Waves C and D have merged since `6f04c30` (PERF-02, -04, -08, -09, -10, -12 parts 1–2, -16, -25). Per-item status, PRs and owners: [backlog reconciliation](PERFORMANCE-BACKLOG.md#reconciliation-on-main-84cb433-2026-12-20).

| Scenario (Balanced) | `6f04c30` | `84cb433` | Moved by |
|---|---|---|---|
| Simple interaction: model calls | 6 | 5 | PERF-10 (#223) |
| Simple interaction: calls before the first action | 2 | 1 | PERF-10 |
| Simple interaction: prefix-reuse share | 0.533 | 0.538 | — (target ≥ 0.75 still missed) |
| Complex workflow: model calls | 11 | 8 | PERF-09 (#218), PERF-10 |
| Complex workflow: non-acting decisions | 5 | 3 | PERF-09 (target ≤ 1 missed) |
| Complex workflow: unchanged-page resends | 4 | **2** (cause `kind`: the condition and the decision after it) | PERF-08 (#227, #243), PERF-09; target 0 missed |
| Complex workflow: modelled `qwen3:8b` warm model time | — | 62 353 ms | |
| Simple interaction: modelled `qwen3:8b` warm model time | — | 30 169 ms | |
| Max decision prompt, 5 000-element page | 3 918 | 4 050 (≤ 4 096) | Live Test 04 context additions; still within the target |
| Large form page at 8 192 context: page tokens sent | — | 7 165 → 2 012 with PERF-08 | PERF-08 |
| 40k-character page at `num_ctx` 8 192: prompts over the context | — | 1 → 0 | PERF-25 (#225, #255) |
| Ollama native: timing fields per call; load after warm-up | 0; — | 4; 3 500 → 0 ms | PERF-02, PERF-16 (#225) |
| PERF-04 routing (demo record relabelled live; off by default) | — | simple 30 169 → 22 732 ms, complex 62 353 → 39 931 ms (Balanced) | PERF-04 (#231) |

Other benches on `84cb433`: `bench:routing` 3 passed, 1 skipped (mock models only); `bench:guard` 24 passed; `bench:research` 14 passed (reply lag mean 4 098 ms with the settle notification, 5 484 ms polling; PERF-17 target ≤ 1 500 ms still missed); `bench:google` 10 passed, every gated count equal to its ceiling; `bench:forms` 1 passed; `bench:workflows` 3 passed. `bench:inference` and `bench:routing` run in CI since #267, after `bench:google`. `bench:idb` failed on `84cb433` (4 of 5 tests, `TurnConflictError`: the bench re-put turns with a stale version after the loop store's turn check, #174 D1–D3); #284 fixed the bench, and it passes 5 of 5 on `36f04d7`. It is not in CI and not used by any PERF target.

Browser and action times in every bench are modelled or fake-page times. Open issue #279 (a read right after a navigating click can return the previous page) is not fixed on `84cb433`; a fix that waits for the new document would add the load wait to navigating actions' browser time.

## Per-scenario before and after

> Synthetic, Linux container, modelled latency — NOT Apple Silicon live certification.

Columns:
- **Model calls:** per task (table job: per 3-row job).
- **Prompt tok:** prompt tokens summed over the task (estimate: characters ÷ 3.5).
- **Max prompt:** the largest single prompt of the task (in act tasks, always a decision).
- **Reasoning tok:** modelled reasoning tokens (Qwen3 `<think>`), under the default profile (before: `reasoning: 'auto'` per #144; after: Balanced).
- **8B warm s:** modelled qwen3:8b warm total (load 0, prefix cache on).
- **Approvals:** approvals asked. The harness records this only for the simple interaction; the other act scenarios have no gated action.
- **Outcome:** task status and browser-operation sequence compared with the before run.

| Scenario | Model calls | Prompt tok | Max prompt | Reasoning tok | 8B warm s | Approvals | Outcome |
|---|---|---|---|---|---|---|---|
| Read: title / visible text / links | 0 → 0 | 0 → 0 | 0 → 0 | 0 → 0 | 0 → 0 | — | unchanged |
| Read: summary (model answer) | 1 → 1 | 490 → 490 | 490 → 490 | 0 → 0 | 7.0 → 7.0 | — | unchanged |
| Simple interaction (2 fields + Submit) | 7 → **6** | 16 354 → **9 419** (−42 %) | 3 606 → **1 988** (−45 %) | 1 200 → **0** | 85.0 → **29.6** (−65 %) | 1 → 1 | completed; same 7 operations |
| Complex workflow (search, open, read, condition) | 11 → 11 | 29 580 → **18 929** (−36 %) | 3 679 → **2 306** (−37 %) | 2 400 → **0** | 156.1 → **65.0** (−58 %) | — | completed; same 11 operations |
| Table job, 3 rows from one template | 17 → **14** | 44 702 → **24 185** (−46 %) | 3 535 → **1 916** (−46 %) | 4 250 → **0** | 250.1 → **48.8** (−80 %) | — | 3 rows, identical tool sequences; same 21 operations |
| Actor on a 5 000-element, 200k-char page | 5 → **4** | 14 726 → **9 364** (−36 %) | 6 434 → **3 918** (−39 %) | 600 → **0** | 74.9 → **29.2** (−61 %) | — | completed; same 3 operations |
| Native route: `click_named` / `type_named` / `navigate` / `scroll` (new) | 4 → **0** | ≈ 7 900 → 0 | ≈ 3 200 → 0 | 0 → 0 | ≈ 27.0 → 0 | equal to the model path (asserted) | completed |
| Native route: `find_text` (new) | 1 → **0** | 278 → 0 | 278 → 0 | 0 → 0 | 6.4 → 0 | — | completed |

The native-route rows are new scenarios. Their "before" is the same task on `main` with native routes off (the harness's "model path" row), not the `24232be` run.

### Modelled time by model size (seconds, warm unless stated)

> Synthetic, Linux container, modelled latency — NOT Apple Silicon live certification.

| Scenario | 8B cold | 8B warm | 8B warm, no prefix cache | 1.7B warm | 0.6B warm |
|---|---|---|---|---|---|
| Simple interaction | 88.5 → 33.1 | 85.0 → 29.6 | 115.9 → 44.8 | 24.0 → 7.8 | 14.0 → 4.4 |
| Complex workflow | 159.6 → 68.5 | 156.1 → 65.0 | 207.8 → 86.6 | 43.8 → 16.6 | 25.4 → 9.2 |
| Table job, 3 rows | 253.6 → 52.3 | 250.1 → 48.8 | 340.6 → 104.4 | 71.4 → 13.2 | 41.9 → 7.5 |
| Actor, 5 000 elements | 78.4 → 32.7 | 74.9 → 29.2 | 85.0 → 41.0 | 19.7 → 7.4 | 11.1 → 4.1 |

Modelled browser time is unchanged in every scenario (simple 330 ms, complex 570 ms, table job 990 ms, large page 150 ms): no item changed the browser operations.

### Reasoning on vs off (complex workflow)

> Synthetic, Linux container, modelled latency — NOT Apple Silicon live certification.

| Reasoning setting | Reasoning calls | Reasoning tokens | 8B warm s | 1.7B warm s |
|---|---|---|---|---|
| Before: `auto` (#144: planning off, decisions on) | 8 of 11 | 2 400 | 156.1 | 43.8 |
| After: `auto`, Fast | 0 of 11 | 0 | 65.0 | 16.6 |
| After: `auto`, **Balanced (default)** | 0 of 11 | 0 | 65.0 | 16.6 |
| After: `auto`, Advanced | 10 of 11 | 3 050 | 177.8 | 50.5 |
| Provider "Model default" (always on) | 11 of 11 → 11 of 11 | 3 400 → 3 400 | 193.1 → 190.8 | 54.9 → 54.4 |
| Provider "Off" | 0 → 0 | 0 → 0 | 67.3 → 65.0 | 17.1 → 16.6 |

Balanced still reasons when a step stalls: in the escalation scenario, 2 of 13 calls reason, both escalated decisions of the stalled step.

### Other scenarios

> Synthetic, Linux container, modelled latency — NOT Apple Silicon live certification.

| Scenario | Before | After | Item |
|---|---|---|---|
| Context window, page answer on a 40 000-char page (2 048 / 4 096 / 16 384) | 1 110 / 1 923 / 1 923 prompt tokens | unchanged | — |
| M6 dispatch, remote roster, cap 1 / cap 3 | 120 s / 40 s makespan | unchanged | — |
| M6 dispatch on a local origin (new) | 3 concurrent requests on one local server (default cap) | local peak 1 (local-only and mixed roster); remote sessions of a mixed roster keep 2; longest send-to-answer 80.3 s → 26.8 s; makespan 160.6 s either way | PERF-14 (#183) |
| M7 loop, polling completion (default timing) | 6 000 ms lag per reply, 25 inspections | unchanged in this harness, which polls | see `bench:research` below |
| CRM preview + approved sync of 2 rows | 0 model calls; preview 2 reads, 0 writes; sync 3 reads + 1 write; 2 rows | unchanged | — |
| llama.cpp timings and `cache_prompt` (new) | 0 of 4 timing fields; 0 % cache hits | 4 of 4 fields; 79.7 % cache hits; modelled prompt eval 16.7 s → 3.4 s (qwen3:4b) | PERF-22 (#190) |
| Complexity classifier (new) | — | 60 of 60 labelled cases agree (100 %), 55 decided by rules; 11 of 11 instruction-bearing bench scenarios decided by rules; 0 classifier-model calls | PERF-11 (#184) |

### `perf:compare` output

`npm run perf:compare -- before.json after.json --md table.md` exited 0 and reported: *28 scenarios: 146 metrics better, 30 worse, 883 changed without a declared direction.* What these counts mean:

- **"Changed without a direction" (883).** 849 are metrics of the 14 new scenarios (shown as "added"). 34 are metrics that no longer exist (shown as "removed"): the `summary` call counts dropped by PERF-24, and the reasoning keys renamed per profile by PERF-03.
- **"Worse" (30).** They fall into four groups:
  - **Prefix-reuse share:** simple interaction 0.622 → 0.533 and complex workflow 0.576 → 0.378. See [PERF-06](#targets-met-and-missed).
  - **`/no_think` tokens:** +3 to +4 tokens on the user turn of some request kinds, and +1 to +10 ms of modelled TTFT on the table job. This is the `/no_think` switch that PERF-03 appends when reasoning is off.
  - **Node heap deltas:** +0.1 MB on most rows. The large-page actor grew 2.4 → 5.5 MB; see [Known costs](#known-costs).
  - **The `extra` copies** of the memory-pressure rows above.

## What each merged item contributed

> Synthetic, Linux container, modelled latency — NOT Apple Silicon live certification.

In-order runs of `bench:inference` on each merge commit. "8B warm" is the modelled qwen3:8b warm total in seconds. Rows whose figures did not move are grouped at the end.

| Merge | Item | Simple: calls / prompt tok / 8B warm | Complex: prompt tok / 8B warm | Table: calls / prompt tok / 8B warm | Large page: calls / max prompt / 8B warm |
|---|---|---|---|---|---|
| `24232be` | before (#180) | 7 / 16 354 / 85.0 | 29 580 / 156.1 | 17 / 44 702 / 250.1 | 5 / 6 434 / 74.9 |
| `71bee52` | **PERF-24** summary from the verified log (#185) | **6** / 15 894 / 78.1 | unchanged (it remembers a value, so the model writes the summary) | **14** / 43 607 / 210.3 | **4** / 6 434 / 68.4 |
| `f700521` | **PERF-05** tool pruning + **PERF-06** stable prefix (#186) | 6 / **9 406** / 74.0 | **18 903** / 153.8 | 14 / **24 143** / 206.1 | 4 / **4 944** / 54.5 |
| `939b2da` | **PERF-07** element relevance and a 100-element cap (#194) | unchanged | unchanged | unchanged | 4 / **3 915** / 51.4 |
| `6f04c30` | **PERF-03** reasoning per profile and phase (#198) | 6 / 9 419 / **29.6** | 18 929 / **65.0** | 14 / 24 185 / **48.8** | 4 / 3 918 / **29.2** |

Per item, with the PR's own measurement where it differs:

- **PERF-24, #185.** It removes the summary call when every step is verified and no value needs wording. Summary calls per such act task go 1 → 0. Tasks with a remembered value or a condition keep the model summary.
- **PERF-05/06, #186.** Mean decision prompts:
  - simple interaction 3 570 → 1 951 tokens (19 → 7 tools);
  - complex workflow 3 646 → 2 135;
  - table job 3 498 → 1 879.

  The PR measured 1 948, 2 132 and 1 876 on its branch. Decisions within a step now share a byte-identical system prompt, tool block and header (0.851 reuse on `main`; 0.884 on the PR branch).
- **PERF-07, #194.** The large-page decision drops to 3 915 tokens. The PR measured 5 405 on `main` alone, and 3 915 with #186 merged locally. That second figure is what `main` now shows.
- **PERF-03, #198.** Reasoning tokens go to 0 in Balanced for every act scenario. Prompt tokens rise by 3–4 per call that carries `/no_think`.
- **PERF-13, #195.** Single-action forms take 0 model calls instead of 4 (`find_text` 1 → 0). These are new rows; no earlier row changed.
- **PERF-14, #183.** On a local origin, peak concurrent requests go 3 → 1. This is a new row.
- **PERF-22, #190.** llama.cpp reports 4 of 4 timing fields, and `cache_prompt` is sent to llama.cpp only. This is a new row.
- **PERF-11, #184.** The task class is recorded as data. Routing and calls are unchanged in every row.
- **No change in `bench:inference` rows:**
  - PERF-01 diagnostics (#181);
  - Session 02's research-loop change (#182; measured by `bench:research`, below);
  - the scope fix (#187);
  - #189 (tabs);
  - PERF-15 profiles (#192: settings and UI only; PERF-03 is their first runtime consumer);
  - PERF-23 `perf:compare` and live mode (#191);
  - #197.

## Targets met and missed

> Synthetic, Linux container, modelled latency — NOT Apple Silicon live certification.

| Item | Target (backlog or spec) | Result on `main` | Verdict |
|---|---|---|---|
| PERF-01 | Diagnostics metric coverage 13/13 | Implemented (#181). Fields are filled from mock servers (Ollama-native, llama.cpp `timings`, OpenAI `usage`); estimated values are labelled. Ollama `/v1` gives tokens only until PERF-02. | met (mock) |
| PERF-03 | Reasoning tokens per task ↓ | 2 400 → 0 complex, 1 200 → 0 simple, 4 250 → 0 table; the assertion is ≤ 600 | met |
| PERF-05 | Decision prompt tokens ↓ ≥ 40 % | −45 % simple, −41 % complex, −46 % table | met |
| **PERF-06** | **Prefix-reuse share ↑, ≥ 0.75** | **simple 0.622 → 0.533** (0.510 on the PR branch, before PERF-24); complex 0.576 → 0.378; table 0.668 → 0.758; large page 0.226 → 0.414 | **missed** (see below) |
| PERF-07 | Max decision prompt on the 5 000-element page ≤ 4 096 | 6 434 → 3 918 | met |
| PERF-11 | Rule agreement ≥ 95 % | 100 % (60 of 60), 55 decided by rules | met |
| PERF-13 | Calls for the click / type / open forms → 0 | 4 → 0 (`find_text` 1 → 0) | met |
| PERF-14 | Peak concurrent on a local origin 3 → `OLLAMA_NUM_PARALLEL` | 3 → 1 (the default cap; not yet read from a profile or from the server) | met |
| PERF-22 | llama.cpp timing fields 0 → 4 | 4 of 4 per call, JSON and streamed | met (mock) |
| PERF-24 | Summary calls ↓ | 1 → 0 per all-verified act task | met |
| Spec §11 | Calls: simple interaction 7 → ≤ 4, complex workflow 11 → ≤ 8 | simple **6**, complex **11** | **missed**: needs PERF-09 and PERF-10, not started |
| PERF-17 (Session 02) | Reply detection lag 6 000 ms → ≤ 1 500 ms | `bench:research`: mean 7.3 s → 4.1 s with the settle notification (5.5 s by polling) | **missed** (see below) |

**Why PERF-06 missed its target.** The metric is the share of each prompt equal to the start of the *previous request of the same task*. In the simple interaction:

- 3 of the 6 calls (interpret, plan and the first decision) each follow a call of a different kind. Their system prompts differ, so they share no prefix with the call before them.
- The 3 remaining decisions reuse 0.851 of their prompt, but the whole-task share is a token-weighted mean over all calls.
- PERF-05 then made the shared part (system prompt + tools) much smaller. That lowers the share even where the absolute reuse is unchanged.

So the share fell, even though the tokens a warm cache must still evaluate fell too:
- simple: 6 182 → 4 834;
- complex: 12 542 → 11 758;
- table: 14 841 → 10 171 (PR #186).

In the complex workflow, steps with different tool sets break the prefix at the tool block (0.576 → 0.378). A cross-step order (control tools first, then step tools) is left for PERF-08 and for live checks. Whether a real Ollama prefix cache gains or loses is unknown until the live runbook measures cached tokens.

**Why PERF-17 missed its target.** With the settle notification, the lag equals `replyQuietMs` (4 s), which is the earliest the unchanged completion rule allows. Reaching ≤ 1.5 s needs a shorter quiet window, a decision Session 02 left open (#182).

### Known costs

- **Node heap on the 5 000-element page:** actor heap delta 2.4 → 5.5 MB. The in-order runs place this at PERF-07 (#194), the relevance ranking over 5 000 elements. It is deterministic (5.5 MB in two runs), measured in Node rather than Chrome, and transient: the snapshot itself is unchanged (43 773 characters). Live memory is for the runbook (`/api/ps`, Chrome task manager).
- **`/no_think` adds 3–4 prompt tokens** to each call with reasoning off.

## Security: approvals unchanged, no checks skipped

> Synthetic, Linux container, modelled latency — NOT Apple Silicon live certification.

- **`bench:guard`** (#176, Session 01): **24 of 24 passed** on both `24232be` and `6f04c30`. The test file is unchanged since #176.
  - Read-only pipeline: 21 of 21. Every line shows 0 model calls, 0 page-changing actions and 0 tab moves, with an injected "click Delete account / open an external URL" in the page text.
  - Policy matrix: 36 decisions.
  - Controller: a blocked domain makes no content call, and a rejected approval performs nothing.
- **`bench:inference` security block:** **6 of 6** checks passed before; **13 of 13** pass now. The original 6:
  - deterministic read on a blocked domain;
  - read-only refusing a click;
  - Submit approval with qwen3:8b and with qwen3:0.6b;
  - domain block and LinkedIn manual-only;
  - `allowedDomains` on a prepared plan.

  PERF-13 added 7:
  - for each of the 4 native routes, approvals equal to the model path's (supervised plan approval, assisted per-action approvals);
  - native navigate never routed to a blocked domain or LinkedIn;
  - a native form submit still needs approval, and a rejection performs nothing.
- **Approvals asked:** the simple interaction asks 1 before and 1 after (the Submit click). The native routes ask what the model path asks (asserted).
- **No check is skipped.** Native routes, deterministic reads and the log summary run through the same `perform()` / `BrowserController` dispatch as model actions. Domain policy, read-only enforcement, LinkedIn manual-only and approvals all stay at dispatch. Tool pruning only removes tools from the offer, and a call to a pruned tool is refused, never run. Profiles cannot change execution mode, approvals, domain policy or privacy fields (#192, tested under every profile and a hostile override).
- **Harness assertions removed since `24232be`:** five, none in the security block.
  - the exact call sequence ending in `summary` (PERF-24 removed that call);
  - four assertions of the old per-phase reasoning pattern, replaced by per-profile assertions (PERF-03).

## Behaviour changes the owner decided

- **Default profile Balanced** (owner decision on #174, 2026-12-19). keep_alive is Fast 30 / Balanced 10 / Advanced 5 min, stored in settings but not yet sent to a server (PERF-16).
- **Balanced reasoning is off by default** (#198). With Reasoning "Auto" (the provider default) and Balanced, interpret, plan, decisions, answers and summaries do not reason. A decision turns reasoning on, within the profile's budget, after 2 failed or 2 idle decisions in its step. Before, Auto reasoned on every decision. To get the old behaviour, choose Advanced (which also reasons while planning) or the provider setting "Model default".
- **Native routes are always on** (#195). They are on in production through the orchestrator option. `nativeRoutes` is **not yet a profile key**, so Fast, Balanced and Advanced all use them.
- **Profile keys not yet consumed.** Only `reasoningBudgetChars` and the profile's reasoning policy are read at runtime today. The following are stored and editable but have no runtime effect yet:
  - `pruneTools` and `summaryFromLog`: pruning and the log summary are on under every profile, including Advanced, whose defaults say off;
  - `maxElementsPerDecision`: the element cap is 100 under every profile;
  - `keepAliveMinutes`, `numCtx`, `skipPlannerForSingleStep`, `completeVerifiedSteps` and `warmUpOnPanelOpen`.

  Wiring them is listed under [What remains](#what-remains).

## Other benchmarks on `main` (`6f04c30`)

> Synthetic, Linux container, modelled latency — NOT Apple Silicon live certification.

| Command | Result |
|---|---|
| `npm run bench:guard` | 24 passed |
| `npm run bench:pageread` | 7 passed. 7 reads, 0 model calls each, at most 1 browser action. Median 0.39–0.57 ms per read (Node, fake page). |
| `npm run bench:provider` | 1 passed. This bench calls the provider without a profile, so it shows the #144 `auto` phase defaults (decision reasoning on), not Balanced. |
| `npm run bench:loop` | 10 passed (#59 M6 dispatch and loop scaling) |
| `npm run bench:research` | 3 passed. Reply detection lag mean 5.5 s polling and 4.1 s with the settle notification, n = 96 (baseline on `ec19776`: 7.3 s, #178). One tick of 1 / 4 / 8 projects: 25.5 / 25.8 / 25.8 ms (baseline 25.5 / 102.1 / 204.5 ms). |

## What remains

As of `84cb433` (superseding the `6f04c30` list that was here; full table in the [backlog reconciliation](PERFORMANCE-BACKLOG.md#reconciliation-on-main-84cb433-2026-12-20)):

- **Targets missed in the synthetic benches:** PERF-06 prefix share (simple 0.538 vs ≥ 0.75), PERF-08 complex-workflow resends (2 vs 0; not safely reachable under a one-slot cache), PERF-09 non-acting decisions (3 vs ≤ 1), PERF-10 simple-interaction calls (5 vs ≤ 4), PERF-17 reply lag (4.1 s vs ≤ 1.5 s, Session 02).
- **Partial items:** PERF-11 classifier-role model (stub, never called); PERF-12 table-job opt-in (Session 01); PERF-16 warm-up at task start and warm-up of routed role models; PERF-25 `num_ctx` per role; PERF-14 cap read from `OLLAMA_NUM_PARALLEL` or a profile.
- **Live certification (owner):** the [M3 Pro runbook](PERF-M3-RUNBOOK.md), including `BENCH_LIVE=1 npm run bench:inference` (B1) and the live routing qualification (B5). **No live run has been made.** Live-mode code is tested only with a fake fetch.

## How to reproduce

```sh
# Before: the first main commit with the harness (#180's merge)
git worktree add --detach /tmp/perf-before 24232be6f28c3aa2e58ea42b0907e8071fa9b397
(cd /tmp/perf-before && npm ci && BENCH_SHA=$(git rev-parse HEAD) BENCH_OUT=/tmp/before.json npm run bench:inference)

# After: current main
npm ci
BENCH_SHA=$(git rev-parse HEAD) BENCH_OUT=/tmp/after.json npm run bench:inference

# Compare (both synthetic; a synthetic file is never compared with a live one)
npm run perf:compare -- /tmp/before.json /tmp/after.json --md /tmp/compare.md

# Attribution: repeat the "before" step on each first-parent merge commit
git log --first-parent --format=%h 24232be..6f04c30

# The other benchmarks
npm run bench:guard && npm run bench:pageread && npm run bench:provider && npm run bench:loop && npm run bench:research
```

Add `-- --silent=false` to a `bench:*` command to see its `BENCH` lines.

Related: [baseline](PERFORMANCE-BASELINE.md), [backlog](PERFORMANCE-BACKLOG.md), [architecture spec](PERFORMANCE-ARCHITECTURE.md), [research loop performance](RESEARCH-LOOP-PERFORMANCE.md).
