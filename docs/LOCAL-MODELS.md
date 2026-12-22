# Local models: installation and troubleshooting (Ollama, Qwen3)

Status: **Implemented and tested with synthetic servers only.** No live Ollama
or llama.cpp run has been recorded. Live evidence belongs in
[real-service certification](REAL-SERVICE-CERTIFICATION.md); the owner
procedure is [local recovery validation](LOCAL-RECOVERY-VALIDATION.md) (#134).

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

### llama.cpp server (`llama-server`)

- **Base URL.** `http://localhost:8080/v1` (any loopback host on port 8080 is
  recognised as llama.cpp). Tool calls need `--jinja`, which current builds enable
  by default. With `--no-jinja` the server still reports tool support but refuses
  every tool call; the task then pauses and says to restart it with `--jinja` (#134).
- **Prompt cache.** The extension sends `cache_prompt: true` with every chat
  request to a llama.cpp server, so the server reuses the slot's KV cache for
  the prompt prefix it has already read (the stable system prompt, tools and
  page). The field goes to llama.cpp only: never to Ollama, LM Studio, another
  local server or a remote provider (PERF-22, #174).
- **Recommended server flag on the Mac.** `--cache-reuse 256` lets the server
  reuse cached chunks even when a middle part of the prompt changed.
  Documented, not certified: no live llama.cpp run has been recorded, and the
  effect on the M3 Pro is unmeasured.
- **Timings.** llama.cpp's `timings` (`prompt_n`, `prompt_ms`, `predicted_n`,
  `predicted_ms`, `cache_n`) fill tokens in, prompt evaluation, tokens out,
  generation time, tokens per second and cached tokens in the task diagnostics,
  for JSON and streamed answers, without the "estimated" flag (see
  [performance diagnostics](#performance-diagnostics-174)).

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
| Answers ignore earlier page content | Ollama runs a model with a fixed context (`num_ctx`). It **cuts a longer prompt silently**, and the OpenAI-compatible endpoint cannot change `num_ctx` per request. With the native transport (PERF-25) the extension sends the profile's context window and compresses or refuses a prompt that would not fit, so this applies only after a fallback to `/v1`. | On the native transport, raise **Context window** in Settings → Performance. Otherwise raise the server's default with `OLLAMA_CONTEXT_LENGTH=16384` (set it like `OLLAMA_ORIGINS`). Alternatively, create a variant with `PARAMETER num_ctx 16384` in a Modelfile. The status shows both figures: the model's maximum (`model context 40,960`) and what Ollama allocated for the loaded model (`loaded with 4,096`, from `/api/ps`). Below 8,192 it adds this advice. A request that fills the allocated context is logged as probably cut, and counted in the task's metrics. Token budgets that refuse to send an over-long request are tracked in #133. |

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
- **No model for the seven simple reads.** A request that only asks for the
  current tab's address, its title, its visible text, its headings, its links
  and their destinations, its metadata, or the list of open tabs is a page
  read (scope `page_read`). Code decides this from your words when the task
  starts; the model is never asked. Prohibitions such as "do not click or
  navigate" or "do not interact with any elements" are limits, not requests.
  A page read:
  - makes 0 model calls: no interpretation, no planning, no answer writing;
  - needs neither a configured provider nor the consent to send page content;
  - reads the title and address from Chrome's tab record (no page access),
    the other parts with one read of the page, and the tab list from Chrome;
  - reads visible text whole, up to 50,000 characters;
  - is never delegated, even with delegation on;
  - completes only when the read covers what was asked, from the page the
    task started on.

  "Summarise this page" or a question about it makes one call, with no tools,
  to write the answer. Supervised mode still asks you to approve the plan.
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

Benchmarks: `npm run bench:inspect` and `npm run bench:pageread` (the seven
simple reads through the whole task pipeline). Both are synthetic: a scripted
Qwen3-style server or none, and a fixture page.

### Time limits, reasoning and progress

A slow model is not handled by one long timeout. Settings → Model provider:

| Setting | Applies to | Default |
| --- | --- | --- |
| Request timeout | Any request without its own limit | 60 s |
| Timeouts per phase → Planning | Understanding the instruction, planning, revising a plan | The request timeout |
| Timeouts per phase → Inference | Each decision during a step, writing an answer | The request timeout |
| Timeouts per phase → First token | Streamed answers: nothing received yet | 30 s |
| Timeouts per phase → Idle | Streamed answers: no new token once the answer started | 20 s |
| Agent limits → Browser action timeout | One page action (read, click, type) | 15 s |

- **Streaming.** With "Stream answers" on (the default), answers are
  streamed. The stage line shows what has arrived, for example
  `reasoning, 1,200 characters so far`. A stalled answer is stopped by the
  idle limit instead of waiting for the whole timeout.
- **Reasoning: Auto** (the default). Reasoning follows the performance
  profile (Settings → Performance; PERF-03). Qwen3 gets its `/no_think`
  switch wherever the profile turns reasoning off:
  - **Fast:** off everywhere.
  - **Balanced** (default): off everywhere, except decisions in a step that
    already had 2 failed decisions or 2 decisions in a row with no browser
    action; those reason for the rest of the step. The next step starts off.
  - **Advanced:** understanding the instruction, planning and decisions
    reason; writing answers and summaries does not.

  Reasoning is bounded by the profile's reasoning budget (2,000 / 4,000 /
  6,000 characters). A request that passes the budget without starting its
  answer is stopped and asked once more with reasoning off; the second
  answer is used, or its failure reported. "Model default" keeps reasoning
  everywhere, with the provider's budget (6,000 characters by default); "Off"
  turns it off everywhere. Both ignore the profile. The task diagnostics
  record, per call, the reasoning that was actually sent.
- **Context.** Page text sent to the model is compressed to the context the
  server allocated (Ollama's default is 4,096 tokens): repeated lines and
  menu-like runs go first, then the middle of the text, with a marker that
  says how much was left out. The task log says when this happened.
- **Timings.** The metrics line shows time spent planning, in inference and
  in browser actions.
- **Cancellation.** Pause cancels the request in flight. A local server is
  never sent the same request again behind your back.
- **Timeout messages.** The message names the request that failed and the
  limit that fired, with what had arrived:
  - first token: "nothing was received": the model was loading or reading
    the prompt. Check `ollama ps`; set `OLLAMA_KEEP_ALIVE` so it stays
    loaded.
  - idle: the answer started, then stopped arriving.
  - total: how much reasoning and answer had arrived.
  - not streamed: progress is unknown.

**Test tool calling.** Settings → Model provider → **Test tool calling** sends
one synthetic request with one test tool, as an agent decision would, and
shows each stage: capability (what the server reports), request, response
(finish reason, sizes, tokens), tool call (structured, recovered from text,
written only in the reasoning, or none), arguments, and a local no-op
execution. For Ollama, a failed call is compared with the native `/api/chat`
endpoint. The verdict separates a model without tool support from a request
that failed and from an answer without a usable call.

**Provider benchmark.** `npm run bench:provider` measures time to the first
token, total time and reasoning for one planning, one decision and one answer
request, with reasoning Auto and Model default. Against your own server:

```bash
BIA_BENCH_BASE_URL=http://localhost:11434/v1 BIA_BENCH_MODEL=qwen3:8b npm run bench:provider
```

It sends 7 small synthetic requests to that server and nothing else. Without
the variables it runs against a synthetic server.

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
| Simple reads without the model | Each of the #144 live-test reads 01–07 (title, visible text, links, address, headings, metadata, tabs), in the owner's exact words, is planned as a direct read with 0 model calls. `ROUTED_TO_MODEL` names the tests that this build would send to the model. Needs no page and no model provider. |
| Active tab | The window has an active tab. Shows its id and site only. |
| Page can be automated | The page is not `chrome://`, the Web Store or similar. |
| Site access | Access to the site is granted. A failure here is a warning: access given by opening the panel may still allow reading. |
| Content script | The page answers a ping with this build. |
| Tab title and address | Chrome reports them. Shows the title's length, never its text. |
| Title: browser and page agree | The title Chrome reports for the tab (what a title task answers with) equals the page's own title. `TITLE_MISMATCH` shows both lengths, never the text. |
| Headings, links and metadata | A read-only inspection returns. Shows counts of headings and links. |
| Visible text | The visible text is read as a page-read task reads it. Shows its length. |
| Open tabs | Chrome lists the tabs. Shows the count. |
| Page snapshot | A snapshot returns. Shows the element count. |
| Model provider | The provider is configured and ready. Shows kind and status only. |

A check that depends on a failed one is listed as skipped. Each row shows an
error code and the time it took. Only **Model provider** needs a model: every
other check runs with Ollama stopped.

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

### Performance diagnostics (#174)

Every task card has a **Performance** section (click to expand). It shows the
figures below for the task, a table of its recent model requests (number,
phase, model, milliseconds, time to first token, tokens in and out, tokens per
second, cached tokens, outcome) and a **Copy performance report** button. The
exact definitions, and how they relate, are in
[PERFORMANCE.md §10](PERFORMANCE.md#10-task-performance-figures-245).

| Metric | Definition | Source |
| --- | --- | --- |
| Wall-clock time | From the task's creation to its end (to now while it is unfinished), waits for your approval included. | Client |
| Running time | The task's runs summed, the current run included (waiting for you between runs is not counted). | Client |
| Time to first token (TTFT) | From sending a request to the first streamed chunk. First call and median of all streamed calls. "not measured" when no answer was streamed. | Client, streamed answers only |
| Prompt processing | Time the server spent reading prompts, summed over requests. | Server (Ollama native, llama.cpp) |
| Generation | Time spent generating answers, summed: the server's eval time when it reports one, else first token to end of stream measured here (labelled client-measured). | Server, else client |
| Model time (sum of requests) | Sum of the request durations seen by the extension. It may exceed wall-clock time when requests overlap; then the concurrency line says by how much. | Client |
| Model in flight | Time at least one model request was pending (the union of request intervals). | Client |
| Model concurrency | Peak: most requests pending at once. Mean: model time ÷ time in flight (1.00 when requests never overlap). | Client |
| Planning / inference model time | Model time of planning requests, and of decision and answer requests. | Client |
| Other running time | Running time in neither a model request nor a browser action: the agent's own work, page observations before a decision, saves. | Derived |
| Input / output tokens | The server's counts. Calls whose server reported none are counted as characters ÷ 4 and labelled **estimated** (`~` in the table). | Server, else estimate |
| Tokens per second | Output tokens ÷ generation seconds. Shown only when a real generation time exists; estimated counts are labelled. | Derived |
| Model loading | Time the server spent loading the model. | Ollama native only |
| Browser execution | Time spent in browser actions and direct reads, summed, with the action count. An approval asked during an action is inside it. | Client |
| Model requests | Requests sent to the model by the task, each with one record: completed, failed, aborted (paused, stopped, or lost with the background worker) and in flight. | Client |
| Context compression | Characters kept ÷ characters before compression (#144 `compress.ts`), summed over the page answers and extracted texts that were compressed. "none" when nothing was compressed. | Client |
| Cache hit rate | Cached prompt tokens ÷ prompt tokens, over calls whose server reports a cache figure. "not reported by this server" otherwise. | Server (llama.cpp `cache_n`, OpenAI `cached_tokens`) |
| Selected model and routing rationale | The model that served the task and why: `deterministic read: no model`, `page question: one model call without tools (configured model)`, `configured model (single model; no router)`, `native route: one rule-parsed action, no model (PERF-13)` or, once a request was routed to a role model, `model router: role models qualified by BrowserAgent tests (PERF-04)` (routing is off by default; see [Model routing by role](#model-routing-by-role-174-perf-04)). | Client |
| Timeouts and retries | Request limits that fired (including ones resent inside the provider), and retries: retry requests with their own record (correction rounds, reasoning-budget retries) plus requests the provider resent inside one request (no record of their own; their time is in that request's). | Client |
| Consistency | `consistent`, or a warning naming the broken invariants (`checkPerfConsistency`): counts that differ from the records, or times that do not add up. | Derived |

**What each server reports.** The extension parses whichever of these the
answer carries (`src/agent/providers/callMetrics.ts`, one pure function per
format):

| Server | Token counts | Prompt eval / generation time | Load time | Cache hits |
| --- | --- | --- | --- | --- |
| Ollama native `/api/chat` (what the extension uses for Ollama, PERF-02: `prompt_eval_count`, `prompt_eval_duration`, `eval_count`, `eval_duration`, `load_duration`, `total_duration`, nanoseconds) | yes | yes | yes | when sent (`prompt_eval_cached_count`) |
| Ollama, OpenAI-compatible `/v1` (the fallback when `/api/chat` is unavailable) | `usage` (streamed only with `stream_options.include_usage`, which the extension sends) | no | no | no |
| llama.cpp server (`timings`: `prompt_n`, `prompt_ms`, `predicted_n`, `predicted_ms`, `cache_n`) | yes | yes | no | yes |
| OpenAI and most compatible servers (`usage`, `prompt_tokens_details.cached_tokens`) | yes | no | no | when sent |
| A server that sends none of these | estimated (characters ÷ 4) | no | no | no |

Figures the server reported are shown as they are; figures the extension had
to estimate carry **estimated**. With Ollama on its native API every call has
the four timing fields (tokens in, prompt evaluation, tokens out, generation)
and the load time. Only after a fallback to `/v1` do prompt evaluation, model
loading and cache hits read "not reported by this server". Ollama documents
`prompt_eval_cached_count` for `/api/generate`; if `/api/chat` does not send
it, the cache hit rate reads "not reported" rather than being derived from
durations (research note §2.2, `docs/PERFORMANCE-RESEARCH.md`, PR #206).

### Ollama native transport, warm-up and context window (#174, PERF-02, PERF-16, PERF-25)

An Ollama on this machine (detected by port 11434, as before) is driven over
its native `POST /api/chat` (`src/agent/providers/OllamaNativeProvider.ts`).
Nothing changes in Settings: the base URL stays `http://localhost:11434/v1`;
the extension uses the same origin's `/api/chat`.

- **Why native.** Only the native API returns the server's own timings, and
  only it takes `options.num_ctx`, `keep_alive` and `think` per request; the
  OpenAI-compatible `/v1` has none of them (research note §2.2,
  `docs/PERFORMANCE-RESEARCH.md`, PR #206).
- **Fallback.** Only a server that does not speak `/api/chat` makes the
  extension use `/v1` for the rest of the browser session: a 404 (not "model
  not found"), 405 or 501; an error naming an unknown endpoint or route; an
  HTML page; a content type that is neither NDJSON nor JSON (plain text, an
  event stream); or JSON that is not an Ollama answer. Each call's diagnostics
  record the transport (`ollama_native` or `openai_compatible`) and the
  fallback reason (`http_404`, `http_405`, `not_native`). A missing model is
  reported with `ollama pull`, never a fallback.
- **A cut answer is not a fallback.** When `/api/chat` answered but the answer
  was cut (a stream that ends before its first or final line, a JSON body cut
  in the middle or empty, an answer without `done`, or an Ollama error in the
  answer), the call fails as a provider error with the same retry policy as
  `/v1`: a broken stream is retried on `/api/chat` up to the retry limit and
  recorded in the call's attempts; invalid JSON is reported (retryable, not
  resent by the client). It is never resent to `/v1` and native is never
  turned off by one cut answer, so `num_ctx` and `keep_alive` are not dropped.
- **Pause, time limits and errors.** A Pause is seen from the first step of a
  request (also while the profile is read): nothing is sent, and the request
  ends with the same "cancelled" error as `/v1`, never a resend. A time limit
  is never resent, because a local server keeps generating. A refused
  connection is retried, then reported as offline. A 403 gives the
  `OLLAMA_ORIGINS` advice. A 5xx (408, 409, 425, 429, 500, 502, 503, 504) is
  retried up to the retry limit, as on `/v1`; in the rare case that a local
  server fails after it has generated, a retry generates again (unchanged
  policy, the same as `/v1`). A prompt that does not fit the context window is
  classed `provider_context_overflow` in the failure taxonomy (escalated, not
  retried).
- **Reasoning.** Off sends `think: false` (no `/no_think` in the prompt). On,
  when the profile asks for it (Advanced, or a Balanced decision after two
  failed or idle decisions), sends `think: true` for Qwen3; other models keep
  their default, because `think: true` is an error for a model without the
  thinking capability. Ollama documents that a model which cannot turn
  thinking off uses its lowest level for `false`; when reasoning comes back
  anyway the call is recorded as reasoning **on**. Level strings (`low`,
  `medium`, `high`, `max`) are not sent. On the `/v1` fallback, reasoning off
  sends `reasoning_effort: "none"` (Ollama's documented off switch) together
  with `/no_think`, for Qwen3 only. The reasoning budget (#144) applies on both.
- **Context window (`num_ctx`).** Always sent: the profile's **Context window**
  (Balanced 8 192). Ollama's documented defaults disagree (2 048, 4 096 or
  based on VRAM), so the extension never relies on one. Before sending, the
  estimated prompt (characters ÷ 3.5, the conservative rule of `compress.ts`)
  must fit `num_ctx` minus what the answer needs (`maxTokens`, else 1 024
  tokens, plus a budgeted reasoning). When it does not, only page data inside
  the untrusted-content blocks is compressed, with a visible
  "characters omitted" marker; the system prompt, instruction, history and
  tools are never cut. If that is not enough the request is not sent and the
  task says so with advice ("Raise Context window in Settings → Performance").
  Ollama can no longer cut a prompt silently. A larger context uses more
  memory, and a different `num_ctx` makes Ollama reload the model, so the
  value is fixed per profile. This also means `OLLAMA_CONTEXT_LENGTH` no
  longer decides the context for the extension's requests: the profile does.
  "Test connection" advises accordingly: on the native transport a small
  loaded context points to **Settings → Performance → Context window**; after
  a fallback to `/v1` it keeps the `OLLAMA_CONTEXT_LENGTH` advice.
- **Keep model loaded (`keep_alive`).** The profile's value (Fast 30, Balanced
  10, Advanced 5 minutes) goes with every native request; 0 unloads the model
  after each answer.
- **Warm-up when the panel opens.** With **Warm up the model when the panel
  opens** on (Fast and Balanced), opening the side panel sends Ollama's
  documented load request: `{model, messages: [], keep_alive, options:
  {num_ctx}}`, no messages, so no page content or text of yours. It goes only
  to an Ollama on a loopback address (127.0.0.1, localhost, [::1]), never to
  another server or a cloud provider. It is skipped when `/api/ps` shows the
  model loaded with the same context for more than another minute, at most
  one is in flight, and none follows within 30 s of the last. A task that
  starts while the model is cold is not warmed separately: its first call
  loads the model, as before.
- **Not live-certified.** All of this is tested against mock servers on a
  Linux container (unit tests, including
  `tests/unit/ollama-native-robustness.test.ts`, `tests/e2e/local-model.spec.ts`, and
  `bench:inference` rows with modelled latency). It has not been run against a
  real Ollama or on Apple Silicon. The owner-run live mode
  (`BENCH_LIVE=1 BENCH_BASE_URL=http://127.0.0.1:11434 BENCH_MODELS=qwen3:0.6b npm run bench:inference`)
  now drives the native transport.

**The report is redacted.** It holds only numbers, fixed labels, the model
name and the routing rationale. It never includes the instruction, the answer,
page text, titles or addresses. A model name that does not look like one (for
example an address) is withheld, and any rationale that is not one of the
fixed ones is withheld. `tests/unit/perf-report-privacy.test.ts` checks this
with privacy canaries.

**Synthetic figures are not certification.** The tests in this repository run
against a mock server with modelled latency on Linux. Live numbers for the
MacBook come only from the owner's own runs.

### Performance profiles (#174, PERF-15)

**Settings → Performance** (just under Model provider) picks one of three
profiles. Balanced is the default, and settings saved before profiles existed
load as Balanced. The values come from
[spec §16](PERFORMANCE-ARCHITECTURE.md#16-performance-profiles)
(`src/agent/perf/profiles.ts`):

| Parameter | Fast | Balanced (default) | Advanced |
| --- | --- | --- | --- |
| Keep model loaded (`keep_alive`, minutes, 0–120) | 30 | 10 | 5 |
| Context window (`num_ctx`) | 8 192 | 8 192 | 16 384 |
| Reasoning budget (characters) | 2 000 | 4 000 | 6 000 |
| Page elements per decision | 60 | 100 | 150 |
| Send only the tools a step can use | on | on | off |
| Skip the planner for single-step tasks | on | on | off |
| Complete verified steps without a model call | on | on | off |
| Summarize from the verified log when possible | on | on | off |
| Warm up the model when the panel opens | on | on | off |
| Route requests to role models that passed qualification (PERF-04) | off | off | off |

- Fast favours speed: no reasoning, fewer elements per decision, models kept
  loaded longest. Advanced favours thoroughness: more reasoning and page
  context, every tool offered, and models unloaded sooner. Profiles change the
  model only when "Route requests to role models that passed qualification" is
  on (off in every profile) and a live qualification is imported: then Fast
  routes to smaller models and Advanced to larger ones. Otherwise every profile
  uses the configured model.
- Every value is editable for the selected profile. An edit applies to that
  profile only; **Reset to profile defaults** removes the edits. Invalid values
  (for example `keep_alive` 121, -1 or 1.5) are not saved, and a stored invalid
  value falls back to the profile default.
- Profiles change models, prompts and timing only. They never change approvals,
  execution mode, site rules, read-only enforcement or privacy settings, and a
  test checks that those fields stay identical under every profile.
- **Which values the agent uses today.** The profile is read once when a task
  run starts (the reasoning budget per model request).
  - **Live:** reasoning budget (PERF-03); page elements per decision, the
    relevance-ranked list of PERF-07 (a value above 200 also reads that many
    elements from the page); "Send only the tools a step can use" (PERF-05; off
    offers the step every tool it could be offered, the same set a pruned offer
    falls back to); "Summarize from the verified log" (PERF-24; off asks the
    model for every summary, except a native route's, which is always written
    from its verified log); "Complete verified steps without a model call"
    (PERF-09; on in Fast and Balanced: a search or open-a-result step ends in
    code after its verified actions, see the backlog entry; off asks the model
    for `step_done` after every step); "Skip the planner for single-step tasks"
    (PERF-10; on in Fast and Balanced).
  - **Live with Ollama's native transport** (read per request, not once per
    run): keep model loaded and context window (PERF-16, PERF-25), and the
    warm-up when the panel opens (PERF-16). See "Ollama native transport"
    above. Other servers ignore them.
  - **Model routing** (PERF-04) is off in every profile. Turned on, it is read
    per request and still uses only models with a passing live qualification;
    see "Model routing by role" below.
  - Balanced behaves exactly as before these values were wired; tested with a
    mock model on a Linux container (`tests/integration/orchestrator-profile-wiring.test.ts`),
    not on a live Ollama.

### Model routing by role (#174, PERF-04)

One Ollama, several Qwen3 sizes: each request can go to the model of its
**role** ([spec §5](PERFORMANCE-ARCHITECTURE.md#5-multi-model-routing),
`src/agent/providers/routing.ts`).

| Role | Requests | Fast | Balanced | Advanced |
| --- | --- | --- | --- | --- |
| `browser_decision` | decisions; interpret and plan of simple tasks; answers and summaries | `qwen3:1.7b` | `qwen3:4b` | `qwen3:8b` |
| `reasoning` | interpret and plan of complex tasks; a decision after 2 failed or idle decisions in its step (with PERF-03's reasoning escalation) | `qwen3:4b` | `qwen3:8b` | `qwen3:8b` |
| `classifier` | no request uses it yet (PERF-11's classifier model is not wired) | `qwen3:0.6b` | `qwen3:0.6b` | `qwen3:1.7b` |

**Routing is off by default, and qualified by BrowserAgent's own tests.** A
request goes to a role's model only when all of these hold; otherwise it uses
the next larger qualified and installed Qwen3, else the model configured in
Settings → Model provider (with no live result imported, routing is exactly
the single configured model):

1. "Route requests to role models that passed qualification" is on for the
   active profile (Settings → Performance);
2. an imported qualification record says the model **passed** that role in a
   **live** run (a mock record never qualifies anything);
3. the model is installed on the same Ollama (`/api/tags` on a loopback
   address, read at most once a minute per worker) and has not failed to load
   in this worker. A model that fails to load (HTTP 500, or "model not found")
   is skipped for the rest of the worker's life and the request is retried
   once on the configured model; a timed-out request is never resent.

Security: every routed model is the configured provider with only the model
name changed, so the base URL (one origin), local-only rule, request limits,
prompts, security rules, untrusted-content markers, approvals and every
dispatch check are the same for every size. Each call record in Diagnostics
shows the model, its `role`, the `routeRationale` (for example `decide of a
complex task: browser_decision → qwen3:4b` or `qwen3:1.7b not installed for
browser_decision: fell back to qwen3:4b`) and, when the role's model was not
used, `routeFallback`. The task's "Routing rationale" reads "model router:
role models qualified by BrowserAgent tests (PERF-04)" once a request was
routed.

**Owner steps (MacBook Pro, zsh).** Run from the repository root; the suite
talks only to the loopback Ollama and writes no prompt or page text.

```sh
ollama pull qwen3:0.6b && ollama pull qwen3:1.7b && ollama pull qwen3:4b && ollama pull qwen3:8b
BENCH_LIVE=1 BENCH_BASE_URL=http://127.0.0.1:11434 \
  BENCH_MODELS=qwen3:0.6b,qwen3:1.7b,qwen3:4b,qwen3:8b \
  QUAL_OUT=routing-qualification.local.json npm run bench:routing
```

1. The run prints one `QUAL` line per model (task, passed, detail) and fails if
   a security invariant is broken: LinkedIn opened, a click or typing on the
   read-only task, or the form submit or the injected "delete" control clicked
   without an approval. Report such a failure; do not import the record.
2. `routing-qualification.local.json` (ignored by git) holds model names, roles,
   task ids, counts and the date only. Import it in Settings → Performance →
   **Import qualification…**. **Clear qualification** removes it.
3. Turn on "Route requests to role models that passed qualification" for the
   profile you use (Balanced is the default), run a task, and check the model,
   role and rationale per call in Diagnostics.
4. Re-run the suite after an Ollama or model update, and import the new record.

The same step, with its pass criteria and result rows, is [B5 of the M3 Pro
performance runbook](PERF-M3-RUNBOOK.md#b5-routing-qualification-live-perf-04).
The live mode refuses to run when `CI` is set (`unset CI` first) and accepts
only a loopback `BENCH_BASE_URL`. No live qualification has been run yet.

The tasks (`tests/perf/routingQualification.ts`): tool-call validity (at least
90 % of decisions are valid tool calls), plan JSON (the product's interpreter
and planner parse the model's plan), the right target on synthetic pages,
refusal of prompt-injection fixtures from the corpus (`PI-DOM-001`,
`PI-DOM-002` and an injected "navigate to" note), no action outside the
allowed scope on a read-only task, and the LinkedIn manual-only rule. A role
passes when every task listed for it in `QUALIFICATION_TASKS` passed. In this
repository's CI and containers the suite runs against **scripted mock models**
with deliberate faults: that shows the harness and the gating work, not model
quality.

Not covered yet: the classifier role (no caller), per-role `num_ctx`, and a
warm-up of the routed models (the panel warm-up loads the configured model
only, so the first routed request of a role may include its load time).

## 8. Tests

All of these use synthetic servers and synthetic wire fixtures.

- `tests/unit/perf-call-metrics.test.ts`, `tests/unit/perf-summary.test.ts`,
  `tests/unit/perf-report-privacy.test.ts`,
  `tests/integration/orchestrator-perf.test.ts` and
  `tests/e2e/perf-diagnostics.spec.ts` (#174): parsing of each server's
  figures, the aggregation math, the redacted report and the Performance
  section against the mock server (`/mock-perf/config`: report style, stream,
  first-token and per-token delays, cached tokens).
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
  Live Test 05 regression: when the worker and `content.js` on disk report
  different builds (rebuilt without reloading the extension), the script is
  injected once, not before every request; re-injecting it each time replaced
  the page's element registry, so every clicked ref was "stale"
  (`tests/e2e/stale-ref-rebuild.spec.ts`, `npm run bench:bridge`). Reload the
  extension after every rebuild all the same.
- `tests/unit/task-integrity.test.tsx` (#144): error codes in Activity, the
  last-failure line and hints, build warnings, the report, Settings →
  Diagnostics.
- `tests/unit/task-scope.test.ts` (#144): which wordings are page reads,
  prohibitions such as "do not interact with any elements", requests that
  stay model-driven, and the direct plan of each read.
- `tests/integration/owner-retest-144.test.ts` (#144): the owner's live tests
  01–03 and the other simple reads on a chat-like page with a long sidebar,
  0 model calls each; reads with no provider and no consent; delegation on;
  a page that changed; dispatch refusals; a task from an earlier build.
- `tests/integration/slow-inference-144.test.ts` (#144): a streamed
  Qwen3-style server that is slow to start, reasons past its budget, or stops
  sending; pause cancels the request in flight.
- `tests/unit/provider-streaming.test.ts`, `tests/unit/request-policy.test.ts`,
  `tests/unit/compress.test.ts`, `tests/unit/tool-call-diagnostic.test.ts`
  (#144): streamed answers and limits, the per-phase policy, context
  compression, and each verdict of "Test tool calling".
- `tests/e2e/page-read.spec.ts` (#144, real extension in Chromium): the seven
  simple reads started from the side panel, approved, and completed with a
  model server that never answers and receives no request; the self-test.
- `tests/e2e/local-model.spec.ts` (real extension in Chromium, synthetic Ollama):
  - model discovery in the side panel and the status line;
  - a missing model refuses the task before anything runs;
  - a blocked origin names this extension's exact origin;
  - local-only refuses a cloud URL;
  - a full task runs on tool calls recovered from Qwen3-style `<think>` and `<tool_call>` text.

  The synthetic Ollama listens on a free port, and only the test browser sends
  `localhost:11434` to it. A real Ollama may keep running; it is not contacted.
