# Performance research from official documentation (#174)

Status: **Research note (docs only).** Every fact in sections 2–6 cites an official source from the table below, retrieved on 2026-12-19. Nothing here is measured. Nothing here is live-certified: the build container is Linux with no Ollama, no GPU and no Google credentials, and no request was sent to any model server or Google API. The only network reads were the documents themselves. Open questions are for the owner-run M3 Pro runbook (PERF-21) and the owner-run [live Sheets test](LIVE-SHEETS-TEST.md).

Related: [performance architecture](PERFORMANCE-ARCHITECTURE.md) (design), [backlog](PERFORMANCE-BACKLOG.md) (PERF-01…PERF-25), [baseline](PERFORMANCE-BASELINE.md) (synthetic, Linux container, modelled latency), [local models](LOCAL-MODELS.md).

## 1. Sources

Each claim below carries a tag such as `[O1]`. Short excerpts only; no downloaded file is committed.

| Tag | Source | Retrieved | Version pin |
|---|---|---|---|
| O1 | Ollama API reference, `docs/api.md` (https://raw.githubusercontent.com/ollama/ollama/main/docs/api.md) | 2026-12-19 | ollama/ollama commit `8a71c43b48a2f3adc89651b62d0ee95060f08cea` |
| O2 | Ollama FAQ, `docs/faq.mdx` (`docs/faq.md` returns 404; the file moved to `.mdx`) | 2026-12-19 | same commit |
| O3 | Ollama Modelfile reference, `docs/modelfile.mdx` | 2026-12-19 | same commit |
| O4 | Ollama thinking capability, `docs/capabilities/thinking.mdx` | 2026-12-19 | same commit |
| O5 | Ollama context length, `docs/context-length.mdx` | 2026-12-19 | same commit |
| O6 | Ollama OpenAI compatibility, `docs/api/openai-compatibility.mdx` | 2026-12-19 | same commit |
| L1 | llama.cpp server README, `tools/server/README.md` (https://raw.githubusercontent.com/ggml-org/llama.cpp/master/tools/server/README.md) | 2026-12-19 | ggml-org/llama.cpp commit `1e74fb875eed5e6f99507beaf1b2b3912c804268` |
| M1 | MLX LM README (https://raw.githubusercontent.com/ml-explore/mlx-lm/main/README.md) | 2026-12-19 | ml-explore/mlx-lm commit `bd0c171d51c5791b9640688ae23b915cf3fdf4b5` |
| M2 | MLX LM server, `mlx_lm/SERVER.md` | 2026-12-19 | same commit |
| M3 | MLX LM experimental server, `mlx_lm/SERVER_V2.md` | 2026-12-19 | same commit |
| G1 | Google Drive API v3 discovery document (https://www.googleapis.com/discovery/v1/apis/drive/v3/rest) | 2026-12-19 | `revision` 20261215 |
| G2 | Google Sheets API v4 discovery document (https://www.googleapis.com/discovery/v1/apis/sheets/v4/rest) | 2026-12-19 | `revision` 20261215 |
| G3 | Drive usage limits (https://developers.google.com/workspace/drive/api/guides/limits) | **not retrieved** (host not reachable from the build container) | — |
| G4 | Sheets usage limits (https://developers.google.com/workspace/sheets/api/limits) | **not retrieved** (host not reachable from the build container) | — |

The Ollama API reference itself notes that the docs are moving to docs.ollama.com `[O1]`; that host was not used. The commit pins are the `HEAD` of each repository's default branch at retrieval (`git ls-remote`); the files were fetched at those exact commits.

## 2. Ollama

### 2.1 Facts

**Native chat request (`POST /api/chat`)** `[O1]`:
- `model`, `messages`, `tools`, `think`.
- `think`: "should the model think before responding? Can be a boolean or a thinking level (`"low"`, `"medium"`, `"high"`, or `"max"`)."
- Advanced: `format` (`json` or a JSON schema), `options` (Modelfile parameters such as `temperature`), `stream` (`false` returns one object), `keep_alive` (default `5m`).
- The chat endpoint streams by default; "the final response object will include statistics".

**Response timings** `[O1]`:
- "All durations are returned in nanoseconds."
- `total_duration`, `load_duration`, `prompt_eval_count` ("number of tokens in the prompt"), `prompt_eval_duration` ("evaluating uncached prompt tokens"), `eval_count`, `eval_duration`.
- `prompt_eval_cached_count` ("number of prompt tokens read from the cache") is listed for `/api/generate`. The `/api/chat` examples in the same file do not show it.
- Tokens/s = `eval_count` / `eval_duration` × 10⁹.
- `done_reason` values in the examples: `stop`, `load`, `unload`.

**Thinking** `[O4]`:
- `/api/show` returns a `thinking` object with `values` and `default` per model. `values: [false]` means no thinking support. A missing object means no metadata.
- `think: false` requests no thinking; "Models that cannot disable thinking use their lowest supported level instead." `null` uses the model default. A string must be an exact value from `/api/show`; "Numbers are not supported."
- Chat returns `message.thinking` and `message.content` separately.
- No per-request reasoning token budget is documented in O1 or O4.

**Load, unload, keep-alive** `[O1]` `[O2]`:
- "If the messages array is empty, the model will be loaded into memory" (`done_reason: "load"`). Empty messages with `keep_alive: 0` unload it (`done_reason: "unload"`).
- `keep_alive` accepts a duration string, a number of seconds, a negative number (stay loaded) or `0` (unload after the response).
- The `keep_alive` request parameter overrides the `OLLAMA_KEEP_ALIVE` server setting.
- `GET /api/ps` lists loaded models with `size`, `size_vram`, `expires_at` and quantization details.

**Context length** — three official statements disagree:
- FAQ: "By default, Ollama uses a context window size of 4096 tokens", overridable with `OLLAMA_CONTEXT_LENGTH` or `options.num_ctx` `[O2]`.
- Context-length page: defaults depend on VRAM (< 24 GiB: 4k; 24–48 GiB: 32k; ≥ 48 GiB: 256k); `ollama ps` shows the allocated `CONTEXT` `[O5]`.
- Modelfile table: `num_ctx` "(Default: 2048)" `[O3]`.
- The OpenAI-compatible API "does not have a way of setting the context size"; the documented workaround is a Modelfile with `PARAMETER num_ctx` and a new model name `[O6]`.

**Concurrency and memory** `[O2]`:
- `OLLAMA_NUM_PARALLEL`: "When unset or zero, MLX on Metal chooses a conservative default based on available memory and the model's cache requirements; other backends default to 1."
- Parallel requests multiply the context: "a 2K context with 4 parallel requests will result in an 8K context".
- `OLLAMA_MAX_LOADED_MODELS` default 3 × GPUs (3 for CPU). `OLLAMA_MAX_QUEUE` default 512; beyond it the server answers `503`.
- Flash Attention is used automatically where supported; `OLLAMA_FLASH_ATTENTION=1`/`0` forces it.
- `OLLAMA_KV_CACHE_TYPE`: `f16` (default), `q8_0` (~½ memory), `q4_0` (~¼). Global, needs Flash Attention. Models with a high GQA count "(e.g. Qwen2) may see a larger impact".
- An MLX conversation cache (`OLLAMA_KV_CACHE_POLICY` `balanced`/`lean`/`warm`, plus disk size, TTL and directory settings) persists conversation state "including after switching models or restarting Ollama".
- On macOS app installs, server variables are set with `launchctl setenv` and the app restarted.
- Browser extensions need `OLLAMA_ORIGINS` to include `chrome-extension://*` or the specific origin.

**OpenAI-compatible `/v1/chat/completions`** `[O6]`:
- Supports `stream_options.include_usage`, `tools`, `response_format`, `max_tokens`/`max_completion_tokens` (both include reasoning tokens).
- Reasoning: `reasoning_effort` or `reasoning.effort`. For boolean-only thinking models, recognised efforts map to `true` and `"none"` requests `false`.
- No `keep_alive`, no `num_ctx` and no timing fields are listed for `/v1`.

### 2.2 Implications for BrowserAgent

1. **Native transport is the only way to get server timings, `num_ctx` and `keep_alive` from Ollama** (`[O1]` vs `[O6]`). This confirms owner decision 2 and PERF-02. Over `/v1`, diagnostics must report load, prompt-eval and eval durations as unknown, not estimated.
2. **Cache hit rate.** §9 of the architecture estimates cached tokens as `promptTokensEstimated − prompt_eval_count`. The current docs define `prompt_eval_count` as all prompt tokens and add `prompt_eval_cached_count`. Use `prompt_eval_cached_count / prompt_eval_count` when the field is present; otherwise report "unknown". Do not derive it from `prompt_eval_duration`.
3. **Reasoning control (PERF-03, merged in #198).**
   - On native, send `think: false` for non-reasoning phases.
   - `false` may silently become the lowest level on models that cannot disable thinking `[O4]`. Keep the client-side reasoning budget (#168) because Ollama documents no token budget.
   - On the `/v1` fallback, `reasoning_effort: "none"` is the documented off switch `[O6]`; `/no_think` in the prompt is not needed there.
   - Before sending a string level, check it against `/api/show` `thinking.values`.
4. **`num_ctx` (PERF-25).** The three defaults disagree (2048, 4096, VRAM-based), so BrowserAgent must always send `options.num_ctx` explicitly and never rely on a default. The architecture's rule stays: fixed per profile and role, so the loaded context does not change between requests.
5. **Warm-up (PERF-16).** `POST /api/chat {model, messages: [], keep_alive}` is the documented load call `[O1]` `[O2]`. Treat `done_reason: "load"` as success. Read `/api/ps` `expires_at` to skip a warm-up inside the window.
6. **Concurrency (PERF-14).** `SessionGate` assumes `OLLAMA_NUM_PARALLEL` defaults to 1. That holds for non-MLX backends only; with MLX on Metal the server picks its own value `[O2]`. Keeping the client cap at 1 by default stays safe (it can only under-use the server). Raising it must come from the owner's measured value, not the default.
7. **KV cache quantization is a server-wide setting** `[O2]`. BrowserAgent cannot set it per request; it belongs in the runbook's environment record only.

### 2.3 PERF items

PERF-01 (field names), PERF-02 (native transport, fallback), PERF-03 (`think`), PERF-14 (local origin cap), PERF-16 (warm-up, `keep_alive`), PERF-25 (`num_ctx`), PERF-21 (runbook).

### 2.4 Open questions for the M3 Pro runbook

- Does `/api/chat` return `prompt_eval_cached_count` on the owner's Ollama version? Send the same request twice and compare it with `prompt_eval_count` and `prompt_eval_duration`.
- Which backend serves Qwen3 on the M3 Pro (MLX on Metal or the GGUF runner)? Record what `ollama ps` shows, plus `OLLAMA_NUM_PARALLEL` and the effective context.
- What does `/api/show` report under `thinking` for `qwen3:0.6b`, `1.7b`, `4b` and `8b`? Does `think: false` actually produce no `message.thinking`?
- What context does `ollama ps` show with no `num_ctx` sent? That settles the 2048/4096/VRAM-based question for this machine.
- Does `q8_0` KV cache change Qwen3 decision quality on the `bench:inference` task set? (Qwen is the GQA example in `[O2]`.)

## 3. llama.cpp server (`llama-server`)

### 3.1 Facts `[L1]`

- **Context and slots.** `-c, --ctx-size N`: "default: 0, 0 = loaded from model". `-np, --parallel N`: "number of server slots (default: -1, -1 = auto)". `--kv-unified` is on by default when the slot count is auto. Continuous batching is on by default. `/v1/models` reports a per-request `context_length` (the slot context, `--ctx-size` split by `--parallel`).
- **Prompt cache.**
  - Per request, `cache_prompt` defaults to `true`: "the common prefix does not have to be re-processed". The README warns this "can cause nondeterministic results" because logits differ across batch sizes.
  - Server flag `--cache-prompt` is on by default.
  - `--cache-reuse N` (default 0, disabled) reuses chunks via KV shifting; the per-request field is `n_cache_reuse`.
  - `--cache-ram` sets the RAM cache size (default 8192 MiB). `--cache-disk` keeps prompts across restarts.
- **Slot pinning.** `id_slot` assigns a request to a slot; `-1` (default) picks an idle one.
- **Timings.**
  - `/v1/chat/completions` returns `timings` with `cache_n` (prompt tokens reused), `prompt_n`, `prompt_ms`, `prompt_per_second`, `predicted_n`, `predicted_ms`, `predicted_per_second`. Units are milliseconds.
  - "The total number of tokens in context is equal to `prompt_n + cache_n + predicted_n`".
  - `usage.prompt_tokens_details.cached_tokens` is also present. `timings_per_token` (default `false`) adds timings to every streamed chunk.
- **Monitoring.** `GET /slots` is on by default (`--no-slots` disables it) and shows per-slot state, including prompt-related fields. `GET /metrics` (Prometheus) needs `--metrics`.
- **Reasoning.**
  - Server: `--reasoning-budget N` (−1 unrestricted, 0 immediate end) and `--reasoning-format` (`none`, `deepseek`, `deepseek-legacy`). `--jinja` is on by default and is required for tool calls.
  - Per request: `chat_template_kwargs` (for example `{"enable_thinking": false}`), `reasoning_effort` (`none` disables thinking) and `reasoning_format`. Output arrives as `reasoning_content`.
  - No per-request reasoning token budget is documented; the budget is a server flag.
- **No keep-alive.** `--sleep-idle-seconds` (default disabled) unloads the model and KV cache after idle time. Any new task reloads it; `GET /health`, `/props`, `/models` and `/metrics` do not.
- **Router mode.** Multi-model routing with `/models/load` and `/models/unload`.

### 3.2 Implications for BrowserAgent

1. **PERF-22 (merged in #190) is consistent with the docs.** Sending `cache_prompt: true` explicitly only restates the default. Sending it explicitly keeps the behaviour independent of the server flag (`--no-cache-prompt`) default.
2. **Determinism.** The documented nondeterminism of cached prompts does not affect safety, because model output is untrusted at any size. It does mean live comparisons should run each task 5 times (architecture §18), not once.
3. **Reasoning off for llama.cpp.** `reasoning_effort: "none"`, or `chat_template_kwargs: {"enable_thinking": false}` for Qwen3 templates, replaces `/no_think`. This is a small follow-up to PERF-03, gated on `kind === 'llamacpp'`.
4. **Privacy.** `/slots` may expose prompt state to anything that can reach the port. BrowserAgent must never read or log `/slots` content; only numeric fields belong in diagnostics, as with every provider. The runbook can suggest `--no-slots`.
5. **Context.** Read the usable context from `/v1/models` `context_length`, not `--ctx-size`, when `--parallel` > 1.

### 3.3 PERF items

PERF-22 (timings, `cache_prompt`), PERF-03 (reasoning flags, follow-up), PERF-25 (context from `/v1/models`), PERF-21 (runbook step 8).

### 3.4 Open questions for the M3 Pro runbook

- With `--parallel` auto, how many slots does the M3 Pro get, and does `cache_n` stay high across consecutive decisions when they land on different slots? Compare with `--parallel 1`.
- Does `--reasoning-budget 0` or `reasoning_effort: "none"` stop Qwen3 thinking at the template level on the owner's build?
- Same-GGUF comparison with Ollama: are `prompt_ms`/`predicted_ms` comparable with Ollama's `prompt_eval_duration`/`eval_duration` for the same file?

## 4. Apple MLX (`mlx-lm`)

### 4.1 Facts

- **Server.**
  - `mlx_lm.server` serves an HTTP API "intended to be similar to the OpenAI chat API" on `localhost:8080` `[M2]`.
  - "The MLX LM server is not recommended for production as it only implements basic security checks" `[M2]` `[M3]`.
  - CORS is `*` in `mlx_lm.server`; in the experimental `mlx_lm.server_v2` it is off until `--allowed-origins` `[M3]`.
- **Request fields** `[M2]`:
  - `max_tokens` "Defaults to `512`" in `mlx_lm.server`; `server_v2` defaults to 8192 `[M3]`.
  - Also: `stream`, sampling fields, `logprobs`, `draft_model` and `num_draft_tokens` (speculative decoding).
- **Response fields** `[M2]`: `usage` with `prompt_tokens`, `completion_tokens` and `total_tokens` only. No timing fields and no cached-token count are documented.
- **Prompt cache.** Documented for the CLI and the Python API (`mlx_lm.cache_prompt`, `--prompt-cache-file`). "The cached prompt is treated as a prefix" `[M1]`. The server docs document no request-level prompt-cache control `[M2]` `[M3]`.
- **Memory.**
  - `--max-kv-size` (rotating KV cache) and `--prefill-step-size` (default 2048 in `mlx_lm.server`, 512 in `server_v2`) `[M1]` `[M3]`.
  - `--kv-bits` quantizes the KV cache, but then the server "processes requests one at a time" `[M2]`.
  - Large models are wired into memory on macOS 15+. `sudo sysctl iogpu.wired_limit_mb=N` can raise the limit `[M1]`.
- **Reasoning.**
  - In `server_v2`, reasoning is returned as `reasoning` and `reasoning_content`.
  - Through the Anthropic-style endpoint, `thinking` maps to the template's `enable_thinking`. `--chat-template-args '{"enable_thinking": false}'` turns it off server-wide `[M3]`.
  - `server_v2` rejects with 400 a request whose prompt plus `max_tokens` exceed the context `[M3]`.
- **Not documented.** No load/unload API, no keep-alive and no list of loaded models; the model is chosen at startup with `--model` `[M2]` `[M3]`.

### 4.2 What MLX does not provide that Ollama does

Per the retrieved docs:
- no server timings (load, prompt-eval and eval durations);
- no cached-token count;
- no `keep_alive`, no preload or unload request and no `/api/ps` equivalent;
- no per-request context size (`num_ctx`);
- no per-request `think` on the OpenAI chat endpoint of `mlx_lm.server`;
- a 512-token default output cap in `mlx_lm.server`.

### 4.3 Implications for BrowserAgent

1. **Diagnostics over MLX are client-side only** (TTFT, total, `usage` tokens). The architecture's §18 step 9 already says so; this confirms it from the docs.
2. **Always send `max_tokens`** to an MLX server. Otherwise replies longer than 512 tokens are cut (`finish_reason: "length"`).
3. **Port collision.** `detectLocalProvider` maps port 8080 to `llamacpp` (`src/agent/providers/localProviders.ts`), and MLX also defaults to 8080. An MLX server there would receive llama.cpp-only fields such as `cache_prompt`. The README does not say whether `mlx_lm.server` ignores unknown fields. The runbook should start MLX on another port (the option is listed by `mlx_lm.server --help`, which the retrieved docs point to but do not reproduce), or the detection should probe an endpoint documented for llama.cpp and not for MLX (such as `/props`) before treating a server as llama.cpp. This is a follow-up; nothing changes here.
4. **Security.** "Not recommended for production" and default `*` CORS mean the runbook must bind MLX to loopback and stop it after the comparison. It is a comparison target, not a supported provider.

### 4.4 PERF items

PERF-21 (runbook step 9), PERF-01 (unknown-field handling), PERF-22 (port detection follow-up).

### 4.5 Open questions for the M3 Pro runbook

- Does `mlx_lm.server` reuse the prompt prefix between consecutive requests? Measure TTFT for an identical request repeated.
- Does an unknown field (`cache_prompt`) cause an error, or is it ignored?
- Which MLX 4-bit Qwen3 builds match the GGUF Q4_K_M sizes closely enough for a fair comparison?

## 5. Comparison: Ollama vs llama.cpp vs MLX

From the retrieved docs only; "not documented" means absent from the cited files, not proven absent from the software.

| Capability | Ollama `[O1]`–`[O6]` | llama.cpp `[L1]` | MLX `mlx_lm.server` `[M1]`–`[M3]` |
|---|---|---|---|
| Native server timings | Yes, native API only: `total`, `load`, `prompt_eval`, `eval` durations (ns) and counts | Yes: `timings` (ms) on `/v1` and `/completion`; `/metrics` with `--metrics` | Not documented; `usage` token counts only |
| Prompt cache | Automatic; `prompt_eval_cached_count` (documented for generate); MLX conversation cache with policy, disk, TTL | `cache_prompt` (default `true`), `--cache-reuse`, `--cache-ram`, `--cache-disk`, `id_slot`; `cache_n` reported | CLI/Python prompt-cache files; no server control documented |
| Reasoning control | `think` boolean or level, per request; `/api/show` lists values; `/v1` `reasoning_effort` (`none` = off) | `reasoning_effort: none`, `chat_template_kwargs.enable_thinking`; `--reasoning-budget` server-wide | `enable_thinking` via template args (server-wide) or Anthropic `thinking` in `server_v2` |
| Context control | `options.num_ctx` per request (native only); `OLLAMA_CONTEXT_LENGTH` | `--ctx-size` at start; per-slot context in `/v1/models` | `--max-kv-size`; `server_v2` rejects over-length requests |
| Concurrency | `OLLAMA_NUM_PARALLEL` (MLX/Metal: auto; others: 1), `OLLAMA_MAX_LOADED_MODELS`, queue 512 → 503 | `--parallel` slots (auto), continuous batching | Batched decode in `server_v2`; one at a time with `--kv-bits` |
| Keep-alive / preload | `keep_alive` per request; empty-messages load and unload; `/api/ps` with `expires_at` | No keep-alive; `--sleep-idle-seconds`; router `/models/load` and `/models/unload` | Not documented; model fixed at startup |

## 6. Google Drive v3 and Sheets v4

Quota numbers: the usage-limit pages `[G3]` `[G4]` were **not retrieved** (host not reachable from the build container). The discovery documents state no request quotas; they mention only `quotaUser` "for quota purposes for server-side applications". Every quota figure is therefore **to verify in the Google Cloud console**, and this document gives none.

### 6.1 Drive facts `[G1]`

- **Start token.** `changes.getStartPageToken` (`GET changes/startPageToken`) returns `startPageToken`. "The page token doesn't expire." Parameters: `driveId`, `supportsAllDrives`.
- **`changes.list`** (`GET changes`):
  - `pageToken` (required): from `nextPageToken` or `getStartPageToken`.
  - `pageSize`: default 100, max 1000 (larger values are coerced).
  - `includeRemoved`: default `true`.
  - `restrictToMyDrive`: default `false`. It "omits changes to files such as those in the Application Data folder or shared files which have not been added to My Drive".
  - `spaces`: default `drive`.
  - Also `includeItemsFromAllDrives`, `supportsAllDrives`, `includeCorpusRemovals`, `driveId`.
  - The feed is per user (or per shared drive), not per folder. No parent-folder filter parameter exists.
- **`ChangeList`.**
  - `nextPageToken` is absent at the end of the list.
  - `newStartPageToken` is present "only if the end of the current changes list has been reached".
  - When `nextPageToken` is set, `changes` "may be incomplete".
- **`Change`.** `changeType` (`file` or `drive`), `time`, `removed`, `fileId`, `file` (absent when removed).
- **`changes.watch`** (push notifications) exists. It needs a public HTTPS receiver; BrowserAgent has none (local-only).
- **`files.list`.**
  - `q` filters. The method "returns *all* files by default, including trashed files", so use `trashed=false`.
  - `pageSize`: default 100; max 1000.
  - `FileList.nextPageToken`: "If the token is rejected for any reason, it should be discarded, and pagination should be restarted from the first page".
  - `incompleteSearch` can be true with `allDrives`; `corpora` should prefer `user` or `drive`.
- **`fields`** is a global partial-response selector on every method.
- **File fields for change detection.**
  - `version`: "A monotonically increasing version number … reflects every change made to the file on the server".
  - `md5Checksum`/`sha256Checksum`/`headRevisionId`: binary files only, not Docs Editors files.
  - `modifiedTime`, `trashed`, `parents` (one parent per file).
- **Batch.** The discovery document declares `batchPath: batch/drive/v3`. The batching rules and limits are on developers.google.com, which was not retrieved.

### 6.2 Sheets facts `[G2]`

- **`spreadsheets.values.batchGet`.**
  - `ranges` (repeated, A1 or R1C1); `majorDimension` (`ROWS` or `COLUMNS`).
  - `valueRenderOption`, default `FORMATTED_VALUE`:
    - `FORMATTED_VALUE`: calculated and formatted per the spreadsheet's locale;
    - `UNFORMATTED_VALUE`: calculated, not formatted;
    - `FORMULA`: "Values will not be calculated. The reply will include the formulas".
  - `dateTimeRenderOption`: ignored with `FORMATTED_VALUE`.
- **`spreadsheets.values.batchUpdate`.**
  - Body: `valueInputOption`, `data`, `includeValuesInResponse`, `responseValueRenderOption`, `responseDateTimeRenderOption`.
  - `RAW`: "The values the user has entered will not be parsed and will be stored as-is."
  - `USER_ENTERED`: "The values will be parsed as if the user typed them into the UI … strings may be converted to numbers, dates, etc."
  - `includeValuesInResponse` returns the written cells in `responses[].updatedData`.
- **`spreadsheets.batchUpdate`.** "If any request is not valid then the entire request will fail and nothing will be applied." Requests are applied in order.
- **`spreadsheets.get`.**
  - Grid data is not returned by default.
  - `includeGridData` "is ignored if a field mask was set".
  - Use `ranges` and a field mask: "For large spreadsheets, as a best practice, retrieve only the specific spreadsheet fields that you want."
- **`values.append`.** Also takes `valueInputOption`, `insertDataOption` (`OVERWRITE` or `INSERT_ROWS`) and `includeValuesInResponse`.
- **Batch.** The discovery document declares `batchPath: batch`.

### 6.3 Integrity notes

- **Formula preservation.**
  - Reading with the default `FORMATTED_VALUE` returns computed text. Writing that text back would replace a formula with a constant.
  - Any read whose cells may be written back, or compared against the master register's history, must use `valueRenderOption=FORMULA`.
  - Today `SheetsClient.getValues` reads `FORMATTED_VALUE` (display and verification only). `getGridData` already reads `userEnteredValue.formulaValue` to flag formula cells.
- **`USER_ENTERED` vs `RAW`.**
  - `USER_ENTERED` parses input as if typed: a string starting with `=` becomes a formula, and number-like or date-like text is converted.
  - For text from web pages or model output this is formula injection and silent data change.
  - BrowserAgent writes with `RAW` (`SheetsClient.batchUpdate`, `values:batchUpdate`); this must not change for speed. A batched write path must keep `RAW`.
- **Read-back stays.** `includeValuesInResponse` can return the written cells in the same call. It may replace the separate read for display only. The independent verification read (`registerGate`, `DriveVerifier`) stays a fresh read, because it proves what Google stored, not what the write call echoed.
- **Changes feed is a hint only.**
  - The feed is user-wide, needs filtering by `parents`, and its `file` resource can be absent (`removed`).
  - Owner decision: use the feed to choose which researcher folders to list, and run a full listing of every folder every 5th check.
  - Verification always reads the delivered file back from Google (`files.get` with `fields`, then the content); a feed entry never counts as verification.
  - Restart from `getStartPageToken` plus a full listing when a token is rejected or the stored token is missing.
- **All-or-nothing batches.** `spreadsheets.batchUpdate` and `values:batchUpdate` fail whole. The CRM transport already treats a 400 as a refusal and does not rewrite (`src/crm/transport.ts`). Batching must not split an approved change set across calls without the same intent record per call.

### 6.4 Implications for BrowserAgent

1. **Incremental Drive verification.**
   - Store the `startPageToken` locally, then per check: `changes.list` with `fields=nextPageToken,newStartPageToken,changes(fileId,removed,time,file(id,parents,modifiedTime,version,trashed,mimeType))`, `pageSize=1000`, `restrictToMyDrive` as configured, `includeRemoved=true`.
   - Map changed `parents` to the watched researcher folders. List only those folders, plus all of them every 5th check.
   - With 3 projects and 16 researchers, an unchanged check drops from 48 folder listings to one `changes.list` page. Expected, not measured; the benchmark must count requests on the fake transport.
2. **Local index.** Key each file by `id` with `version` and `modifiedTime`. `version` covers Docs Editors files, which have no checksum. The index is a cache for choosing what to read; it never replaces the read-back.
3. **Smaller responses.** Always pass `fields` (already done in `DriveClient` and `SheetsClient.getGridData`). `pageSize=1000` on `changes.list` and folder listings reduces pages; `DRIVE_LIST_LIMITS.pageSize` is 100 today.
4. **Sheets batching.**
   - One `values:batchGet` with several `ranges` replaces several `values.get` calls (register reads, CRM preview).
   - One `values:batchUpdate` with several `data` entries per approved change set (already the CRM pattern).
   - Quota-aware: a client-side cap on concurrent requests per API, backoff on 429/403 rate-limit reasons (#199), and no retry of writes.
   - The exact per-minute limits are to verify in the Google Cloud console.
5. **HTTP batch endpoints** (`batch/drive/v3`, `batch`) are declared but their rules were not retrieved. They are not proposed until the limits pages are read.

### 6.5 Where it is used

- Drive 403 rate-limit retry and production read ports: PR #199 (#5 items 21, 33).
- Incremental Drive verification with the changes feed and the local index: the changes-feed hint (`src/research/verification/changeHints.ts`, [research verification](RESEARCH-VERIFICATION.md#drive-changes-feed-hint)), wired into linked loops' delivery checks with one `VerificationRun` per check or register gate; fakes only, not live-certified.
- Quota-aware batched Sheets reads for the register gate and CRM: planned Google-perf PR (not yet opened).
- Google perf PR-2 (#174, #5): request scheduler with 6 Drive / 4 Sheets requests in flight and verification-before-CRM priority, shared lane cooldown on 429 and 403 rate-limit reasons (Retry-After, else full jitter, capped at 30 s), no retry of writes, the per-run parent-folder memo (`VerificationRun`), `values:batchGet` (`SheetsClient.batchGetValues`) and 1,000-file pages for research listings. Fixture-tested with a fake fetch; not live-certified.
- Live confirmation: the owner-run [live Sheets test](LIVE-SHEETS-TEST.md) on a dedicated synthetic spreadsheet.

### 6.6 Open questions for the live Google runbook

- What are the project's per-minute read and write quotas for Drive and Sheets? Read them in the Google Cloud console (APIs & Services → each API → Quotas) and record the numbers in the runbook.
- How quickly does a file added to a researcher folder appear in `changes.list` on the owner's account? This bounds how stale a hint can be.
- With `restrictToMyDrive=true`, are deliveries shared into the owner's Drive but not added to My Drive missed? If so, keep it `false` and filter by `parents`.
- Does `includeValuesInResponse` with `responseValueRenderOption=FORMULA` echo exactly what a fresh `values:batchGet` with `FORMULA` returns for the synthetic test sheet?

## 7. Corrections to earlier documents

These architecture statements should be updated by the PRs that implement them (not edited here, to avoid overlapping open work):

| Where | Current text | What the official docs say |
|---|---|---|
| [Architecture §9](PERFORMANCE-ARCHITECTURE.md#9-prompt-prefix-caching) | Cached tokens = estimate − `prompt_eval_count`; counting "differs by version" | `prompt_eval_cached_count` exists (documented for generate); `prompt_eval_count` is all prompt tokens `[O1]` |
| [Architecture §15](PERFORMANCE-ARCHITECTURE.md#15-ollama-native-transport) | `think?: boolean` | `think` also accepts a level string; `false` can fall back to the lowest level `[O1]` `[O4]` |
| `src/research/adapters/SessionGate.ts` comment | `OLLAMA_NUM_PARALLEL` default 1 | 1 for non-MLX backends; auto with MLX on Metal `[O2]` |
| `src/agent/context/compress.ts` comment | Ollama defaults to `num_ctx` 4096 | Official pages say 2048, 4096 or VRAM-based `[O2]` `[O3]` `[O5]` |
| [Architecture §18](PERFORMANCE-ARCHITECTURE.md#18-live-measurement-protocol-ollama-llamacpp-mlx) step 9 | `mlx_lm.server --model …` | Use a port other than 8080 and always send `max_tokens` `[M2]` |

## 8. From prior knowledge, unverified

Kept apart from the cited sections. None of this was checked against a retrieved source; treat it as a lead to verify, not a fact.

- Google publishes per-minute per-project and per-user quotas for Drive and Sheets and returns 429 (Sheets) or 403 `userRateLimitExceeded`/`rateLimitExceeded` (Drive) when exceeded. #199 already handles the Drive 403 reasons. The numbers must come from the console.
- Google recommends exponential backoff with jitter for 429 and 5xx.
- Qwen3 chat templates honour `/think` and `/no_think` soft switches in user messages.
