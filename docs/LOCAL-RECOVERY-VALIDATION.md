# Local model recovery: owner validation checklist (#134)

Status: **owner run NOT EXECUTED.** This is a procedure for the repository owner
to run on their own machine. The same cases have been run by script against real
servers in a Linux container ([§4](#4-scripted-run-against-real-servers)); that
run does not replace this one. The other automated tests use synthetic servers
(see [recovery](RECOVERY.md) §4 and [local models](LOCAL-MODELS.md) §7). A result counts as live evidence only after the owner runs it and records
it in #134. A copy goes in [real-service certification](REAL-SERVICE-CERTIFICATION.md).

The checklist covers two things:

* the M8 failure taxonomy and recovery supervisor against a real local Ollama
  server (and optionally llama.cpp's `llama-server`);
* the #144 read-only inspection path.

Every case uses synthetic pages from this repository, so no private page, account
or credential is involved. Nothing in this checklist sends data to a cloud
provider or spends money.

## 0. Before you start

**Privacy rules for the evidence.**

* Paste only what the templates in §3 ask for.
* Never paste any of the following:
  * page contents from your own sites;
  * a real URL;
  * a prompt you wrote;
  * a screenshot that shows other tabs, bookmarks or accounts;
  * your extension ID. Write `chrome-extension://<id>` instead.

**What you need.**

* A Mac (or other machine) with Ollama installed and `qwen3:8b` pulled. See
  [local models](LOCAL-MODELS.md) §1.
* Chrome with the extension built from the candidate commit:

  ```bash
  git rev-parse HEAD
  ```

  ```bash
  npm ci && npm run build
  ```

  Then use **Load unpacked** on `dist/`. Record the SHA.
* A dedicated Chrome profile with no other extensions and no signed-in
  accounts. This is recommended.
* The synthetic fixture pages. Start their server in a terminal from the
  repository root and leave it running:

  ```bash
  node tests/e2e/server.mjs
  ```

  The server serves `http://localhost:4173/`. Use only these pages:
  * `index.html`
  * `contact.html`
  * `slow-save.html`
* The extension's settings:
  * **Settings → Model provider:**
    * the **Ollama (local)** preset;
    * model `qwen3:8b`;
    * **Local-only inference** on;
    * **Save**, then allow `localhost`.
  * **Execution mode:** supervised, the default, so every plan needs your
    approval.
* Two places to watch while the tests run:
  * **The task panel.** The **Stage** line ("Waiting for the model … (call
    N)") and the metrics line (calls, average and max request time, tokens)
    show progress.
  * **The server log.** Run `ollama serve` in a terminal and watch it, or
    read `~/.ollama/logs/server.log` with the app. Each request appears there.
    Use the log only to count requests: do not paste it into the issue.

**What the server log shows (native transport, #174 PERF-02).** With the
Ollama preset, the extension talks to Ollama's native API, not `/v1`:

* Task requests appear as `POST /api/chat`.
* If the native API is unavailable, the same request goes to
  `/v1/chat/completions` on the same server, never to another server. The
  log then shows two lines for one model call, and the metrics line counts
  one.
* Opening the side panel can add a warm-up: `GET /api/ps`, and a
  `POST /api/chat` with no messages if the model is not loaded. Turn this
  off in **Settings → Performance → Warm up the model when the panel opens**
  before counting requests (L3, L4). Do not count warm-up lines as task
  requests.
* The native API sends the profile's **Context window** (Settings →
  Performance, `num_ctx`) on every request. This overrides the server's
  `OLLAMA_CONTEXT_LENGTH`; see L6.

**How to record a result.** Each case lists what to do and what must be true.
Record PASS only if every expected point holds:

* if any point does not hold, record FAIL, with what you saw;
* if you could not run the case, record BLOCKED, with why;
* if you chose not to run it, record NOT RUN.

## 1. Ollama cases

### L1. Server down before a task starts

1. Quit Ollama completely. Check that
   `curl http://localhost:11434/api/version` fails.
2. Open `http://localhost:4173/contact.html` and start the task
   `Collect the email address shown on this page`.

Expected:

- [ ] The status line shows **Server not running**.
- [ ] The task is refused, or pauses before planning, with advice to open
  Ollama or run `ollama serve`.
- [ ] The metrics line shows 0 model calls and the log shows 0 page actions.

### L2. Server stops in the middle of a task

1. Start Ollama. Wait until the status line shows the model as ready.
2. On `contact.html`, start `Collect the email address shown on this page`
   and approve the plan.
3. While the Stage line shows **Waiting for the model**, quit Ollama.
4. Press **Resume** while Ollama is still down.
5. Start Ollama again, then press **Resume**.

Expected:

- [ ] After step 3 the task is **Paused**, with "…is not reachable at
  http://localhost:11434/v1. Open the Ollama app…".
- [ ] No page action is taken after the failure.
- [ ] After step 4 the task stays paused with the same advice, and nothing is
  sent.
- [ ] After step 5 the task continues and completes.
- [ ] The log shows no repeated action.

### L3. Request timeout: no resend to a local server

1. In **Settings → Performance**, turn off **Warm up the model when the panel
   opens**, so that opening the panel does not load the model. Save.
2. Run `ollama stop qwen3:8b`, so the next request has to load the model.
3. Set **Request timeout** to 5 s, the minimum. Save.
4. On `index.html`, start `Collect the email address from the contact page`.
   Its first planning request has a long prompt, so it is likely to exceed 5 s.
5. When the task pauses, count the chat requests in the server log.
6. Restore the timeout (for example 120 s) and the warm-up setting, press
   **Resume**, approve the plan, and let the task finish.

Expected:

- [ ] The task pauses with a timeout message that ends "Model request timed
  out." (for example "No answer from the model within 5 s: nothing was
  received … Model request timed out."), with advice that names **Settings →
  Model provider → Timeouts**.
- [ ] The server log shows **one** chat request for the timed-out call
  (`/api/chat`, or `/v1/chat/completions` after a fallback), not a second
  copy.
- [ ] After Resume, the task completes.

If the model loads faster than the minimum timeout, record BLOCKED ("could not
provoke a timeout"). Do not try a larger model just to make it fail.

### L4. Missing model

1. In Settings, set the model to `qwen3:nonexistent-test`, then **Save**.
2. Start any task on `contact.html`.

Expected:

- [ ] The status line shows **Model not installed**, with the list of installed
  models.
- [ ] The task is refused, or pauses, with "Download it with `ollama pull
  qwen3:nonexistent-test`, or choose an installed model…".
- [ ] 0 model calls in the metrics line, 0 page actions. If warm-up is on, a
  warm-up request at panel open may appear in the server log as a failed
  `/api/chat` for the missing model; do not count it.

Afterwards, set the model back to `qwen3:8b`.

### L5. Origin refused (HTTP 403) (optional)

Run this case only if you can restart Ollama with a different origin setting:

```bash
OLLAMA_ORIGINS="http://example.test" ollama serve
```

1. Press **Check again** in Settings.
2. Try to start a task.

Expected:

- [ ] The status line shows **Extension not allowed**, with the
  `OLLAMA_ORIGINS` advice that names this extension's origin.
- [ ] No chat request is accepted, and no page action is taken.

Afterwards, restore your normal `OLLAMA_ORIGINS`.

### L6. Small runtime context

With the native transport, the extension sets the context window itself on
every request, so `OLLAMA_CONTEXT_LENGTH` no longer decides it.

1. In **Settings → Performance**, set **Context window (tokens)** to 2048 and
   turn off **Warm up the model when the panel opens**. Save.
2. On `index.html`, start `Collect the email address from the contact page`
   and approve the plan.
3. After the task ends, press **Check again** in Settings.

Expected:

- [ ] The status line shows both figures: `model context 40,960 · loaded with
  2,048`.
- [ ] A request too long for 2,048 tokens is compressed or refused before it
  is sent. A refusal says "It was not sent, so nothing was cut silently.
  Raise "Context window" in Settings → Performance…".
- [ ] The metrics line's probably-cut count stays 0. Record the count and how
  the task ended. A count above 0 is a FAIL; note it, because it may be a
  known gap: the probably-cut check reads the server's last reported context
  (cached up to 60 s), not the context window sent with the request.

The status line's small-context note should name **Settings → Performance →
Context window**, the setting that applies with the native transport.

Afterwards, restore your normal context window (the profile default is
8,192) and the warm-up setting.

Only if diagnostics show the `/v1` fallback is in use, test the server
setting instead: restart Ollama with `OLLAMA_CONTEXT_LENGTH=2048 ollama
serve` (or, for the app, `launchctl setenv OLLAMA_CONTEXT_LENGTH 2048`, then
reopen it), and expect the advice to set `OLLAMA_CONTEXT_LENGTH`.

### L7. Pause and Stop cancel the pending request

1. On `contact.html`, start `Collect the email address shown on this page`
   and approve the plan.
2. While the Stage line shows **Waiting for the model**, press **Pause**.
3. Press **Resume**, wait for **Waiting for the model** again, then press
   **Stop**.

Expected:

- [ ] After Pause, the task is **Paused** within a few seconds. The log says
  "Paused. The pending model request was cancelled (it had no effect on
  pages)."
- [ ] Ollama stops generating. In the server log, the request ends early or is
  reported as cancelled. `ollama ps` still shows the model loaded, which is
  expected: a loaded model is not running a request.
- [ ] After Stop, the task is **Stopped**, with "Stopped by user.", and no
  further request is sent.

### L8. Interruption during an action whose result is unknown

1. Open `http://localhost:4173/slow-save.html`. **Saved** shows 0.
2. Start `Press the Save slowly button once` and approve the plan. Approve the
   click if you are asked.
3. During the four seconds the page is busy, restart the service worker:
   * open `chrome://serviceworker-internals`;
   * find the extension;
   * press **Stop**.
4. Reopen the side panel. If the task shows as Paused, press **Resume**.

Expected:

- [ ] The task does not click again by itself. It waits in **Needs you** with
  "…was in progress when the task was interrupted, so it may or may not have
  happened. Check the page…".
- [ ] **Saved** shows 1, not 2.
- [ ] After **Continue**, the button is not pressed a second time. A small model
  may ask a question instead of finishing; answer it, or stop the task.

If the restart lands outside the busy window, retry once; otherwise record
BLOCKED.

### L9. Read-only inspection (#144)

1. On `contact.html`, start `Inspect this page`. Approve the one-step plan.
2. On `index.html`, start `Show the headings and links on this page`. Approve
   the plan.
3. On `contact.html`, start `Find the support email on this page`. Approve the
   plan.

Expected:

- [ ] In steps 1 and 2, the plan is marked read-only, and the first action is
  **Inspect page (…; read-only)**.
- [ ] Steps 1 and 2 complete with at most 1 model call each.
- [ ] Step 3 completes with at most 6 model calls.
- [ ] No step clicks, types, submits or navigates, according to the action
  log.

For each step, record:

* the model calls;
* the time to the first action;
* the total time;
* the average request time;
* the prompt and completion tokens, from the metrics line;
* the transport: native (`/api/chat` in the server log) or fallback
  (`/v1/chat/completions`).

### L10. Local-only: no cloud fallback

1. With **Local-only inference** on, set the base URL to any non-local address,
   for example `https://api.example.test/v1`, then press **Save**.

Expected:

- [ ] Save is refused with the local-only explanation.
- [ ] The saved settings still point at Ollama.
- [ ] No request leaves the machine.

Afterwards, restore the Ollama preset.

## 2. llama.cpp cases (optional)

Run these only if you use `llama-server`. Use the **llama.cpp server (local)**
preset, `http://localhost:8080/v1`.

### C1. Without jinja

Current builds enable jinja by default, so turn it off:
`llama-server -m <model.gguf> --no-jinja`. The status line still says **Ready**:
the server reports tool support even though it refuses tool calls (seen with
build b13602), so only a request shows it.

On `index.html`, start `Collect the email address from the contact page`.

- [ ] The task pauses with "Restart llama-server with --jinja."
- [ ] The metrics line shows 1 model call and the log shows 0 page actions.

### C2. With `--jinja`

Restart with `llama-server -m <model.gguf> --jinja --ctx-size 16384`, then run
L9, step 1.

- [ ] The task completes, and the context in the status is 16,384.

### C3. Server stopped mid-task

Repeat L2 with `llama-server`.

- [ ] The task pauses with "Start llama-server (with --jinja for tool calling),
  then press Resume."
- [ ] After the restart, Resume completes the task.

## 3. Results template

Copy this block into a comment on #134 and fill it in. Use only what you saw
in the extension and the counts from the server log.

```markdown
### Local recovery validation: owner run

- Date (UTC):
- Candidate SHA:
- Machine: (e.g. "MacBook Pro M3 Pro, 36 GB"; no serial or hostname)
- OS / Chrome version:
- Ollama version (`ollama --version`):
- Model and size (`ollama list`):
- Runtime context (`ollama ps`):
- llama.cpp build (if run):

| Case | Result (PASS/FAIL/BLOCKED/NOT RUN) | Observed (short, no page text) |
| --- | --- | --- |
| L1 Server down before start | | |
| L2 Server stops mid-task | | |
| L3 Timeout, no resend | | requests in log for the timed-out call: |
| L4 Missing model | | |
| L5 Origin refused (optional) | | |
| L6 Small runtime context | | status figures: ; probably-cut count: ; refused or compressed: |
| L7 Pause / Stop cancel | | |
| L8 Interrupted uncertain action | | Saved count after resume: |
| L9.1 Inspect this page | | calls: ; first action (s): ; total (s): ; avg request (s): ; tokens in/out: ; transport: |
| L9.2 Headings and links | | calls: ; first action (s): ; total (s): ; tokens in/out: |
| L9.3 Find the support email | | calls: ; total (s): ; tokens in/out: |
| L10 Local-only refusal | | |
| C1 llama.cpp with --no-jinja | | |
| C2 llama.cpp with --jinja | | |
| C3 llama.cpp stopped mid-task | | |

Limitations / notes:
```

Once you have posted the results, add a dated row to
[real-service certification](REAL-SERVICE-CERTIFICATION.md) under
"Local model recovery (#134)". It records the date, SHA and a summary of the
results, and links your #134 comment. A failed case becomes its own issue, with
the case ID and what you saw.

## 4. Scripted run against real servers

`tests/live-local/recovery.spec.ts` runs these cases against real `ollama` and
`llama-server` processes, with the built extension in Chromium and the fixture
pages. It is opt-in and refuses to run in CI. It starts and stops the servers
itself, so quit any Ollama or llama-server that is already running.

```bash
npm run build:e2e
```

```bash
BIA_LIVE_LOCAL=1 BIA_LIVE_MODEL=qwen3:8b npm run test:live:recovery
```

| Variable | Meaning |
| --- | --- |
| `BIA_LIVE_LOCAL` | must be `1`, or every case is skipped |
| `BIA_LIVE_MODEL` | an installed Ollama model (default `qwen3:8b`) |
| `OLLAMA_BIN` | path of `ollama` (default: from `PATH`) |
| `LLAMA_SERVER_BIN`, `LLAMA_GGUF` | path of `llama-server` and of a model file; without them C1–C3 are skipped |

It writes statuses, counts, timings and error codes to `live-evidence/`
(git-ignored): no page text, prompts, answers or server log lines.

What it does not cover: the side panel's wording and buttons (it sends the same
messages the panel sends), Chrome's permission prompt for `localhost`, the
Ollama desktop app, macOS and Apple silicon. L2b is an addition: the server
stops while a planned task is choosing its next action. L2b does not check that
the model finishes the task, because that depends on the model.
