# Performance and inference architecture (#174)

Status: **Specification (proposed), partly implemented.** Nothing in sections 3–17 is implemented by this document; what merged, and where it differs from this design, is in the [backlog reconciliation](PERFORMANCE-BACKLOG.md#reconciliation-on-main-84cb433-2026-12-20) (`main` @ `84cb433`, 2026-12-20). The current-state facts are cited from `main` @ `ec19776`. Measurements are in the [baseline](PERFORMANCE-BASELINE.md) and are **synthetic, Linux container, modelled latency**, never Apple Silicon results. The work items are in the [backlog](PERFORMANCE-BACKLOG.md).

Official-documentation facts behind §9, §10, §15 and §18 (Ollama, llama.cpp, MLX), and behind the Google Drive and Sheets performance work, are cited in [performance research](PERFORMANCE-RESEARCH.md), with corrections to this document listed there (§7).

Scope: issue #174 deliverables 1 (this spec), 2 ([baseline](PERFORMANCE-BASELINE.md)), 3 ([backlog](PERFORMANCE-BACKLOG.md)) and the start of 5 (`npm run bench:inference`). It builds on #144 / #168 (deterministic reads, request limits, reasoning budget, compression, snapshot lifecycle) and #59 ([PERFORMANCE.md](PERFORMANCE.md), [BENCHMARKS.md](BENCHMARKS.md)).

## Owner decisions (2026-12-19)

1. **Models.** `qwen3:0.6b`, `qwen3:1.7b`, `qwen3:4b` and `qwen3:8b` are installed on the M3 Pro. Routing defaults and the live model matrix use exactly these.
2. **Transport.** When the provider is Ollama, use its native API (`/api/chat`), falling back to the OpenAI-compatible endpoint (`/v1/chat/completions`). This gives full timings, `think` control, warm-up and `keep_alive`.
3. **Default profile.** Balanced.
4. **`keep_alive` per profile.** Fast 30 min, Balanced 10 min, Advanced 5 min. The value is editable in Settings.

## Coordination

| Work | Owner | Where |
|---|---|---|
| Spec, baseline, backlog, `bench:inference` | Session 03 (this PR) | `claude/modest-bell-2xwefv-perf-spec` |
| Per-call and per-task diagnostics, diagnostics UI (PERF-01) | Session 03, diagnostics agent | `claude/modest-bell-2xwefv-perf-diag` |
| Security guard bench (`bench:guard`), M3 Pro runbook, warm-up and keep-alive (PERF-16) | Session 01 | PR #176; `docs/PERF-M3-RUNBOOK.md` (planned) |
| Research loop: `bench:research`, event-driven reply completion, parallel projects | Session 02 | PR #178; R2 and R3 |

Files claimed by PR #169 (setup wizard) are out of scope for every item here.

## Security invariants (apply to every section)

These do not move, whatever the speed gain:

1. **Authorization is decided in code from the user's words and the start tab.** `decideScope` (`src/agent/scope.ts:111`) decides it. A classifier, a router or a model can only **narrow** it, for example by making a task read-only. They never widen it.
2. **Every browser action passes the same dispatch checks**, after any routing, compilation or model choice:
   - `readOnlyRefusal`, `hiddenTargetRefusal`, `checkTabAccess` and `checkAllowedDomains` in `ExecutionOrchestrator.runStep` (`src/agent/orchestrator/ExecutionOrchestrator.ts:1010-1017`);
   - then, in `BrowserController.executeAction` (`src/browser/BrowserController.ts:118-190`):
     - LinkedIn manual-only;
     - domain policy (`classifyAction`);
     - element resolution;
     - approval with revalidation.

   Skipping the model never skips these.
3. **Model output from any size is untrusted.** The untrusted block, `sanitizeUntrusted` and the `SECURITY_RULES` text (`src/agent/prompts.ts:5`) stay in every prompt that carries page data. Prompt reduction never removes them.
4. **Compiled plans and deterministic routes are re-validated on every run.** They store intent, never approvals, and sensitive actions ask again.
5. **Local-only privacy.** No new endpoint leaves the machine. The Ollama native API is the same origin as `/v1`, and `localOnly` still applies (`src/agent/providers/providerFactory.ts:20`). Diagnostics hold numbers only, never prompts or page text.

The benchmark enforces (2) on each routed path (baseline, "Security regressions"), and so does Session 01's `bench:guard`.

---

## 1. Current pipeline (survey, `main` @ `ec19776`)

The model-call counts are from the [baseline](PERFORMANCE-BASELINE.md). Prompt sizes are tokens by `estimateTokens` (chars/3.5).

### 1.1 Deterministic page reads (title, URL, text, headings, links, metadata, tabs)

- **Routing.** `decideScope` → `mode: 'page_read'` (`scope.ts:111-133`). Negated prohibitions are removed first. `answer: 'format'` when only named parts are asked for.
- **Execution.**
  - `start()` skips consent and provider checks for formatted reads (`ExecutionOrchestrator.ts:190-197`).
  - `run()` builds the spec and plan in code (`pageReadSpec`/`pageReadPlan`, `:540-553`).
  - One `inspectPage` action is taken (`pageRead.ts:34-45`), or Chrome's tab record for the title, URL and tabs.
  - `formatPageRead` writes the answer (`:604`).
- **Cost.** 0 model calls. 0–1 browser reads. Plan approval is still asked in supervised mode (`:546-551`).
- **Redundancy.** None found.

### 1.2 Page questions answered by the model ("summarize this page")

- **Routing.** `page_read` with `answer: 'model'`. One `inspectPage` (text capped at 6 000 characters, `pageRead.ts:42`), then `answerFromPage` (`ExecutionOrchestrator.ts:1283-1300`).
- **Cost.** 1 call (`PAGE_ANSWER_SYSTEM`, no tools), about 490 tokens on a small page and up to about 1 900 on a large one. Reasoning is off: phase `answer`, `reasoningFor` (`requestPolicy.ts:31-38`).
- **Compression.** `promptBudget` + `fitInspection` (`context/compress.ts:52,230`) size the read to the runtime context. Above about 3 000 tokens of context nothing changes, because of the 6 000-character read cap.

### 1.3 Simple interactions and complex workflows (act tasks)

**Calls.** Every act task makes these calls:

| Call | Where | Tools offered | Reasoning (`auto`) |
|---|---|---|---|
| Interpret | `TaskInterpreter.interpret` (`ExecutionOrchestrator.ts:555-566`) | `submit_task` | off (phase `planning`) |
| Plan | `TaskPlanner.plan` (`:570-586`) | `submit_plan` | off |
| One decision per loop turn | `ActionSelector.decide`, in the `runStep` loop (`:774-1100`) | 19 tools (`toolsFor`, `browserTools.ts:149-166`) | **on**, budgeted at 6 000 characters (`requestPolicy.ts:16,49`) |
| Summary | `summarize` (`:1578-1595`) | none | off |

**The decision loop.** Each loop turn:
- calls `buildContext`, which takes a fresh `snapshot` with up to 200 elements (`:1560`);
- renders `renderContext` (`context/ContextManager.ts:59-115`), with at most 150 elements and 14 history lines;
- sends system + tools + user turn again.

**Counts.**
- Simple interaction (2 fields + Submit): 7 calls, 16 354 prompt tokens.
- Complex workflow: 11 calls, 29 580 prompt tokens.
- A decision prompt is about 3 570 tokens, of which 2 471 are tool schemas and 732 the system prompt.

**Redundancy found** ([baseline, "What the baseline shows"](PERFORMANCE-BASELINE.md#what-the-baseline-shows)):
- **Interpret and plan as two calls.** For single-step tasks, the plan only rewords the goal.
- **System prompt and tool schemas resent on every decision.** About 90 % of a decision prompt.
- **A fresh snapshot per decision**, even right after `step_done` with no page change. That gives 4 redundant snapshots and 4 unchanged-page resends in the complex workflow.
- **A `step_done` decision after each step's last action.** That is 5 non-acting decisions in the complex workflow.
- **`requestToolCall` correction rounds** (up to 2, `llm.ts:29-60`) resend the whole prompt. They are not triggered in the baseline, but are counted as retries in diagnostics.
- **Plan revision** (`replanOrAsk`, `:1334`), at most once per task (`MAX_AUTO_REPLANS`, `:134`).

**Browser waits.**
- Every perform settles on a MutationObserver quiet period (`PageStateObserver.settle`, `src/browser/observation/PageStateObserver.ts:56-62`; event-based with a minimum wait).
- Navigation polls the tab status every 100 ms (`NavigationController.waitForLoad`, `src/browser/navigation/NavigationController.ts:67-75`).
- The orchestrator's `sleep` is used only for recovery delays (`ExecutionOrchestrator.ts:1076`).

### 1.4 Table jobs (`src/jobs/TableJobRunner.ts`)

- **Template.** `prepareTemplate` interprets and plans **once** per job (`TableJobRunner.ts:422-434` → `ExecutionOrchestrator.prepareTemplate`, `:249-263`).
- **Rows.** Each row runs `startPrepared` (`:521-525`), with no interpret or plan, but every decision goes through the model again.
- **Baseline.** 2 + 5 calls per row. The tool sequence is identical across rows. The rows are compilable, but nothing compiles them today.

### 1.5 Workflows (`src/workflows/**`)

- **Action steps are deterministic.** The model is not involved, and every action passes the same controller (`WorkflowRunner.ts:1-21`).
- **Agent and `if` steps** become a task with a fixed one-step plan: `runAgent`, `:532-580` → `startPrepared`, no interpret or plan. Their `allowedDomains` are enforced by `checkAllowedDomains`.
- **Gap.** This is the existing "compiled plan" mechanism. A recorded agent step is never turned into deterministic action steps (PERF-12).

### 1.6 Research orchestration, M6 (`src/research/**`)

- **Dispatch.** Assignments go to remote research sessions through `AssignmentDispatcher.dispatch` (`AssignmentDispatcher.ts:92-140`). `ResearchOrchestrator.sendSoon` sends them in the background (`ResearchOrchestrator.ts:387-395`).
- **Already parallel.** `SessionGate` (`adapters/SessionGate.ts:5-45`) allows 3 requests at once overall, 1 per session, with 1 s between starts on a session.
- **The extension makes no local model call here.** A session can point at a local server (an `api` session with a localhost base URL). For one Ollama with `OLLAMA_NUM_PARALLEL=1`, the parallel cap brings no gain (baseline: 160.6 s either way).

### 1.7 Research loop, M7 (`src/research/loop/**`)

- **The engine.** It types into web chats (ChatGPT, Perplexity, Gemini) and reads replies. It makes no local model call.
- **Completion is polled.**
  - A step runs every `pollIntervalMs` = 3 000 ms (`ResearchLoopEngine.ts:96-103`, scheduled at `:872`, the timer in `extension/background/index.ts:372`), plus a 1-minute alarm (`:388`).
  - A reply counts as finished when it is not generating, its text hash has been unchanged for `replyQuietMs` = 4 000 ms across polls, and the page has been quiet for at least 2 s (`:1645-1675`).
  - The content script already runs a MutationObserver (`ChatPage.watch`, `src/browser/content-side/chat/ChatPage.ts:52-58`). It only feeds `quietMs` (`:191`) back to the poll.
- **Cost.** Measured lag: 6 000 ms per reply with the default timing, and 25 inspections for one round.
- **Researcher turns** in a wave already advance in parallel. Projects step one after another in `tick()`. Both are Session 02's R2 and R3.

### 1.8 CRM (`src/crm/**`)

- No model calls. Preview is a dry run: 2 Sheets reads. An approved sync of 2 rows took 3 reads and 1 batched write.
- **Performance risk:** Sheets round trips only. Out of scope for inference work.

### 1.9 Provider layer (`src/agent/providers/**`)

**Transport.**
- **OpenAI-compatible only.** `OpenAICompatibleProvider.complete` posts to `${baseUrl}/chat/completions` (`OpenAICompatibleProvider.ts:116-140`).
- **Ollama native is used only for probes:** `/api/tags`, `/api/show`, `/api/ps` (`localProviders.ts:12,207,222,252`). llama.cpp is probed with `/props` (`:279`).

**Request controls.**
- **Reasoning:** Qwen3's `/no_think` switch is appended to the last user message (`OpenAICompatibleProvider.ts:66-73`), per phase (`requestPolicy.ts:31-38`). There is no native `think: false`.
- **`keep_alive`:** not sent, so Ollama's default (5 min) applies. There is no warm-up request.
- **`num_ctx`:** not sent. The runtime context is read from `/api/ps` (`localProviders.ts:252-256`) only to size reads and report truncation (`ExecutionOrchestrator.ts:1161-1166`).

**Streaming.**
- Streaming is on when progress is wanted (`stream: true`, `stream_options.include_usage`, `:133-135`).
- First-token and idle limits apply (`requestPolicy.ts:40-52`), and the reasoning budget aborts a long `<think>`.

**Usage and timings.**
- Usage is parsed from `usage.prompt_tokens` and `usage.completion_tokens` only (`:233`).
- llama.cpp `timings` and Ollama's native durations are not read.
- The client records `firstTokenMs` and `reasoningChars` per call (`TaskMetrics.recent`, `types.ts:312-341`).

**Prefix and KV-cache friendliness.**
- System prompt, then tools, then the user turn: decisions share a prefix of about 3 200 tokens (baseline: 58–67 % of prompt tokens reusable).
- The prefix is lost each time the request kind changes.
- In the user turn, the order is `TASK GOAL`, `PLAN`, `CURRENT STEP`, `NOTES`, `RECENT HISTORY`, `VALUES`, `CURRENT PAGE`. The history (changes every call) comes before the page, so the page never joins a cached prefix.
- `toolsFor` changes the tool set when vision, OCR or read-only switch. The tool order is stable.

---

## 2. Target architecture (overview)

```mermaid
flowchart LR
  U[Instruction + start tab] --> S[decideScope - authorization]
  S --> C[classifyComplexity - rules, optional 0.6b]
  C -->|deterministic| D[Native route: inspect, tab record, simple act]
  C -->|simple / complex| R[ModelRouter: role -> model, think, num_ctx]
  R --> P[Prompt builder: stable prefix, pruned tools, DOM delta]
  P --> T[Transport: Ollama /api/chat or OpenAI /v1]
  D --> X[Dispatch checks + BrowserController policy and approvals]
  P --> X
  W[Compiled plan replay] --> X
  T --> M[Diagnostics: per-call metrics]
  X --> M
```

All three routes converge on the same dispatch checks (X). The classifier and the router influence only cost.

## 3. Task complexity classifier

**Current state.** `decideScope` (`scope.ts:111`) classifies authorization (`page_read` / `read` / `act`), not cost. Everything that is not a page read gets the full interpret → plan → decide pipeline.

**Design.** `classifyComplexity` extends scope; it does not replace it. It runs after `decideScope`, with rules first:

```ts
// src/agent/complexity.ts (new)
export type Complexity = 'deterministic' | 'simple' | 'complex';
export interface ComplexityDecision {
  complexity: Complexity;
  /** Why, in words shown in diagnostics (no page text). */
  rationale: string;
  source: 'rules' | 'classifier_model';
  /** For 'deterministic': the native route (see §4). */
  route?: NativeRoute;
  /** For 'simple': the predicted number of plan steps (1 → skip the planner, §11). */
  steps?: 1;
}
export function classifyComplexity(scope: TaskScope, instruction: string, opts?: { classifier?: ComplexityModel }): Promise<ComplexityDecision>;

export interface ComplexityModel {
  /** One call to the classifier role (qwen3:0.6b, think off, 1 tool with an enum); its answer only lowers cost, never widens scope. */
  classify(instruction: string, signal?: AbortSignal): Promise<Complexity>;
}
```

**Rules, in order:**
1. `scope.mode === 'page_read'` → deterministic (#168).
2. A single imperative on a named control, with no conditionals, loops or "and then" → `simple`. Examples: "click Save", "type X into Name", "open https://…", "scroll down". A native route is offered only for the forms in §4.
3. More than one clause, a condition, a loop over values, another site or a search → `complex`.
4. Ambiguous → classifier model if the profile enables it, else `complex`.

**Security.** The classifier output never changes `task.scope` or `spec.readOnly`, except to set read-only. A misclassification costs time, never authorization: a `simple` task still runs every action through dispatch.

**Measured by:**
- calls per task for each `bench:inference` scenario;
- a new fixture set of 60 synthetic instructions, with labelled complexity and the expected route, asserted at ≥ 95 % rule agreement;
- the share of tasks classified by rules vs by model.

## 4. Deterministic routing to native browser APIs

**Current state.** #168 routes page reads (`pageRead.ts`, `readOnly.ts`). PERF-13 adds the act forms below and `find_text` (`nativeRoute.ts`, behind the orchestrator's `nativeRoutes` option, on in production). As implemented, the resolved element is dispatched by ref from a fresh snapshot (exact name match, exactly one visible, enabled element; resolved again when the step runs), the plan step carries the route, not the ref, and a verified action completes the step and the summary with no model call.

**Design.** Extend `NativeRoute` with a small, closed set of act forms parsed by rules:

```ts
export type NativeRoute =
  | { kind: 'page_read'; scope: TaskScope }                       // existing (#168)
  | { kind: 'navigate'; url: string }                              // "open https://…" (same-tab)
  | { kind: 'click_named'; role?: 'button' | 'link'; name: string } // "click the Save button"
  | { kind: 'type_named'; label: string; text: string }            // "type X into the Email field"
  | { kind: 'scroll'; direction: 'up' | 'down' | 'top' | 'bottom' }
  | { kind: 'find_text'; text: string };                           // "is 'X' on this page?" → waitFor/extract
```

**How a route runs.** It becomes a one-step plan whose action is a `BrowserAction` with a **name target, not a ref**. It is dispatched through `perform()`, so it gets:
- the read-only, tab and domain checks;
- `BrowserController` resolution, so an ambiguous name is refused (DOM-001);
- policy and approval.

A failed resolution falls back to the model pipeline (`simple`) with the failure as a note. It never guesses.

**Security.**
- Navigation URLs go through `normalizeNavigableUrl` and the manual-only check, as today.
- `type_named` refuses sensitive fields (password, OTP, payment) in the controller, as today.
- In supervised mode the plan is still shown for approval.

**Measured by:** native-route scenarios in `bench:inference`. Expect 0 model calls and the same approvals asked as the model path (assert equality).

## 5. Multi-model routing

**Current state.** One provider and one model (`ModelProviderConfig.model`, `types.ts:117-147`). `createProvider` builds it (`providerFactory.ts:14-24`).

**Design.** Routing by **role**, resolved per request from the phase and the complexity:

```ts
// src/agent/providers/routing.ts (new)
export type ModelRole = 'classifier' | 'browser_decision' | 'reasoning';
export interface RoleModel {
  model: string;              // e.g. 'qwen3:1.7b'
  think: 'off' | 'on' | 'budgeted';
  numCtx?: number;            // native API only
}
export interface ModelRouting {
  roles: Record<ModelRole, RoleModel>;
  /** Escalate a decision to the reasoning role after this many failed or idle decisions in a step. */
  escalateAfter: number;
}
export interface RouteChoice {
  role: ModelRole;
  model: string;
  think: RoleModel['think'];
  /** Shown in diagnostics: "simple task: browser_decision", "escalated after 2 failed decisions", "qwen3:4b not installed: fell back to qwen3:8b". */
  rationale: string;
  fallback?: { wanted: string; reason: 'not_installed' | 'load_failed' };
}
export function routeRequest(phase: RequestPhase, ctx: { complexity: Complexity; stepFailures: number; idle: number }, routing: ModelRouting, installed: ReadonlySet<string>): RouteChoice;
```

**Phase → role:**

| Request | Role |
|---|---|
| interpret, plan | `reasoning` for `complex`; `browser_decision` for `simple` |
| decide | `browser_decision`; escalates to `reasoning` after `escalateAfter` failures or idle decisions, or for a `condition` step in Advanced |
| answer, summary | `browser_decision` |
| complexity fallback | `classifier` |

**Missing models.**
- `installed` comes from the existing `/api/tags` probe (`localProviders.ts:222`, cached per preflight).
- A role whose model is missing falls back to the next larger installed Qwen3. If there is none, it falls back to the configured main model, with `fallback` set. The task never fails only because a smaller model is missing.
- A model that fails to load (HTTP 500 or a load timeout) is marked unavailable for the session and the request is retried once on the fallback.

**Per-profile defaults:** see §16.

**Security.**
- One provider origin. Roles select models on the same local server, and `localOnly` is unchanged.
- A smaller model gets the same prompts, with the same `SECURITY_RULES` and untrusted markers.
- The benchmark runs the approval scenario on `qwen3:8b` and `qwen3:0.6b` and asserts the same outcome.

**Measured by:**
- the selected model and the rationale per call (diagnostics);
- modelled time per size in `bench:inference`;
- in the live protocol, the success rate per role and model on the synthetic task set.

## 6. Reasoning control

**Current state.**
- `reasoning: 'auto'` turns Qwen3 reasoning off for planning, answers and summaries with `/no_think`.
- Decisions keep it, with a budget of 6 000 characters (`requestPolicy.ts:16,31-38`). A budget overrun retries once without reasoning (`ExecutionOrchestrator.ts:1152`).
- The baseline: reasoning is 2 400 of 3 190 generated tokens in the complex workflow (modelled 118 s of 156 s on 8B).

**Design.**
- **Native `think`.** On the Ollama native transport, send `think: false` or `think: true` instead of appending `/no_think`. `/no_think` stays the fallback on `/v1`. With `think: true`, read reasoning from `message.thinking` (not `<think>` in content).
- **Policy per role and profile** (§16):
  - `browser_decision`: think off by default;
  - `reasoning`: think on, budgeted;
  - an escalated decision turns it on.
- **Budgets.** `reasoningBudgetChars` is set per profile. Reasoning tokens are counted from `eval_count` minus the answer, where the server reports it.

**Security.** Unchanged. The budget abort is already a clean retry, and no tool call is taken from reasoning (`modelOutput.ts`).

**Measured by:** reasoning tokens per task (diagnostics), and the `reasoning on vs off` scenario (baseline: 156 → 67 s modelled on 8B).

## 7. Prompt token reduction

**Current state.** About 3 570 tokens per decision: 69 % tools, 21 % system prompt, 10 % task, history and page (baseline).

**Design.**

1. **Tool pruning per step (PERF-05).** `toolsFor` takes a step profile:

   ```ts
   export interface ToolScope { kind: 'act' | 'condition'; readOnly: boolean; needs: ReadonlySet<'navigate' | 'form' | 'read' | 'tabs' | 'vision' | 'ocr' | 'delegate'> }
   export function toolsFor(scope: ToolScope): ToolDefinition[];
   ```

   - `needs` comes from rules on the step text ("type"/"fill" → form; "open"/"go to" → navigate). Unknown → all tools.
   - Control tools (`step_done`, `ask_user`, `give_up`, `remember`) are always offered.
   - A refused tool name is reported to the model with the list of available tools, as today.
   - Tool descriptions are shortened where the schema already says it, with security wording kept verbatim.
2. **Stable prefix order (PERF-06).** Order the request for prefix reuse:
   - system;
   - tools, in a fixed order;
   - the task header (goal, constraints, plan), stable for the task;
   - `CURRENT PAGE`;
   - the volatile tail: current step, notes, history, values, last extract.
   
   The untrusted markers and their content are unchanged. Only the section order changes. `SECTION_MARKER` sanitisation (`ContextManager.ts:23-37`) already covers every header.
3. **Snapshot diffing (PERF-08).** See §8.
4. **History.** At most 14 lines today (`ExecutionOrchestrator.ts:1549`). Keep the 6 most recent in full and collapse older verified results to one line each.

**Security.**
- The `SECURITY_RULES` block and the untrusted markers are never pruned.
- Tools are pruned by an allow-list in code from the step text, never by the model.
- A pruned tool is unavailable, never silently executed. Dispatch checks are unchanged.

**Measured by:** prompt tokens per decision and per task (`bench:inference` asserts an upper bound per scenario after each item), tool count per decision, and prefix reuse share.

## 8. Incremental DOM context and relevance filtering

**Current state.**
- `snapshot` with `maxElements: 200` before every decision (`ExecutionOrchestrator.ts:1560`).
- `renderContext` lists the first 150 in DOM order, "visible first" (`ContextManager.ts:82-90`).
- A 5 000-element page gives a 6 434-token decision prompt, over Ollama's default `num_ctx` of 4 096.
- Snapshot generations and ref records exist (#168, `PageSnapshot.generation`).

**Design.**

```ts
// src/agent/context/domDelta.ts (new)
export interface DomView {
  generation: number;
  url: string;
  /** Stable element identity (role, name, tag, landmark) → ref, from #168's ref records. */
  keys: Map<string, string>;
  rendered: string;
}
export type DomDelta =
  | { kind: 'unchanged'; generation: number }                    // "CURRENT PAGE: unchanged since your last decision"
  | { kind: 'delta'; added: ResolvedElement[]; removed: string[]; changed: ResolvedElement[] }
  | { kind: 'full'; view: DomView };                             // navigation, new document, or > 40 % changed
export function diffSnapshot(prev: DomView | undefined, next: PageSnapshot): DomDelta;

// src/agent/context/relevance.ts (new)
export function rankElements(els: readonly ResolvedElement[], step: string, opts: { limit: number; keepRefs: ReadonlySet<string> }): ResolvedElement[];
```

**Relevance ranking.** In code, with no model:
- name and label token overlap with the step text and the task inputs;
- role fit ("type" → textbox, "click … button" → button);
- in-viewport first;
- landmarks (main over nav or footer);
- elements acted on in this step are kept.

`limit` comes from the profile (§16). The rest is summarised as "(+N more elements not shown; scroll or use extract_text)", as today.

**Delta only within one document generation.** A new document or navigation sends the full view. A stale ref is still refused at dispatch (#168), so a delta can never revive an old ref.

**The snapshot itself.** Keep taking it before each decision; it is cheap in the browser and needed for ref validity. What changes is what is **sent**. A snapshot identical to the previous one (baseline: 4 per complex workflow) is sent as `unchanged`.

**Security.**
- Hidden-element refusal, stale-ref refusal and approval revalidation are unchanged, because they work on the controller's resolution, not on the prompt.
- Ranking never promotes an element the snapshot marks hidden.

**Measured by:** page tokens per decision, unchanged-page resends (target 0), max prompt tokens on the 5 000-element page (target ≤ 4 096 for Balanced), and the compression ratio.

**As implemented (PERF-08).** Decisions are stateless calls, so `unchanged` and a delta are sent as a follow-up message in the previous decision's conversation (`ActionSelector`), only while a one-slot prompt cache still holds it and the follow-up saves ≥ 25 % and ≥ 128 tokens: same decision kind, same tool set, same document and address, no screenshot, no other model request in between, at most 8 follow-ups, within the runtime context. Otherwise the stateless message, unchanged. After a navigation or tab change, a failed or uncertain action, or an approved one, the next decision always starts again with the full view (`freshViewAfter`). The diff (`domDelta.ts`, `diffView`) is over the rendered PERF-07 listing; the result and its limits are in the [backlog](PERFORMANCE-BACKLOG.md#perf-08--snapshot-delta).

## 9. Prompt prefix caching

**Current state.**
- Not addressed explicitly. The prefix order happens to put system and tools first.
- Modelled saving from a warm cache: 85 s vs 116 s (simple interaction, 8B).
- It is unknown whether Ollama hits the cache in practice.

**How the servers cache:**
- **Ollama.** The runner keeps each loaded model's KV cache per slot and reuses the longest matching token prefix of the next request on that slot. It survives only while the model stays loaded (`keep_alive`). With `OLLAMA_NUM_PARALLEL` > 1, requests may land on a different slot.
- **llama.cpp `llama-server`.** `cache_prompt` (on by default in recent builds) reuses the slot's KV prefix. `timings.cache_n` (where present) reports the reused tokens.
- **MLX (`mlx_lm.server`).** OpenAI-compatible. Prompt-cache reuse depends on the version, so the live protocol checks it.

**Design.**
1. A stable prefix (PERF-06), and the same model for consecutive decisions of a step. Routing switches models only between steps, or on escalation.
2. A per-call **cache hit estimate**: `cachedTokens = promptTokensEstimated − prompt_eval_count`, from the native API, clamped at ≥ 0.
   - llama.cpp: `timings.cache_n` when present.
   - `/v1` without timings: unknown, never guessed.
   - Whether Ollama's `prompt_eval_count` excludes cached tokens differs by version. The live protocol verifies it with two identical requests.
3. For llama.cpp, send `cache_prompt: true` explicitly (PERF-22).

**Security.** The cache stays on the local server. Nothing new is stored by the extension.

**Measured by:** the cache hit rate = Σ cached tokens ÷ Σ prompt tokens per task (diagnostics). `bench:inference` keeps a modelled "prefix reuse share" as the upper bound.

## 10. Model warm-up and keep-alive

**Current state.** No `keep_alive` is sent (Ollama's default is 5 min), and there is no warm-up. A cold 8B load is modelled at 3.5 s and must be measured live. `/api/ps` already reports which models are loaded (`localProviders.ts:252`).

**Design** (implementation by Session 01, PERF-16):
- **`keep_alive`.** The profile's value is sent on every native request: Fast `30m`, Balanced `10m`, Advanced `5m` (owner decision 4), editable in Settings and validated to 0–120 min.
- **Warm-up.**
  - When the side panel opens, or a task starts with a cold role model (per `/api/ps`), send `POST /api/chat {model, messages: [], keep_alive}` to load it. This is Ollama's documented way to load without generating.
  - It is done only for models the profile routes to, at most once per `keep_alive` window, and never for a remote provider.
  - The two Balanced models together are about 8 GB of weights at Q4_K_M, which fits an 18 GB M3 Pro.
- **Unload.** `keep_alive: 0` for a model the profile no longer uses, only when the user switches profile.

**Security.** Warm-up sends no page content and no user text (empty messages). It is local only.

**Measured by:** model load duration (`load_duration`), TTFT cold vs warm, and memory (`/api/ps` `size_vram`).

## 11. Eliminating redundant planning and inference

| Redundancy (baseline) | Change | Item |
|---|---|---|
| Interpret + plan as 2 calls | One `submit_task_and_plan` call for `complex` tasks. For `simple` tasks (one step, by rules), the spec and a one-step plan are built in code, as for page reads, and only the decision loop uses the model. | PERF-10 |
| `step_done` decision after the last action | After a verified action, check in code whether the step's success criterion is met: the expected page, the field values set, the result present. If it is, complete the step without a model call. Otherwise ask the model as today. Never for `condition` steps. | PERF-09 |
| Summary call | When every step is verified and no value needs wording, write the summary from the verified log (`fallbackSummary` exists). Otherwise call the model as today. | PERF-24 |
| Correction rounds resend everything | Keep, but count them as retries in diagnostics. A tool-call failure in Balanced escalates to the reasoning role instead of repeating the same model. | PERF-04 |

**Security.**
- Step completion by code uses only verified results (`ResultVerifier`). An unverified or uncertain action still goes to the model or the user, as today.
- The summary keeps the rule "only VERIFIED happened" (`SUMMARY_SYSTEM`).

**Measured by:** calls per scenario. Targets: simple interaction 7 → ≤ 4, complex workflow 11 → ≤ 8, with no change in approvals or outcomes.

## 12. Compiling repetitive workflows into deterministic plans

**Current state.**
- Workflows have deterministic action steps and agent steps (§1.5).
- Table jobs reuse one plan, but every row's decisions go through the model (§1.4): 5 calls per row, with an identical tool sequence.

**Design.**

```ts
// src/workflows/compile.ts (new)
export interface CompiledStep {
  action: Omit<BrowserAction, 'target'> & { target?: ElementIdentity }; // never a ref
  /** Template variables filled per row, e.g. {{email}}. */
  inputs: string[];
  /** Verification expected after the action (from the recorded verified result). */
  expect: Verification['status'];
}
export interface ElementIdentity { role: string; name: string; tag: string; landmark?: string; form?: string } // #168 ref record fields
export interface CompiledPlan {
  sourceTaskId: string;
  pageOrigin: string;
  steps: CompiledStep[];
  compiledAt: number;
  /** Hash of the plan and spec it came from; a changed template invalidates it. */
  templateHash: string;
}
export function compileFromTrace(task: TaskRecord): CompiledPlan | { refused: string };
export async function replay(plan: CompiledPlan, vars: Record<string, string>, dispatch: (a: BrowserAction) => Promise<ActionResult>): Promise<{ ok: true } | { fallback: string }>;
```

**Compiling.**
- A plan is compiled only from a completed task whose actions were all `verified`, with no `ask_user`, no uncertain step and no vision or point clicks.
- The owner confirms "use this as the plan for the remaining rows" in the table-job UI. This is an opt-in, per job.

**Replay.**
- Each action is dispatched through the same `perform` path: read-only, tab, domain and `allowedDomains` checks, then controller policy, resolution by identity, and approval.
- **Approvals are asked again for every sensitive action.** A compiled plan holds no approval.
- On any mismatch (element not found or ambiguous, different verification, navigation elsewhere), replay stops and that row falls back to the agent with the mismatch as a note.

**Security.**
- Policy is re-validated on every replay. Settings, domain lists and profiles are read at dispatch time, not at compile time.
- LinkedIn manual-only applies as always.
- Typed values come from row inputs, which are untrusted data. They are never interpolated into URLs without `normalizeNavigableUrl`.

**Measured by:** model calls per row after compilation (target 0), the fallback rate, and approvals asked per row (must equal the agent path).

**As built (PERF-12, Session 01).** The compiled plan is a workflow definition (format 2) rather than a separate `CompiledPlan`, and replay is the existing `WorkflowRunner` rather than a new `replay()`: one engine, with its exactly-once checkpoints, budgets, allowed sites and domain profiles. The expected verification is a typed postcondition read from the page (`require` / `expect`, [WORKFLOWS.md](WORKFLOWS.md#typed-step-checks-format-2-perf-12)).

## 13. Asynchronous parallel research orchestration

**Current state.**
- M6 is already parallel under `SessionGate` (§1.6).
- M7 researcher turns run in parallel within a wave, and projects run sequentially in `tick()` (Session 02, R3).

**Design.**
- **R3 (Session 02).** Parallel project steps under the existing per-project lock. Leases (`src/agent/multi/leases.ts`), account-wide caps and the scheduler still gate every send.
- **PERF-14 (M6).** Provider-aware concurrency: a per-origin cap in `SessionGate`. A local Ollama origin gets `min(maxConcurrent, OLLAMA_NUM_PARALLEL)`, default 1. **As built (#183):** the cap is the `SessionGate` option `localMaxConcurrent` (default 1); it is **not** read from a profile or from the server's `OLLAMA_NUM_PARALLEL`. Remote origins keep 3. This prevents queueing many requests on one local GPU, where parallelism only adds memory pressure.

**Security.** Unchanged:
- budgets (`usage.ts`);
- the one-request-at-a-time rule per session;
- the minimum interval;
- leases and approvals.

No provider limit is bypassed.

**Measured by:** `bench:inference` M6 makespan per cap (modelled), and Session 02's `bench:research`.

## 14. Event-driven response completion detection

**Current state.** Polling every 3 s plus a 4 s quiet time, so 6 s of lag per reply (§1.7). Inside a task, page settling is already event-based (`PageStateObserver`).

**Design** (Session 02, R2):
- The chat content script reports `replyFinished` when generation has stopped and the DOM has been quiet for `quietMs`, using its existing MutationObserver.
- The background steps that project at once.
- Polling remains the fallback and the source of truth after a service-worker restart.
- The completion rule is unchanged.

For agent tasks, PERF-08 applies the same idea to snapshots: an unchanged generation is sent as `unchanged` or a delta inside a cached decision conversation. **As built (#227, #243):** only when a local prompt cache still holds that conversation and it clearly pays; the synthetic complex workflow still has 2 unchanged-page resends (after a change of decision kind), by design.

**Security.** Nothing is typed or sent differently. An event only triggers an earlier `advance()`, which re-reads the page and applies the same checks.

**Measured by:** detection lag per reply (target ≤ 1.5 s with the default quiet time) and inspections per reply.

## 15. Ollama native transport

**Design** (owner decision 2, PERF-02):

```ts
// src/agent/providers/OllamaNativeProvider.ts (new), implements ModelProvider
interface OllamaChatRequest {
  model: string;
  messages: { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; images?: string[]; tool_calls?: unknown[] }[];
  tools?: { type: 'function'; function: { name: string; description: string; parameters: object } }[];
  stream: boolean;                   // NDJSON lines when true
  think?: boolean;                   // reasoning on/off for thinking models
  keep_alive?: string | number;      // '10m', 0 to unload
  options?: { num_ctx?: number; temperature?: number; num_predict?: number };
}
interface OllamaChatFinal {
  message: { role: 'assistant'; content: string; thinking?: string; tool_calls?: { function: { name: string; arguments: object } }[] };
  done: true;
  done_reason?: 'stop' | 'length' | 'load' | string;
  total_duration?: number;           // ns
  load_duration?: number;            // ns
  prompt_eval_count?: number;
  prompt_eval_duration?: number;     // ns
  eval_count?: number;
  eval_duration?: number;            // ns
}
```

**Selection.**
- `detectLocalProvider(baseUrl).kind === 'ollama'` → native, at `origin + /api/chat`.
- On HTTP 404 or 405, or a response without `done`, fall back to `OpenAICompatibleProvider` for the session and record the fallback in diagnostics.
- The same credential rules apply (none for local), the same no-redirect rule, and the same limits: first token, idle, reasoning budget on `thinking` length.

**`num_ctx`.**
- Sent per request: the profile value, raised to fit the estimated prompt plus output, up to the model's trained context from `/api/show`.
- A larger `num_ctx` than the loaded one makes Ollama reload the model. The value is therefore fixed per profile and role, not per request. Requests that would not fit are compressed first (`promptBudget`), and only then fail with advice.

**Security.**
- Same origin. `OLLAMA_ORIGINS` advice is unchanged.
- Tool arguments arrive as objects and are validated by the same `parseDecision`.
- `thinking` is never parsed for tool calls.

**Measured by:** the diagnostics fields of §17, populated from mock-server timing in tests (#174 test oracle).

## 16. Performance profiles

`Settings.performance.profile`. The default is `balanced` (owner decision 3). The table gives the exact defaults. Every value is editable in Settings → Model provider → Performance.

**Runtime status.** Applied today: reasoning budget, elements per decision, tool pruning, summary from the verified log, planner skip (PERF-10) and code-completed steps (PERF-09). With Ollama's native transport: `keep_alive` and warm-up (PERF-16) and `num_ctx` (PERF-25). Model routing (PERF-04) is the profile value `routeModels`, off in every profile; turned on, a role uses its model only with a passing live BrowserAgent qualification imported (`npm run bench:routing`), otherwise the configured model. Details: [LOCAL-MODELS.md](LOCAL-MODELS.md#performance-profiles-174-perf-15).

**As built on `main` @ `84cb433` (differences from the table below).** The table is the design. In the code (`src/agent/perf/profiles.ts`, `ProfileParameters`), the per-profile keys are `keepAliveMinutes`, `numCtx`, `reasoningBudgetChars`, `maxElementsPerDecision`, `pruneTools`, `skipPlannerForSingleStep`, `completeVerifiedSteps`, `summaryFromLog`, `warmUpOnPanelOpen` and `routeModels` (a boolean, not a `routing` object). Rows of the table that are **not** built as profile features:
- **Classifier model:** rules only in every profile; the classifier-role model is a stub with no caller (PERF-11).
- **Role models** (`browser_decision`, `reasoning`, and escalation to the reasoning role): the role → model map exists (`ROLE_MODELS` in `routing.ts`), but it is used only when `routeModels` is turned on, which is **off in every profile**, and only for models with an imported **live** qualification. By default every request uses the configured model.
- **Warm-up "on task start" (Advanced):** not implemented; Advanced has no warm-up. Fast and Balanced warm the configured model on panel open only.
- **Snapshot delta:** not a profile key; on in production for every profile (`snapshotDelta: true`).
- **Compiled plan replay for table jobs:** opt-in per job, for jobs without output columns ([WORKFLOWS.md](WORKFLOWS.md#table-job-rows-perf-12)). Independent of the profile.
- **Ollama parallel slots:** not a profile key; the local-origin cap is a `SessionGate` option (PERF-14).
- **`num_ctx`:** per profile, not per role (PERF-25).

| Parameter | Fast | Balanced (default) | Advanced |
|---|---|---|---|
| Classifier | rules only | rules, then `qwen3:0.6b` (think off) when ambiguous | rules, then `qwen3:1.7b` (think off) |
| `browser_decision` model | `qwen3:1.7b` | `qwen3:4b` | `qwen3:8b` |
| `reasoning` model (interpret/plan of complex tasks, escalations) | `qwen3:4b` | `qwen3:8b` | `qwen3:8b` |
| Think: interpret, plan, answer, summary | off | off | off for answer/summary; on (budgeted) for plan |
| Think: decisions | off | off; on after an escalation | on, budgeted (today's `auto`) |
| Reasoning budget (chars) | 2 000 | 4 000 | 6 000 (current default) |
| Escalate decision to the reasoning role after | 2 failed or idle decisions | 2 | — (already the reasoning model) |
| `keep_alive` | 30 min | 10 min | 5 min |
| Warm-up on panel open | browser_decision model | browser_decision model | none (on task start) |
| `num_ctx` | 8 192 | 8 192 | 16 384 |
| Elements per decision (`rankElements` limit) | 60 | 100 | 150 (current) |
| Snapshot delta | on | on | on |
| Tool pruning per step | on | on | off (all tools) |
| Single-step tasks: skip the planner | on | on | off |
| Code completes verified steps (PERF-09) | on | on | off |
| Summary from verified log when possible | on | on | off |
| Compiled plan replay offered (table jobs) | on | on | on (opt-in per job in all profiles) |
| Ollama parallel slots assumed (`OLLAMA_NUM_PARALLEL`) | 1 | 1 | 1 |

```ts
// additions to src/shared/types/settings.ts (coordinate: shared settings type)
export type PerformanceProfile = 'fast' | 'balanced' | 'advanced';
export interface PerformanceSettings {
  profile: PerformanceProfile;
  /** Per-profile overrides; absent fields use the profile's defaults above. */
  overrides?: Partial<Record<PerformanceProfile, Partial<ProfileParameters>>>;
}
export interface ProfileParameters {
  routing: ModelRouting;
  keepAliveMinutes: number;      // 0–120
  numCtx: number;
  reasoningBudgetChars: number;
  maxElementsPerDecision: number;
  pruneTools: boolean;
  skipPlannerForSingleStep: boolean;
  completeVerifiedSteps: boolean;
  summaryFromLog: boolean;
  warmUpOnPanelOpen: boolean;
}
```

The fields are additive and optional, and `mergeSettings` fills the defaults. There is no migration: absent means Balanced.

**Memory on the M3 Pro.**
- Balanced keeps 4B and 8B loaded: about 8 GB of weights plus KV cache at `num_ctx` 8 192.
- Fast keeps 1.7B and 4B: about 4 GB.
- The live protocol records `size_vram` and macOS memory pressure for each profile.

**Security.** Profiles change models, prompts and timing only. No profile changes approvals, execution mode, domain policy, read-only enforcement or privacy settings, and the settings UI does not group them together.

## 17. Diagnostics metric definitions

The diagnostics agent implements these (PERF-01). Field names are proposed here and final in that PR. Each metric is per call (`ModelCallRecord`) and per task (`TaskMetrics`). Content is never stored: numbers and the model name only.

| # | Metric | Definition | Ollama native `/api/chat` | llama.cpp `/v1` | OpenAI-compatible `/v1` (others) | Estimated otherwise |
|---|---|---|---|---|---|---|
| 1 | Total task time | `completedAt − createdAt` minus time awaiting the user (approvals, plan approval, questions) | client clock | client | client | — |
| 2 | TTFT | Request sent → first streamed byte of reasoning, content or tool call (`firstTokenMs`, exists) | client (NDJSON) | client (SSE) | client (SSE) | non-streamed: unknown |
| 3 | Prompt-eval duration | Time evaluating the prompt | `prompt_eval_duration` (ns → ms) | `timings.prompt_ms` | — | TTFT − load (streamed), flagged `estimated` |
| 4 | Inference duration | Generating reasoning and answer | `eval_duration` | `timings.predicted_ms` | — | total − TTFT, `estimated` |
| 5 | Input / output tokens | Prompt and generated tokens | `prompt_eval_count` / `eval_count` | `usage` or `timings.prompt_n` / `predicted_n` | `usage.prompt_tokens` / `completion_tokens` | `estimateTokens` of the request / answer, `estimated` |
| 6 | Tokens per second | Output tokens ÷ inference duration; prompt tokens ÷ prompt-eval duration | from 3–5 | `timings.predicted_per_second` | — | from estimates, `estimated` |
| 7 | Model load duration | Loading the model into memory | `load_duration` | — (`/props` only) | — | — |
| 8 | Browser execution duration | Sum of `ActionResult.durationMs` for the task's actions, including snapshots (`stages.browserMs`, exists) | client | client | client | — |
| 9 | Model calls per task | All requests, including correction rounds and budget retries (`model.calls`, exists) | client | client | client | — |
| 10 | Context compression ratio | Page characters sent ÷ page characters read (as in `bench:inference`), plus `omittedChars` from `fitInspection` | client | client | client | — |
| 11 | Cache hit rate | Σ cached prompt tokens ÷ Σ prompt tokens | estimated tokens − `prompt_eval_count` (verified live, §9) | `timings.cache_n` ÷ (`cache_n` + `prompt_n`) | unknown | — |
| 12 | Selected model and routing rationale | `RouteChoice.model` and `.rationale`, including fallbacks | client | client | client | — |
| 13 | Timeout and retry counts | Limits fired (`limit`: total, first_token, idle, reasoning_budget) and retries (correction rounds, budget retry, transport retry) | client | client | client | — |

Durations are reported in ms. Values that come from an estimate carry `estimated: true` and are shown as such.

## 18. Live measurement protocol (Ollama, llama.cpp, MLX)

The owner runs this on the M3 Pro. The step-by-step procedure is the [M3 Pro live runbook](PERF-M3-RUNBOOK.md) (PERF-21, Session 03), executed by the owner only; it uses the PERF-23 names (`BENCH_LIVE`, `BENCH_BASE_URL`, `BENCH_MODELS`) rather than the `BIA_BENCH_*` names below. Synthetic results here never stand in for it.

**1. Environment record.**
- macOS version, chip and memory, power source (plugged in), Low Power Mode off, Chrome version, extension build commit.
- Ollama version and its `OLLAMA_*` variables: `OLLAMA_CONTEXT_LENGTH`, `OLLAMA_NUM_PARALLEL`, `OLLAMA_MAX_LOADED_MODELS`, `OLLAMA_KEEP_ALIVE`, `OLLAMA_FLASH_ATTENTION`.
- `ollama list` (sizes and quantizations).

**2. Model matrix.**
- `qwen3:0.6b`, `1.7b`, `4b`, `8b` at the installed quantization (Q4_K_M tags by default).
- Optionally the 8B at Q8_0, if the owner pulls it.

**3. Per model, cold and warm:**
- Unload with `keep_alive: 0`, then run the synthetic task set. The first call is cold.
- Repeat it at once. That run is warm.

**4. Synthetic task set.** The `bench:inference` scenarios, driven against the live server:
- `BIA_BENCH_BASE_URL=http://localhost:11434/v1`;
- `BIA_BENCH_MODEL=qwen3:4b`.

This is a live mode of the harness (PERF-23). Each task is run 5 times; record the median and the p90.

**5. Per call, record** the §17 metrics from the native API. Verify the cache measurement: send the same request twice and compare `prompt_eval_count` and `prompt_eval_duration`.

**6. Reasoning on vs off.** The same set with `think: true` and `think: false`.

**7. Context.** `num_ctx` 4 096, 8 192 and 16 384. Record `size_vram` from `/api/ps` and macOS memory pressure (Activity Monitor) with Balanced's two models loaded.

**8. llama.cpp comparison.**
- `llama-server -m <same GGUF> -c 8192 -ngl 99 --parallel 1`, the same set through `/v1`.
- Read `timings` (`prompt_ms`, `predicted_ms`, `cache_n`).

**9. MLX comparison.**
- `mlx_lm.server --model <mlx-community Qwen3 4-bit>`, which is OpenAI-compatible, through `/v1`.
- Only client-side TTFT and total are available, plus `usage`.
- Note that the weights differ (MLX 4-bit vs GGUF Q4_K_M), so this compares runtimes plus quantization, not runtimes alone.

**10. Report** in the before/after template, labelled "live, M3 Pro". It replaces the [assumption tables](PERFORMANCE-BASELINE.md#assumptions) in `inferenceHarness.ts` through a reviewed PR.

**11. Security regression run.** `npm run bench:guard` and the `bench:inference` security block on the same build, plus the existing live checklist of #144 (tests 01–03).

## 19. Risks

| Risk | Mitigation |
|---|---|
| A smaller model makes worse decisions, causing more calls or wrong actions | Escalation after 2 failures. Measured per role in the live protocol. Dispatch checks and approvals unchanged. |
| Tool pruning hides the tool a step needs | Unknown needs → all tools. The refusal note lists the tools. Control tools are always present. Covered by `bench:inference` scenarios. |
| A snapshot delta hides a change the model needed | Full view on a new document or > 40 % change, and after a navigation, a failed or uncertain action or an approval. Refs are validated at dispatch. Deltas only within one generation. |
| Code completing steps falsely | Only verified results, only `act` steps with checkable criteria. Advanced turns it off. |
| Compiled-plan drift (the page changed) | Identity resolution with ambiguity refusal. Fallback to the agent per row. Approvals asked every time. |
| `num_ctx` changes force model reloads | Fixed per profile and role, not per request. |
| Two loaded models exceed memory on an 18 GB machine | Fast and Balanced footprints stay well under. Measured live. Advanced uses one model. |
| Ollama API differences between versions (`think`, cached token counting) | Version recorded. Fallback to `/v1`. Cache metric marked unknown when it cannot be verified. |
| Parallel local requests thrash the GPU | Per-origin cap = `OLLAMA_NUM_PARALLEL` (PERF-14). |
| Shared settings and schema edits collide with other sessions | Additive optional fields. Claimed on #174 before editing `settings.ts`, `types.ts` and `messages.ts`. |
