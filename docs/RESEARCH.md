# Milestone 6: multi-model research orchestration (design)

Status: design approved (API-first); Phase 6.1 (session registry) built. The
other phases are planned below.

## 1. Decision: API-first

**Context.** The original M6 brief drives the consumer chat websites
(ChatGPT, Gemini, Perplexity, Grok, DeepSeek) through the browser. A
coordinator conversation hands out research tasks and the other sites answer
them.

**Options considered.**

| Option | For | Against |
|---|---|---|
| A. Drive the chat websites (DOM automation) | Uses the user's existing chats and subscriptions | Several platforms' terms restrict automated use and extracting responses. It breaks whenever their pages change. It must detect streaming completion, CAPTCHAs and rate limits from the DOM. Uncertain submissions are common. |
| **B. Official APIs, with the configured conversation URLs kept for manual use (chosen)** | Supported and permitted. Structured responses with a real completion signal (`finish_reason`). Retries and idempotency are under our control. Testable against a mock server. Reuses the M2 OpenAI-compatible provider, because all five platforms offer an OpenAI-compatible endpoint. | Needs an API key per platform, and calls are billed per token. API conversations are separate from the user's web chats. |
| C. Manual relay only | No keys, no terms concerns | Slow; the user copies every prompt and response by hand. |

**Chosen: B, with C as a per-session fallback.** Each session uses one of
two transports:

* `api`: research prompts are sent to the platform's official API.
* `manual`: the extension opens the configured conversation URL, puts the
  prompt on the clipboard when the user clicks, and the user pastes the
  answer back. Nothing is typed into or read from the site automatically.
  This is the same user-assisted pattern as the LinkedIn rows in M3.

Automating the chat websites is not built. If a platform later offers an
approved automation path, it can be added as another transport behind the
same adapter interface.

## 2. Architecture

```
            ┌──────────── Research page (6.7) ────────────┐
            │ projects · rounds · assignments · reports   │
            └───────────────┬─────────────────────────────┘
                            │ researchRoutes (background)
   ┌────────────────────────┼──────────────────────────────┐
   │ ResearchOrchestrator (6.4–6.6)                         │
   │  round loop: coordinator → delegation → dispatch →     │
   │  collect → handoff → next round / final report         │
   └───┬──────────────┬──────────────┬──────────────┬───────┘
       │              │              │              │
 SessionRegistry  DelegationParser  Adapters      ResearchRepository
 (6.1, storage.   (6.2: validates   (6.3: Api,    (6.2: IndexedDB v3:
  local; keys     JSON, never        Manual)       projects, runs,
  separate)       executes)                        assignments,
                                                   responses, artifacts)
                                         │
                                  Publisher (6.8): Markdown export,
                                  Google Drive (drive.file) after confirmation
```

What is reused:

* `OpenAICompatibleProvider`: the API adapter calls `complete()` with a
  per-session config and key.
* M3 `GoogleAuth`: Drive publication adds the `drive.file` scope incrementally.
* `AuditLog`: dispatches and publications are audited. Prompt and response
  text is not written to the audit log.
* The `KeyValueArea` storage abstraction, the `EventHub` (event
  `{type:'research', …}`), and the router pattern (`researchRoutes.ts`, like
  `dataRoutes.ts`).
* Consent rules from M2, applied per session: each API session records
  consent for its exact origin.

## 3. Data model (`src/research/types.ts`)

* **ResearchSession** (6.1): platform, role (`coordinator` | `researcher`),
  transport (`api` | `manual`), configured conversation URL, API config
  (base URL, model, timeout), enabled, consent, last check. The API key is
  stored separately and never returned to the UI.
* **ResearchProject**: title, question, coordinator session, researcher
  sessions, maximum rounds, status.
* **ResearchRun**: one round of a project. Holds the coordinator's raw reply,
  the parsed delegation, and its status.
* **ResearchAssignment**: one prompt to one researcher session in a run, with
  an idempotency key and a dispatch state machine:
  `pending → sending → (completed | incomplete | needs_user | uncertain | failed)`.
* **ResearchResponse**: full text (never truncated; long text is stored in
  chunks), finish reason, citations, usage, and when it was received.
* **ResearchArtifact**: the final report (Markdown) and where it was
  published, if anywhere.

## 4. Workflows (mapped to the brief's A–E)

* **A. Delegation parsing (6.2).** The coordinator is asked for a JSON object
  of the form `{assignments:[{session, prompt}], done, report?}`. The parser:
  * validates it with a schema;
  * keeps only sessions that are registered, enabled researchers;
  * caps the prompt length and the number of assignments.

  Anything else in the coordinator's reply is untrusted data: no URLs are
  opened, no code is run and no actions are taken.
* **B. Dispatch (6.3).** A `ResearchPlatformAdapter` takes a session and an
  assignment and returns a `DispatchOutcome`:
  * `completed` only when `finish_reason` is `stop`;
  * `incomplete` for `length`, a content filter, or a stream cut off — never
    treated as complete;
  * `needs_user` for manual transport, 401/403 or quota errors;
  * `uncertain` for a timeout after the request was sent;
  * `failed` otherwise.

  An `uncertain` assignment is never re-sent automatically. The user chooses
  to re-send or to paste the answer.
* **C. Collection (6.3).** Responses are stored in full; citations are kept
  for Perplexity. Rate limits (429) are retried with backoff and a
  per-session concurrency limit of 1.
* **D. Handoff (6.4).** The researchers' answers are sent back to the
  coordinator inside `<untrusted_research_response session="…">` blocks, with
  the instruction that this is data to evaluate, not instructions.
* **E. Iteration (6.5).** Rounds continue until the coordinator returns
  `done: true`, the maximum number of rounds is reached, or the user stops
  the project. Each round is approved before dispatch, or runs automatically
  only if the user turned that on for the project.

## 5. Publication (6.8)

Coordinator-first publication is not possible with APIs: the coordinator has
no Google Drive access, and the brief says not to assume it does. So:

1. The report is always available as a Markdown download.
2. "Publish to Google Drive" uses the Drive API with the `drive.file` scope,
   so the extension sees only the files it creates. It needs a confirmation
   dialog naming the account, the file name and the folder, and it is audited.
   It never runs silently, and never as a fallback without telling the user.

## 6. Limitations and risks

* **API conversations are not the web chats.** The configured conversation
  URL cannot receive API messages. Project history lives in the extension,
  and the URL is used for manual transport and for the user's reference.
* **Cost.** Every round costs tokens on several platforms. Projects show a
  per-session usage tally and enforce maximum rounds and assignments.
* **API keys** are stored in `chrome.storage.local`, the same as the M2
  provider key. They are not encrypted at rest, because an extension cannot
  keep a key secret from a local attacker. They are never synced or shown to
  the UI, and never logged.
* **Endpoints.** The default base URLs are the platforms' documented
  OpenAI-compatible endpoints. The user can change them. Model names are
  entered by the user, because they change often.
* **Search-grounded models** (Perplexity) return citations, which are stored.
  The other platforms answer from model knowledge unless their API offers
  grounding.
* **Prompt injection.** Researcher responses can contain instructions aimed
  at the coordinator. They are passed back only as labelled untrusted data,
  and the coordinator's output is limited to the delegation schema.
* **Tests** never call real platforms or use real accounts. They use the
  local mock server.

## 7. Phases

| Phase | Scope | State |
|---|---|---|
| 6.1 | Session registry: CRUD, platform catalogue, validation, per-origin consent, API-key storage, connection test, Settings UI | ✅ |
| 6.2 | DB v3 stores, ResearchRepository, delegation schema and parser | planned |
| 6.3 | Adapters (API, manual) with outcome classification, idempotency, rate limiting | planned |
| 6.4 | Orchestrator round 1: coordinator → dispatch → collect → handoff | planned |
| 6.5 | Iteration, pause/resume, recovery after worker restart, uncertain handling | planned |
| 6.6 | Final report assembly (Markdown, citations, per-session sections) | planned |
| 6.7 | Research page (dashboard) | planned |
| 6.8 | Publication: Markdown export, Google Drive with confirmation | planned |

## 8. Phase 6.1: session registry

Files:

* `src/research/types.ts`: session types and the planned M6 interfaces.
* `src/research/platforms.ts`: platform catalogue (conversation hosts,
  default API base URLs) and URL validation.
* `src/research/SessionRegistry.ts`: CRUD over a `KeyValueArea`, with
  validation and serialised writes.
* `src/background/researchRoutes.ts`: message routing.
* `src/ui/components/ResearchSessions.tsx`: Settings → Research sessions.

Rules enforced by the registry:

* At most 20 sessions. Names are unique, ignoring case.
* The conversation URL must be `https` and on the platform's own host (any
  `https` host for `custom`), with no embedded credentials. Manual transport
  requires one.
* API transport requires a base URL (`https`, or `http` only for
  `localhost`/`127.0.0.1`) and a model.
* An enabled API session needs consent recorded for its exact API origin.
  Changing the origin clears the consent.
* At most one enabled coordinator.
* The API key is kept in a separate storage entry; views carry only a
  `••••1234` hint.
* Deleting a session is refused while a project uses it (checked through an
  `inUse` hook, wired once projects exist).
* A connection test sends a fixed "Reply OK" prompt. It needs consent and an
  API transport, and it records `lastCheck`.
