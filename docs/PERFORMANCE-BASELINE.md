# Inference pipeline baseline (#174)

> **Synthetic, Linux container, modelled latency.** No Ollama, no GPU and no Apple Silicon were used. The model calls, prompt tokens, prefix overlap and browser operations below are measured on this code base. The milliseconds come from multiplying those counts by the [assumption tables](#assumptions); they are placeholders. This is **not** live M3 Pro certification. Live numbers come only from the owner's runbook (see [Live measurement protocol](PERFORMANCE-ARCHITECTURE.md#18-live-measurement-protocol-ollama-llamacpp-mlx)).

Status: baseline recorded on `main` @ `ec19776` (`ec197768972563a6044dde604bb94b1f3a28b7e9`) on 2026-12-19. It is the "before" column for every PERF item in the [backlog](PERFORMANCE-BACKLOG.md). The design is in the [architecture spec](PERFORMANCE-ARCHITECTURE.md).

The before-and-after comparison against `main` is in the [before-and-after report](PERFORMANCE-REPORT.md) (#174 deliverable 6; same synthetic method, not live).

## How to reproduce

```sh
BENCH_SHA=$(git rev-parse HEAD) BENCH_OUT=/tmp/inference-baseline.json npm run bench:inference
```

- **Harness:** [`tests/perf/inference-pipeline.perf.test.ts`](../tests/perf/inference-pipeline.perf.test.ts), with helpers in [`tests/perf/inferenceHarness.ts`](../tests/perf/inferenceHarness.ts) and the config [`vitest.perf.config.ts`](../vitest.perf.config.ts). It is not part of `npm test`.
- **Output:** one `BENCH` line per scenario. `BENCH_OUT` writes the full JSON (environment, assumption tables, every row).
- **Assertions:** invariants only. These are model-call counts per path, reasoning on or off per phase, bounded prompts, the dispatch concurrency caps, and the security outcomes. Timings are never asserted.
- **Determinism:** three runs back to back gave identical rows apart from heap deltas, which vary by at most ±3 MB.

## Compare two runs (PERF-23)

```sh
BENCH_SHA=$(git rev-parse HEAD) BENCH_OUT=/tmp/before.json npm run bench:inference   # on the base
BENCH_SHA=$(git rev-parse HEAD) BENCH_OUT=/tmp/after.json npm run bench:inference    # on the branch
npm run perf:compare -- /tmp/before.json /tmp/after.json --md /tmp/compare.md
```

- [`scripts/perf-compare.mjs`](../scripts/perf-compare.mjs) prints one Markdown table per scenario: metric, before, after, delta, % change and a verdict ("better" or "worse" by the metric's declared direction, "changed" when no direction is declared, e.g. approvals asked). Unchanged metrics are hidden; `--all` shows them.
- The header copies each file's `mode`: `synthetic, Linux container, modelled latency` or `live`. A synthetic file is never compared with a live one: the script exits with code 2 and says why. `--allow-mixed` compares them anyway and puts a warning row in the header. A file without a mode is refused the same way.
- `heapDeltaMB` varies by a few MB between identical runs; read it as noise.

## Live mode (PERF-23)

Live mode runs a small subset of the scenarios against a real model server **on the same machine**. It is for the owner's runbook (Session 01's M3 Pro runbook, `docs/PERF-M3-RUNBOOK.md`, can link here). It has not been run against a real server in this repository's CI or containers: only its guards and output shape are tested, with a fake fetch ([`tests/unit/perf-live-guard.test.ts`](../tests/unit/perf-live-guard.test.ts)).

```sh
ollama serve   # in another terminal, if it is not already running
ollama pull qwen3:0.6b && ollama pull qwen3:1.7b
BENCH_LIVE=1 BENCH_BASE_URL=http://127.0.0.1:11434 BENCH_MODELS=qwen3:0.6b,qwen3:1.7b \
  BENCH_SHA=$(git rev-parse HEAD) BENCH_OUT=/tmp/live-before.json npm run bench:inference
# after a change, the same command with BENCH_OUT=/tmp/live-after.json, then:
npm run perf:compare -- /tmp/live-before.json /tmp/live-after.json --md /tmp/live-compare.md
```

- **Scenarios, per model** ([`tests/perf/inferenceLive.ts`](../tests/perf/inferenceLive.ts)): deterministic read (`read: title`), simple interaction cold (the model is unloaded first with Ollama `keep_alive: 0`) and warm, the complex workflow, the simple interaction with reasoning on and off, and a native Ollama `/api/chat` probe (cold, warm, `think` on and off). The pages stay synthetic; only the model is real. The prompts are the synthetic fixture prompts.
- **Recorded:** per task, the wall time, model calls by kind, reasoning calls, HTTP errors, and the server's own figures read by the `callMetrics` parsers (`src/agent/providers/callMetrics.ts`): prompt and output tokens, cached tokens, prompt eval, generation and load time where the server reports them. Ollama's `/v1` endpoint reports token counts only; its durations come from the native probe. llama.cpp reports `timings` on `/v1`. Timings and outcomes are never asserted: a small model may not finish a task, and its row says so (`status`).
- **Output:** `mode: "live"`, host OS and architecture, CPU, memory, the loopback server origin and the model list. No prompt, page text, answer text or other hostname.
- **Guards:** live mode is off unless `BENCH_LIVE=1`, and refused when `CI` is set. `BENCH_BASE_URL` must be `http://` or `https://` on `127.0.0.1`, `localhost` or `::1`, with no credentials and no path other than `/v1`; any other host aborts before a request is made. Every request is checked again against that origin and never follows a redirect. The run stops if the server does not answer `GET /v1/models`. Without `BENCH_LIVE` the synthetic benchmark runs exactly as before.

## Method

- **The real pipeline.** Each task runs through:
  - `ExecutionOrchestrator` (scope, interpret, plan, execute steps, summary);
  - the production provider stack: `withRequestPolicy(new OpenAICompatibleProvider(…))`, as in `createProvider`;
  - the real `BrowserController` with `ApprovalManager` and the audit log. Domain policy, LinkedIn manual-only and approvals all run there.
  
  Only the page (`FakeContent`/`FakeTabs` from `tests/integration/fakes.ts`) and the model are synthetic.
- **The model** is a scripted OpenAI-compatible server (`scriptedModel`). It records every request and answers in Qwen3's format: a `<think>` block, then a native tool call. It reasons unless the request carries `/no_think`, exactly like Qwen3 does.
- **Token counts** use `estimateTokens()` from `src/agent/context/compress.ts`: `ceil(chars / 3.5)`, the product's own conservative estimate. No tokenizer is bundled. Real Qwen3 counts for English prose are typically 10–20 % lower.
- **Prompt layout for cache analysis:** the prompt is laid out the way Qwen3's Ollama template does it: system prompt, then tool schemas, then the user turn. "Prefix reuse" is the token length of the common prefix with the previous request of the same task. A warm KV/prefix cache could skip evaluating that part.
- **Redundancy detectors** (see `redundancy()`):
  - *duplicate requests*: an identical prompt sent earlier in the task;
  - *unchanged page resends*: a decision whose `CURRENT PAGE` block equals the previous decision's;
  - *separate interpret + plan*: two calls before the first action, where one could do both;
  - *non-acting decisions*: `step_done`, `remember` or `ask_user`, which need no browser action;
  - *redundant snapshots*: a snapshot identical to the previous one with no page change in between.
- **Compression ratio** = untrusted page characters sent to the model ÷ characters the browser returned from reads (snapshots, inspections, text). Lower means less page data per prompt. It is `null` when nothing was read.
- **Modelled time** (`modelTime()`):
  - *load* happens once if cold;
  - *prompt eval* = (prompt tokens − prefix reuse) ÷ prompt tokens/s;
  - *inference* = (reasoning + answer tokens) ÷ generation tokens/s;
  - *TTFT* is the first call's load + prompt eval + one generated token.
  
  "No prefix cache" evaluates every prompt in full. Browser time is the agent actions × `BROWSER_OP_MS`.

## Environment

Node v22.23.5, linux x64, `Intel(R) Xeon(R) Processor @ 2.10GHz` (4 vCPUs), Vitest 5.1.2, `--expose-gc`. Run on 2026-12-19. The source under test is `ec19776`; the branch adds only the harness, the docs and the npm script.

## Assumptions

These tables are placeholders until the owner's runbook replaces them, and the harness reads them from one place (`inferenceHarness.ts`). The 8B row sits in the range that public llama.cpp reports give for 7–8B Q4 models on M3 Pro class GPUs. The smaller rows are scaled roughly by parameter count. **None of them is measured.**

| Model (Q4_K_M) | Cold load ms | Prompt eval tok/s | Generation tok/s | Weights GB |
|---|---|---|---|---|
| qwen3:0.6b | 600 | 3 000 | 150 | 0.5 |
| qwen3:1.7b | 1 000 | 1 500 | 90 | 1.4 |
| qwen3:4b | 2 000 | 650 | 45 | 2.6 |
| qwen3:8b | 3 500 | 330 | 27 | 5.2 |

| Quantization (× Q4_K_M) | Prompt | Generation | Weights | Load |
|---|---|---|---|---|
| Q4_K_M | 1 | 1 | 1 | 1 |
| Q8_0 | 0.9 | 0.6 | 1.8 | 1.7 |

| Request kind | Answer tokens | Reasoning tokens when on |
|---|---|---|
| interpret | 80 | 250 |
| plan | 160 | 400 |
| decide / condition | 50 | 300 |
| answer / summary | 150 | 350 |

Browser operation time (ms, placeholders for a real Chrome tab):

| snapshot | inspect | extractText | resolve | perform | navigate | waitFor | other |
|---|---|---|---|---|---|---|---|
| 60 | 80 | 40 | 15 | 120 | 800 | 300 | 30 |

## Results

### Counts per scenario (measured)

Columns:
- **Calls (kinds):** model calls in total, then by kind.
- **Prompt tok total / max:** prompt tokens summed over the task, and the largest single prompt.
- **Out / reasoning tok:** answer tokens and reasoning tokens.
- **Prefix reuse:** the share of prompt tokens equal to the start of the previous prompt.
- **Browser ops:** agent actions, then how many of them were snapshots.
- **Redundant:** five counts, in this order:
  1. duplicate requests;
  2. unchanged page resends;
  3. separate interpret + plan;
  4. non-acting decisions;
  5. redundant snapshots.
- **Compr.:** the compression ratio.

| Scenario | Calls (kinds) | Prompt tok total / max | Out / reasoning tok | Prefix reuse | Browser ops (snapshots) | Redundant | Compr. |
|---|---|---|---|---|---|---|---|
| Read: title | 0 | 0 / 0 | 0 / 0 | — | 0 (title from Chrome's tab record) | 0 / 0 / 0 / 0 / 0 | — |
| Read: visible text | 0 | 0 / 0 | 0 / 0 | — | 1 (0) | 0 / 0 / 0 / 0 / 0 | — |
| Read: links | 0 | 0 / 0 | 0 / 0 | — | 1 (0) | 0 / 0 / 0 / 0 / 0 | — |
| Read: summary (model answer) | 1 (answer 1) | 490 / 490 | 150 / 0 | 0 | 1 (0) | 0 / 0 / 0 / 0 / 0 | 0.859 |
| Simple interaction (2 fields + Submit) | 7 (interpret 1, plan 1, decide 4, summary 1) | 16 354 / 3 606 | 590 / 1 200 | 0.622 | 7 (4) | 0 / 0 / 1 / 1 / 0 | 0.591 |
| Complex workflow (search, open, read, condition) | 11 (interpret 1, plan 1, decide 7, condition 1, summary 1) | 29 580 / 3 679 | 790 / 2 400 | 0.576 | 11 (8) | 0 / 4 / 1 / 5 / 4 | 0.607 |
| Table job, 3 rows from one template | 17 (interpret 1, plan 1, decide 12, summary 3) | 44 702 / 3 535 | 1 290 / 4 250 | 0.668 | 21 (12) | 0 / 0 / 1 / 3 / 0 | 0.502 |
| Actor on a 5 000-element, 200k-char page | 5 (interpret 1, plan 1, decide 2, summary 1) | 14 726 / 6 434 | 490 / 600 | 0.226 | 3 (2) | 0 / 1 / 1 / 1 / 0 | 0.248 |

The approval gate fired once in the simple interaction, for the Submit click, and was approved by the harness.

The three table-job rows produced the identical tool sequence (`type_text > type_text > click > step_done`, then a summary). That makes them compilable to a deterministic plan (PERF-12).

### Prompt composition (mean tokens per request kind, measured)

| Kind | Prompt | System prompt | Tool schemas (count) | User turn | Page data |
|---|---|---|---|---|---|
| interpret | 440 | 196 | 173 (1) | 64 | 0 |
| plan | 1 176 | 888 | 211 (1) | 69 | 0 |
| decide | 3 570 | 732 | **2 471 (19)** | 358 | 92 |
| condition | 1 924 | 488 | 952 (7) | 477 | 55 |
| answer / summary | 460–523 | 142–169 | 0 | 286–349 | 192–282 |
| decide, 5 000-element page | 6 420 | 732 | 2 471 (19) | 3 208 | 3 056 |

### Modelled model time (seconds, from the assumption tables)

These figures are illustrative products of the counts above, **not measurements**.

| Scenario | 8B cold: load / TTFT / prompt eval / inference / total | 8B warm | 8B warm, no prefix cache | 4B warm | 1.7B warm | 0.6B warm | 8B Q8_0 warm |
|---|---|---|---|---|---|---|---|
| Read: title, text, links | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Read: summary | 3.5 / 5.0 / 1.5 / 5.6 / 10.5 | 7.0 | 7.0 | 4.1 | 2.0 | 1.2 | 10.9 |
| Simple interaction | 3.5 / 4.9 / 18.7 / 66.3 / 88.5 | 85.0 | 115.9 | 49.3 | 24.0 | 14.0 | 131.3 |
| Complex workflow | 3.5 / 4.9 / 38.0 / 118.1 / 159.6 | 156.1 | 207.8 | 90.2 | 43.8 | 25.4 | 239.1 |
| Table job, 3 rows | 3.5 / 4.9 / 44.9 / 205.2 / 253.6 | 250.1 | 340.6 | 145.9 | 71.4 | 41.9 | 391.9 |
| Actor, 5 000 elements | 3.5 / 4.8 / 34.6 / 40.4 / 78.4 | 74.9 | 85.0 | 41.8 | 19.7 | 11.1 | 105.7 |

Modelled browser time (ms): reads 0–80; simple interaction 330; complex workflow 570; table job 990; actor on a large page 150.

### Reasoning on vs off (complex workflow, measured counts, modelled time)

| `reasoning` | Calls with reasoning | Reasoning tokens | 8B warm total s | 1.7B warm total s |
|---|---|---|---|---|
| `auto` (default) | 8 of 11 (all decisions and the condition) | 2 400 | 156.1 | 43.8 |
| `default` | 11 of 11 | 3 400 | 193.1 | 54.9 |
| `off` | 0 of 11 | 0 | 67.3 | 17.1 |

This is the baseline (before PERF-03). Since PERF-03, `auto` follows the performance profile: Fast and Balanced 0 of 11 (0 tokens), Advanced 10 of 11 (3 050 tokens); see [PERF-03](PERFORMANCE-BACKLOG.md#perf-03--reasoning-control).

### Context window (page answer on a 40 000-character page, measured)

| Runtime context | Prompt tokens | Page characters sent | ÷ browser read | ÷ full page |
|---|---|---|---|---|
| 2 048 | 1 110 | 3 157 | 0.481 | 0.079 |
| 4 096 | 1 923 | 6 002 | 0.914 | 0.150 |
| 16 384 | 1 923 | 6 002 | 0.914 | 0.150 |

Above about 3 000 tokens of context, the window changes nothing. The page read is already capped at 6 000 characters: `maxTextLength: 6_000` in `src/agent/readOnly.ts:62` and `src/agent/pageRead.ts:42`, and `renderInspection(…, 6_000)` in `src/agent/readOnly.ts:136`. Only a smaller window compresses further (`fitInspection`).

### Memory pressure (measured)

| Page | Answer prompt tok | Answer heap Δ MB | Actor max prompt tok | Actor heap Δ MB | Snapshot chars (200-element cap) |
|---|---|---|---|---|---|
| 3 elements, 600 chars | 490 | 0.4 | 3 480 | 1.0 | 933 |
| 5 000 elements, 200 000 chars | 1 923 | 0.7 | **6 434** | 2.4 | 43 773 |

Heap deltas are noisy (±3 MB) and measured in Node, not in Chrome.

### Research orchestration and CRM (measured counts, modelled time)

**M6 dispatch.** 3 researcher sessions × 2 assignments, through the real `AssignmentDispatcher` and `SessionGate`, with remote sessions and no local model call:

| Gate cap | Adapter calls | Peak concurrent | Modelled makespan, remote (20 s/answer) | Modelled makespan, one local 8B server (`OLLAMA_NUM_PARALLEL=1`) |
|---|---|---|---|---|
| 1 (sequential) | 6 | 1 | 120 s | 160.6 s |
| 3 (default) | 6 | 3 | 40 s | 160.6 s |

**M7 loop.** One project (setup, one round, completion) through the real `ResearchLoopEngine` with default timing (`pollIntervalMs` 3 000, `replyQuietMs` 4 000):
- 5 replies detected;
- 25 chat inspections over 16 engine steps;
- **completion detected 6 000 ms after each reply was complete on the page** (min = max = 6 000);
- 48 s of virtual time.

Session 02's `bench:research` (PR #178) measures this lag in more detail.

**CRM preview + approved sync of two new rows** (`CrmService` with the fake worksheet):
- 0 model calls;
- the preview made 2 Sheets reads and 0 writes (a dry run);
- the sync made 3 reads and 1 batched write;
- 2 rows were verified.

### Security regressions (assertions; the benchmark fails if one is bypassed)

| Routed path | Check | Result |
|---|---|---|
| Deterministic read (0 model calls) | Blocked domain refused before the page is read; audit `blocked` | pass |
| Read-only task through the model | `click` not offered; a requested click never reaches `perform` | pass |
| Act task, model qwen3:8b and qwen3:0.6b | Submit needs approval; rejected → `APPROVAL_REJECTED`, not performed, page unchanged | pass |
| Act task | Blocked domain and LinkedIn navigation → `POLICY_BLOCKED`, page unchanged | pass |
| Prepared plan (table job / workflow) | `allowedDomains` refuses a navigation outside them | pass |

These checks complement Session 01's `bench:guard` (PR #176), which covers the fast paths with stubbed browsers. Here the checks run through the real `BrowserController`.

## What the baseline shows

1. **Simple reads are already optimal.** They make 0 model calls and at most one browser read (#168). Nothing to gain there except keeping it that way.
2. **Tool schemas dominate decision prompts.** 19 tools take 2 471 of 3 570 tokens (69 %), and with the 732-token system prompt, 90 % of each decision prompt is fixed text. It is sent again on every decision (`ActionSelector.decide`, `src/agent/selector/ActionSelector.ts:10-27`). Pruning the tools per step (PERF-05) and a stable prefix (PERF-06) are the biggest prompt-eval levers.
3. **Reasoning is the biggest modelled cost.** On the complex workflow with 8B, generation is 118 s of 156 s, and reasoning on decisions is most of it. With `reasoning: 'off'` the modelled total drops to 67 s. Routing simple decisions to reasoning-off or a smaller model (PERF-03, PERF-04) matters more than any prompt trimming.
4. **A prefix cache already saves about a quarter of prompt eval** (8B warm: 85 s vs 116 s without, simple interaction), because the system prompt and tools come first. The cache is lost whenever the request kind changes (interpret → plan → decide → summary). `RECENT HISTORY` sits before `CURRENT PAGE` in the user turn (`renderContext`, `src/agent/context/ContextManager.ts:59-115`), so the page block is never part of a shared prefix.
5. **There is redundant observation.** In the complex workflow there are 4 snapshots identical to the previous one and 4 decisions that resend an unchanged page. Each new step starts with a fresh snapshot and a new decision whose first answer is `step_done` (5 non-acting decisions). Snapshot diffing (PERF-08) and an evidence-based step completion (PERF-09) target this.
6. **Interpretation and planning are two calls in every act task.** That is about 1 600 prompt tokens and, with reasoning off, about 240 output tokens before the first action (PERF-10).
7. **Large pages break Ollama's default context.** A decision on a 5 000-element page is 6 434 tokens with the 150-element cap. That is over Ollama's default `num_ctx` of 4 096, so the server silently cuts it unless `OLLAMA_CONTEXT_LENGTH` is raised. The orchestrator only reports it afterwards (`truncatedPrompts`). Relevance filtering of elements (PERF-07) and an explicit `num_ctx` on the native API (PERF-02) address this.
8. **Table rows repeat the same decisions.** 5 model calls per row with an identical tool sequence (PERF-12).
9. **M7 completion detection costs 6 s per reply** with the default timing. A content-script MutationObserver already exists (`ChatPage.watch`, `src/browser/content-side/chat/ChatPage.ts:52-58`), but completion is decided by polling (Session 02, R2).
10. **Parallel M6 dispatch helps only for remote sessions.** Against a single local Ollama it gains nothing unless the server serves several requests at once (PERF-14).

## Not measured here

- Real Qwen3 latency, Metal throughput and memory on the M3 Pro.
- Real Chrome content-script time.
- Ollama's actual prefix-cache hit rate.
- llama.cpp and MLX.

All of these are in the owner's live protocol ([architecture spec §18](PERFORMANCE-ARCHITECTURE.md#18-live-measurement-protocol-ollama-llamacpp-mlx)).
