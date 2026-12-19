# Provider compatibility and certification

Status: design baseline; real-service validation outstanding. Existing API/manual relay is documented in RESEARCH-ARCHITECTURE.md. Consumer conversation adapters are proposed (#32–#34), not certified.

| Provider | Intended capabilities | Current certification |
|---|---|---|
| ChatGPT | Existing conversation, Next, structured assignments, private URL capture, coordinator rollover | Not verified |
| Perplexity | Persistent researcher sessions, prompt submission, completion, Drive receipts | Not verified |
| Gemini | Persistent researcher sessions, research progress, completion, Drive receipts | Not verified |
| Google Drive/Docs/Sheets | Authorized read-only artifact and register verification | Real OAuth/content verification outstanding |
| Ollama (agent model, local) | OpenAI-compatible chat with tool calling; capability probe (`/api/tags`, `/api/show`) | Synthetic fixtures only (M8, [RECOVERY.md](RECOVERY.md)); live server not verified |
| llama.cpp server (agent model, local) | OpenAI-compatible chat; tool calling with `--jinja`; probe (`/health`, `/props`, `/v1/models`) | Synthetic fixtures only (M8); live server not verified |

Adapters must verify account and conversation identity, use semantic locators, distinguish streaming/research/error/quota states, preserve full text, and reconcile ambiguous sends. Respect provider terms and limits; use supported APIs or manual relay when automation is unsupported. Never bypass CAPTCHA, login or quotas. Connected Drive access does not prove write capability.

## Certification record
For each capability record provider, interface/version/date, commit, fixture or authorized live test, expected/observed result, limitations and evidence. Use synthetic data and dedicated test folders; no paid live research without approval. A changed interface invalidates affected certification until retested. See #5, #32–#34, #41–#42.

The opt-in smoke matrix harness, typed provider/Google error classification, OAuth scope verification and the sanitized evidence format are described in [real-service certification](REAL-SERVICE-CERTIFICATION.md#opt-in-smoke-matrix-harness-5). They are tested with synthetic replies only; no provider above is certified by them until the owner records live evidence.
