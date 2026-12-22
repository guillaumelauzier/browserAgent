# Agent recovery supervisor and local model providers (Milestone 8)

Issue: #9. This document records the recovery contract of the browser agent
(`src/agent/recovery`) and the local provider support
(`src/agent/providers/localProviders.ts`). Everything here is verified by unit
and integration tests with synthetic fixtures. **No live Ollama or llama.cpp
server was used** (see Limitations).

## 1. Failure taxonomy

`failureTaxonomy.ts` puts every failure into one class, deterministically:
by error code and typed details, never by asking a model.

Each classification carries:

* `effect`:
  * `none`: nothing happened;
  * `possible`: the action may have touched the page and its result is unknown.
* `retrySafe`: repeating the identical operation cannot duplicate an effect.
* `tier`: which recovery tier handles it (`deterministic`, `replan`, `escalate`).

### Browser actions (`classifyActionResult`)

| Class | Codes | Effect | Tier |
| --- | --- | --- | --- |
| `targeting` | TARGET_NOT_FOUND, AMBIGUOUS_TARGET, STALE_REF, INVALID_ACTION | none | replan |
| `transient` | TARGET_NOT_INTERACTABLE, TARGET_OCCLUDED; TIMEOUT and CONTENT_SCRIPT_UNAVAILABLE of **idempotent** actions | none | deterministic |
| `navigation` | NAVIGATION_FAILED of an idempotent action | none | deterministic |
| `uncertain_effect` | TIMEOUT, CONTENT_SCRIPT_UNAVAILABLE, NAVIGATION_FAILED, INTERNAL (or any new code) of a **non-idempotent** action | possible | replan, guarded |
| `permission` | PERMISSION_REQUIRED, CONSENT_REQUIRED, AUTH_REQUIRED | none | escalate |
| `policy` | POLICY_BLOCKED, TAB_NOT_OWNED | none | replan |
| `user_decision` | APPROVAL_REJECTED | none | escalate |
| `stale_approval` | APPROVAL_STALE | none | replan |
| `tab_gone` / `restricted_page` | TAB_NOT_FOUND / RESTRICTED_PAGE | none | replan |
| `budget` | BUDGET_EXCEEDED | none | escalate |

`STALE_REF` is handled before the other `targeting` codes (#144): the page is
read again and the model chooses again, up to `maxStaleRefreshesPerStep` (3)
times per step, without counting towards the replan limits or the
consecutive-failure limit; after that the user is asked to wait until the
page settles. See [the ref lifecycle](ARCHITECTURE.md#ref-lifecycle-144).

Idempotency comes from the existing `isIdempotent`: reads, navigate, reload,
scroll, select, check, switch tab, and typing that clears the field and
presses no Enter.

### Model providers (`classifyProviderError`)

The provider client now tags each error with `details.reason`: `offline`,
`timeout`, `http` (with `status`), `invalid_json`, `no_choices`,
`invalid_output` (from `requestToolCall`, with the last `finishReason`) or
`cancelled`.

| Class | From |
| --- | --- |
| `provider_offline` | connection failed |
| `provider_timeout` | request timed out |
| `provider_auth` | HTTP 401/403 |
| `provider_missing_model` | HTTP 404 |
| `provider_rate_limited` | HTTP 429 |
| `provider_context_overflow` | HTTP 400/413/500 whose message is about the context size |
| `provider_unavailable` | other 5xx |
| `provider_invalid_output` | invalid JSON, no choices, or no valid tool call after corrections |
| `provider_cancelled`, `provider_not_configured` | cancellation; missing settings |

A model request never touches the page, so every provider failure has effect
`none`. All provider failures **pause** the task with an explanation (tier
escalate). Nothing is retried behind the user's back, beyond the client's
existing bounded retries for remote 429/5xx and network errors.

## 2. Recovery decisions (`RecoverySupervisor`)

After each action result, the orchestrator asks
`RecoverySupervisor.afterResult`. It decides in three tiers:

1. **Deterministic.** `transient` or `navigation` failures of an idempotent
   action are retried with a delay of 400 ms × attempt. At most
   `maxRetries` (2) retries are made.
2. **Bounded replanning.** For the other replan classes, the model gets the
   error as a note together with a fresh snapshot, and chooses again. Each
   such replan counts towards two limits:
   * `maxReplansPerStep` (6) per step;
   * `maxReplansPerTask` (24) per task, stored on the task as
     `TaskRecord.recovery.replans`, so the count survives a restart.

   When a limit is reached, the decision becomes a question to the user.
3. **Escalation.** In these cases the user is asked:
   * `permission`, `user_decision` and `budget` failures;
   * `maxConsecutiveFailures` (4) failed actions in a row within a step;
   * either replan limit is reached.

   The task waits in `awaiting_user`.

When the user answers, the replan count restarts and any recorded uncertain
action is cleared. The user's answer is the decision.

### Unsafe recovery rejection

When a non-idempotent action fails with `uncertain_effect`, the supervisor
records it in `TaskRecord.recovery.uncertain`. The record holds:

* the action;
* the element it resolved to (role and name), when known;
* the step;
* the error code.

The model's note tells it that the outcome is unknown, so it should inspect
the page and not repeat the action.

Before any later action of that step is executed, `RecoverySupervisor.vet`
compares it with the recorded action:

* the same action type and parameters (text, key, URL…);
* and the same element, recognised in one of two ways:
  * by ref;
  * by role and accessible name, using the current snapshot to resolve a new
    ref, because a re-render gives the element a new ref.

If they match, the action is **not executed**. The user is asked: "I tried
'Click "Pay now"' and the result is unknown (TIMEOUT); it may already have
happened…". The model may still observe the page, act on other elements, or
finish the step; finishing it clears the record.

This adds to the existing interrupted-action handling
(`pending.kind = 'uncertain_resume'` after a worker restart) and does not
replace it.

## 3. Local model providers

Installation, troubleshooting, model discovery, the pre-task check and how
reasoning and text tool calls are read: [local models](LOCAL-MODELS.md).

Ollama and the llama.cpp server both serve an OpenAI-compatible
`/v1/chat/completions`. The existing `OpenAICompatibleProvider` is reused
unchanged for chat requests.

### Detection (`detectLocalProvider`)

A server is local only if its host is a loopback address (`localhost`,
`127.0.0.1`, `[::1]`, `*.localhost`). The port then decides the kind:

* 11434: Ollama;
* 8080: llama.cpp;
* anything else: a generic local server.

### Policy

* **A timed-out request is never resent to a local server.** It is still
  generating the abandoned answer, so a resend only doubles its load
  (`retryTimeouts = false`). Remote providers keep the existing retries.
* **Specific advice.** Provider failures from a local server come with
  advice: how to start it, `ollama pull <model>`, raising the timeout or the
  context size, or choosing a model with tool calling.

### Capability probe (`probeProvider`)

The probe runs only when the user clicks **Test connection** in Settings. It
never sends a prompt and uses only documented endpoints:

| Server | Endpoints | Reports |
| --- | --- | --- |
| Ollama | `GET /api/tags`, `GET /api/version`, `POST /api/show` | reachable (network failure, timeout and missing host access told apart), origin refused (HTTP 403, `OLLAMA_ORIGINS`), model installed (`name` and `name:latest`, any case), `tools` and `thinking` capabilities, `*.context_length`, runtime `num_ctx` from the model's parameters |
| llama.cpp | `GET /health`, `GET /props`, `GET /v1/models` | reachable or still loading, `n_ctx`, `chat_template_caps.supports_tools` (what the template supports: still true with `--no-jinja`), loaded model |
| other local | `GET <base>/models` | reachable, model listed |
| remote | none | skipped; remote providers get only the existing one-prompt test |

If the local server is unreachable or lacks the model, Test connection
reports that and sends no chat request.

The Settings presets now include "llama.cpp server (local)",
`http://localhost:8080/v1`.

### Evaluation

| Server | Chat API | Tool calling | Notes |
| --- | --- | --- | --- |
| Ollama | OpenAI-compatible `/v1` | per model (`tools` capability in `/api/show`) | The extension origin must be allowed (`OLLAMA_ORIGINS`). Context window depends on `num_ctx`. |
| llama.cpp server | OpenAI-compatible `/v1` | only with `--jinja` and a template that supports tools | Serves the model it was started with. Context is set with `--ctx-size`. |

`llama-server --no-jinja` refuses each request that offers tools (HTTP 500,
"tools param requires --jinja flag"). That answer is not retried; it is
classified as `provider_not_configured`, and the task pauses with the advice to
restart the server with `--jinja` (#134).

The agent requires tool calling. A model without it fails with
`provider_invalid_output`, and the task pauses with advice; it does not loop.

## 4. Tests

| File | What it checks |
| --- | --- |
| `tests/unit/recovery-supervisor.test.ts` (12 tests) | taxonomy classes and effects; provider classes from typed details; tier 1 bounded retries of idempotent actions only; recording of an uncertain action; unsafe-repeat rejection by ref, by re-rendered ref (role and name) and by locator; different elements and observation allowed; parameter comparison; per-step and per-task replan limits; escalation cases; local-server advice; no resend of a timed-out local request; error reason tags |
| `tests/unit/local-providers.test.ts` (8 tests) | detection; Ollama probe (installed, `:latest`, missing model, no tools, offline); llama.cpp probe (health, loading, `n_ctx`, tool support); remote never probed; Test connection sends no prompt when the server or model is missing |
| `tests/integration/recovery-orchestrator.test.ts` (4 tests) | the real orchestrator never repeats a timed-out click on the same, re-rendered button without the user; after the user answers, the click may be repeated and the task completes; continuing on another element works; repeated failures escalate; Ollama offline pauses with advice and touches no page |

The existing `ErrorRecoveryManager` tests still pass. It now delegates to the
supervisor. Mutation check: with the unsafe-repeat check disabled, 2 of these
tests fail.

## 5. Limitations

* **Not run on the owner's machine.** The cases of
  [local recovery validation](LOCAL-RECOVERY-VALIDATION.md) (#134) have been run
  by script against real Ollama and llama.cpp servers in a Linux container
  ([record](REAL-SERVICE-CERTIFICATION.md#local-model-recovery-134)); the
  owner's run is outstanding. The tests in §4 use synthetic probe responses
  modelled on the documented endpoints. Field names such as `chat_template_caps` (llama.cpp) and
  `capabilities` (Ollama) differ between server versions. A missing field
  reads as "unknown", never as supported.
* **Recognising "the same action".** Only exact parameters and the same
  element by ref or role and name count. A model that reaches the same
  effect by a different route (another button that does the same thing) is
  not caught; the page verification and approvals still apply.
* **Context overflow is detected, not handled.** The task pauses; the
  conversation is not compacted automatically.
* **Fixed limits.** The replan limits are constants (`DEFAULT_RECOVERY_LIMITS`),
  not user settings.
