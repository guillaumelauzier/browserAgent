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
| Answers ignore earlier page content | Ollama runs a model with a fixed context (`num_ctx`). It **cuts a longer prompt silently**, and the OpenAI-compatible endpoint cannot change `num_ctx` per request. | Raise the server's default with `OLLAMA_CONTEXT_LENGTH=16384` (set it like `OLLAMA_ORIGINS`). Alternatively, create a variant with `PARAMETER num_ctx 16384` in a Modelfile. The status shows the runtime context when the model declares it. Token budgets that refuse to send an over-long request are tracked in #133. |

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

## 6. Tests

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
- `tests/integration/local-model-preflight.test.ts`: the real orchestrator
  refuses to start without the server or the model (no model call, no page
  action), and a task paused by a server interruption resumes only once the
  server answers again.
- `tests/unit/local-providers.test.ts`: the earlier probe tests.
- `tests/e2e/local-model.spec.ts` (real extension in Chromium, synthetic Ollama on port 11434):
  - model discovery in the side panel and the status line;
  - a missing model refuses the task before anything runs;
  - a blocked origin names this extension's exact origin;
  - local-only refuses a cloud URL;
  - a full task runs on tool calls recovered from Qwen3-style `<think>` and `<tool_call>` text.

  It is skipped when port 11434 is taken (for example by a real Ollama).
