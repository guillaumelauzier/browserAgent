# Local models: installation and troubleshooting (Ollama, Qwen3)

Status: **Implemented and tested with synthetic servers only.** No live Ollama
or llama.cpp run has been recorded. Live evidence belongs in
[real-service certification](REAL-SERVICE-CERTIFICATION.md) (#134).

This guide sets up BrowserAgent with a model that runs on your own machine.
The main example is Ollama with Qwen3 8B on an Apple-silicon Mac. llama.cpp's
`llama-server` and LM Studio work the same way through their OpenAI-compatible
endpoints.

## 1. Install and start the model

1. Install Ollama from ollama.com and open the app. Alternatively, run
   `ollama serve` in a terminal.
2. Download the model:

   ```bash
   ollama pull qwen3:8b
   ```

   `qwen3:8b` is about 5 GB. Check that it is installed with `ollama list`.
3. Check that the server answers:

   ```bash
   curl http://localhost:11434/api/version
   ```

## 2. Connect the extension

1. Open the side panel and go to **Settings → Model provider**.
2. Choose the **Ollama (local)** preset (base URL `http://localhost:11434/v1`).
   Leave the API key empty.
3. Press **Detect installed models** and allow access to `localhost` when
   Chrome asks.
   - The dropdown lists every installed model with its size and capabilities
     (`tools`, `reasoning`, `images`).
   - Models with tool calling are listed first. The agent needs tool calling,
     and `qwen3:8b` has it.
4. Optional settings:
   - **Request timeout.** A local model on a laptop can need 60–180 s for a
     long page. A timed-out local request is never resent, because the server
     is still generating it.
   - **Reasoning.** Qwen3 reasons before it answers. **Off** sends Qwen3's
     `/no_think` switch, which gives faster tool calls that are not cut off by
     a long reasoning. Reasoning is never treated as an action either way.
   - **Local-only inference.** Refuses any provider that is not on this
     machine. Page content then never goes to a cloud model, and nothing falls
     back to one when the local server fails.
5. Press **Save**, then **Test connection**.

The status line at the top of the card and on the Agent page shows the
connection: server and version, model, tool calling, reasoning and context.
It re-checks every 30 s while shown, and **Check again** re-checks now. A check
reads the server's own endpoints and never sends a prompt.

## 3. Before every task

A task starts, or a paused task resumes, only when the local server can serve
it:

- the server is running;
- it accepts this extension's origin;
- the model is installed;
- the model supports tool calling.

Otherwise the start is refused with the fix, and nothing is sent to the model
or done in the page. If the server stops during a task, the task pauses. Resume
checks the server again first.

## 4. Troubleshooting

| Status | Cause | Fix |
| --- | --- | --- |
| **Server not running** | Nothing answers on `localhost:11434`. | Open the Ollama app or run `ollama serve`. Check with `curl http://localhost:11434/api/version`. |
| **Server not running**, message mentions CORS / no access | The extension has no host access to `localhost`, so Chrome blocks the request before it leaves. This looks like a CORS error in DevTools. | Press **Save** in Settings → Model provider and allow access. Host access is per host, not per port. |
| **Extension not allowed** (HTTP 403) | Ollama checks the `Origin` of each request and refuses origins it does not allow. Some versions allow browser extensions by default, others do not. Chrome sends the extension's `Origin` header with POST requests but not with its GET requests, so `ollama list`-style checks can succeed while chat is refused. The status check therefore also reads `POST /api/show`. | Allow this extension's origin. The status message shows the exact `chrome-extension://<id>`. On macOS run `launchctl setenv OLLAMA_ORIGINS "chrome-extension://<id>"`, then quit and reopen Ollama. In a terminal: `OLLAMA_ORIGINS="chrome-extension://<id>" ollama serve`. |
| **Model not installed** | The configured name is not in `ollama list`. Names match without case, and `qwen3` means `qwen3:latest`. | `ollama pull <model>`, or pick an installed model with **Detect installed models**. |
| **No tool calling** | The model's template has no tools capability. | Choose a model listed with `tools`, for example `qwen3:8b`. |
| Task paused: "did not answer in time" | The answer took longer than the request timeout. This is common for the first request, while the model loads into memory. | Raise the timeout, or use a smaller model. Check `ollama ps` to see whether the model is loaded. |
| Task paused: "did not produce a usable tool call" | The model answered in prose after the correction rounds. | Try **Reasoning: Off**, a larger model, or a shorter task. |
| A task stays Running with 0 actions | Usually the model is slow, not stuck. A local 8B model takes about 10–20 s per decision. | Read the task's **Stage** line: "Waiting for the model … (call N)" with a growing time means inference is pending. The metrics line shows the average time per request. Pause cancels the pending request. With no stage change for minutes, see the server log. |
| Answers ignore earlier page content | Ollama runs a model with a fixed context (`num_ctx`). It **cuts a longer prompt silently**, and the OpenAI-compatible endpoint cannot change `num_ctx` per request. | Raise the server's default with `OLLAMA_CONTEXT_LENGTH=16384` (set it like `OLLAMA_ORIGINS`). Alternatively, create a variant with `PARAMETER num_ctx 16384` in a Modelfile. The status shows both figures: the model's maximum (`model context 40,960`) and what Ollama allocated for the loaded model (`loaded with 4,096`, from `/api/ps`). Below 8,192 it adds this advice. A request that fills the allocated context is logged as probably cut, and counted in the task's metrics. Token budgets that refuse to send an over-long request are tracked in #133. |

## 5. How answers are read

Implemented in `src/agent/providers/modelOutput.ts`, used by
`OpenAICompatibleProvider`.

- **Reasoning.** It can arrive in three ways: `reasoning` (newer Ollama),
  `reasoning_content` (llama.cpp, vLLM, LM Studio), or inline `<think>…</think>`.
  It is split off the content and kept apart.
  - It is never parsed for actions and never sent back to the model.
  - A tool call drafted inside the reasoning is ignored.
- **Answer cut off while reasoning.** The next correction round gets twice the
  answer budget, up to 4096 tokens, and a request to keep the reasoning brief.
- **Tool calls written as text.** This happens when a server's tool-call parser
  misses them. Examples are `<tool_call>{"name": …, "arguments": …}</tool_call>`
  and a bare or fenced JSON call.
  - They are recovered only when the request offered tools, and only for an
    offered tool name.
  - A recovered call goes through the same argument validation, approvals and
    policy as any other.
- **Malformed arguments.** Code fences, trailing commas, double-encoded JSON
  and object arguments are repaired. Anything else goes back to the model as a
  tool error, so it can correct the call.
- **Cancellation.** Stopping a task aborts the request, so Ollama stops
  generating. A cancelled request is never retried, including during the wait
  between retries.

## 6. Reading pages, progress and efficiency (#144)

A model that is merely slow can look stuck. These features tell the two apart,
and keep simple page questions cheap.

- **Stage.** While a task runs, the task view shows a stage and how long it has
  lasted. The stages are:
  - waiting for the model (which request, its call number);
  - checking the model's answer;
  - reading the page for the next decision;
  - running a browser action.

  The model-call count is saved before each request goes out, so the count you
  see while waiting is exact.
- **Metrics.** Requests and their average and maximum time, prompt and
  completion tokens (the server's own figures), corrections, failed requests,
  browser actions and their time, time to the first action, and decisions that
  led to no action. Only purposes and figures are kept, never prompt or page
  content.
- **Pause and stop.** Pause cancels a pending model request at once (it has no
  effect on pages). Resume continues from the same step. Stop ends the task
  while it waits.
- **Read-only tasks.** An instruction about the current page or tabs that only
  asks to read, inspect, list or summarise, and names nothing that changes a
  page, makes the task read-only. Other read requests ("find the cheapest
  hotel") may need navigation, so only the interpreter can flag them, never
  the reverse. A read-only coordinator delegates only to readers, and its
  helpers are read-only too.
  A read-only task:
  - is offered only reading tools (`inspect_page`, `extract_text`, `scroll`,
    `wait_for_text`, `list_tabs`);
  - has any click, typing, submission or navigation refused before execution,
    whatever the model asks;
  - shows "Read-only" on plan approval.
- **`inspect_page`.** One read-only call returns the address, title, selected
  metadata, visible headings, link labels and destinations, and optionally the
  visible text.
  - Links are http(s) only, without credentials, token-like query parameters
    or value-carrying fragments.
  - Only a fixed set of `<meta>` names is read.
  - Domain rules and manual-only sites apply as for any page read.
- **No model for common requests.** These requests about the current page are
  planned without the model, with one direct read: the address and title,
  headings, links, metadata, visible text, or a list of tabs. The answer is
  formatted from what was read, so they take 0 model calls. "Inspect" or
  "summarise this page" makes one call, to write the summary. Supervised mode
  still asks you to approve the one-step plan.
- **Fewer steps.** The planner is told which tools exist and that reading a
  page is one step. A read-only plan of several reading steps is combined into
  one. What was read is carried into the next step on the same page.
- **Steps that do not advance.** The agent does not act on elements the page
  snapshot reports as hidden. An interaction that already failed is not
  repeated in the same step. After 4 decisions in a row with no progress
  (refused or unavailable actions, rejected `step_done`), the plan is revised
  once, then you are asked. Remembering values and taking a screenshot count
  as progress.
  - The revised plan always needs your approval, in autonomous mode too.
  - The planner gets the reason as untrusted data.
  - Old step state, such as condition results and earlier reads, is cleared.
  - A `give_up` asks you directly, as before.
- **Freshness and retention.** A page read carries over to the next step only
  while nothing has acted on the page since. Page content kept for the answer
  is deleted when the task ends.

Benchmark: `npm run bench:inspect`. It is synthetic: a scripted Qwen3-style
server and a fixture page.

## 7. Diagnostics and build identity (#144)

Before a live test, check that Chrome runs the build you just made.

**Read the build id.** Every build is stamped with the commit it came from.

| Where | What it shows |
| --- | --- |
| `chrome://extensions` | The version name, for example `0.1.0 (6b69b6dbf11e)`. `, modified` means the working tree had uncommitted changes. |
| Agent page, bottom line | `Build 0.1.0 · 6b69b6dbf11e`. |
| Settings → Diagnostics | The panel's build. A red line appears when the background worker runs another build. Reload the extension and reopen the panel. |
| A task card | "Created by build X; this build is Y." when the task came from another build. |

Compare the commit with `git rev-parse --short=12 HEAD`. If they differ, run
`npm run build` and press reload on `chrome://extensions`. `npm run dev` also
builds the content script (`content.js`). A build without it fails with
`CONTENT_SCRIPT_UNAVAILABLE`: "The extension build is incomplete".

After a reload, the page may still hold the content script of the earlier
build. The extension asks the page which build it runs and replaces an older
script. Element references from the earlier script then read as unknown, and
the agent reads the page again. You never need to resolve a reference.

**Run the browser self-test.** Open the page to test, then Settings →
Diagnostics → **Run browser self-test**. It only reads the active tab of the
panel's window. It never clicks, types or navigates. Checks, in order:

| Check | Passes when |
| --- | --- |
| Build | The worker runs the same build as the panel. |
| Active tab | The window has an active tab. Shows its id and site only. |
| Page can be automated | The page is not `chrome://`, the Web Store or similar. |
| Site access | Access to the site is granted. A failure here is a warning: access given by opening the panel may still allow reading. |
| Content script | The page answers a ping with this build. |
| Tab title and address | Chrome reports them. Shows the title's length, never its text. |
| Page inspection | A read-only inspection returns. Shows counts of headings and links. |
| Page snapshot | A snapshot returns. Shows the element count. |
| Model provider | The provider is configured and ready. Shows kind and status only. |

A check that depends on a failed one is listed as skipped. Each row shows an
error code and the time it took.

**Failed actions in a task.** Each failed or refused action in Activity shows
its error code. The task card shows the last failure with a hint, for example
`PERMISSION_REQUIRED`: allow site access, then resume. The card also shows the
report computed from the task's records: objective met or not, actions
executed and verified, authorization (within scope or VIOLATION), and whether
the document stayed the same.

**Export diagnostics.** Settings → Diagnostics → **Export diagnostics**
downloads `bia-diagnostics-YYYY-MM-DD.json`. Attach it to a bug report.

| Contains | Never contains |
| --- | --- |
| Build, export time, browser major version | Instructions, goals, summaries, answers |
| Execution mode, delegation on/off, local-only | Page text, titles, element names |
| Provider kind, status, model name, server origin, context sizes | URL paths, conversation ids, API keys |
| The last self-test (codes, counts, timings) | Log text, variables, questions |
| Last 10 tasks: status, scope mode, counts, error codes, action kinds, report, safety event kinds | Data attached to log records |
| Recent log messages (level, scope, message without URL paths) | |

The export is built from an allow-list, then redacted again. Read it before
you share it.

## 8. Tests

All of these use synthetic servers and synthetic wire fixtures.

- `tests/unit/local-model-output.test.ts`: reasoning separation; Qwen3-shaped
  native and text tool calls; argument repair; a cut-off reasoning;
  `/no_think`; cancellation before the request and during the backoff; no
  resend after a local timeout; 403 and 404 advice.
- `tests/unit/provider-health.test.tsx`:
  - the probe: ready, origin blocked, not running, no host access, timeout,
    missing model, no tools;
  - model discovery for Ollama and llama.cpp;
  - status caching and the pre-task check;
  - local-only in the store and the factory;
  - the status view.
- `tests/integration/read-only-execution.test.ts` (#144), using Qwen3-style
  responses through the real provider:
  - approval to first action with no model call;
  - read-only tasks never change the page;
  - hidden and repeated-failure refusals;
  - idle detection, then a bounded replan;
  - stage while a request is pending;
  - pause and stop during a slow request;
  - a prompt that fills the context.
- `tests/unit/page-inspection.test.ts`: inspection, link safety, read-only
  classification and fast-path answers.
- `tests/e2e/agent.spec.ts`: a read-only request is answered in real Chromium
  with 0 model calls.
- `tests/integration/local-model-preflight.test.ts`: the real orchestrator
  refuses to start without the server or the model (no model call, no page
  action), and a task paused by a server interruption resumes only once the
  server answers again.
- `tests/unit/local-providers.test.ts`: the earlier probe tests.
- `tests/unit/diagnostics.test.ts` (#144): self-test order, read-only actions
  on the given tab only, skipped checks; the export's allow-list, checked with
  private canaries; the router requests.
- `tests/integration/content-bridge-build.test.ts` (#144): a content script of
  another build is replaced; a busy page is pinged again first; a build
  without `content.js` names the fix; refs of an earlier script stay unknown.
- `tests/unit/task-integrity.test.tsx` (#144): error codes in Activity, the
  last-failure line and hints, build warnings, the report, Settings →
  Diagnostics.
- `tests/e2e/local-model.spec.ts` (real extension in Chromium, synthetic Ollama on port 11434):
  - model discovery in the side panel and the status line;
  - a missing model refuses the task before anything runs;
  - a blocked origin names this extension's exact origin;
  - local-only refuses a cloud URL;
  - a full task runs on tool calls recovered from Qwen3-style `<think>` and `<tool_call>` text.

  It is skipped when port 11434 is taken (for example by a real Ollama).
