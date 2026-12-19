# Milestone 6: multi-model research orchestration (design)

Status: complete. All phases (6.1–6.8) are built; see
[MILESTONE-6-REPORT.md](MILESTONE-6-REPORT.md) for the summary and open issues.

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
* **ResearchResponse**: full text, never truncated (IndexedDB stores large
  strings as they are), finish reason, citations, usage, and when it was received.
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
* **E. Iteration (6.4).** Rounds continue until the coordinator returns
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
   Implemented in 6.8; see §15.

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
| 6.2 | DB v3 stores, ResearchRepository, project creation, delegation schema and parser | ✅ |
| 6.3 | Adapters (API, manual) with outcome classification, idempotency, rate limiting | ✅ |
| 6.4 | Orchestrator: coordinator → approval → dispatch → collect → hand-off → next round → report | ✅ |
| 6.5 | Pause/resume, per-project usage tally and budget, safe delete (iteration, recovery and uncertain handling landed in 6.4) | ✅ |
| 6.6 | Final report assembly (Markdown, citations, per-session sections) | ✅ |
| 6.7 | Research page (dashboard) | ✅ |
| 6.8 | Publication: Markdown export, Google Drive with confirmation | ✅ |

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

## 9. Phase 6.2: storage and delegation parser

Files:

* `src/storage/indexeddb/db.ts`: schema v3 adds `researchProjects`,
  `researchRuns`, `researchAssignments`, `researchResponses` and
  `researchArtifacts`. Each child store is indexed by `projectId`. The
  upgrade from v2 keeps all existing data.
* `src/research/ResearchRepository.ts`: IndexedDB and in-memory
  implementations.
  * `detail(projectId)` reads a project and all its records in one
    transaction.
  * `deleteProject` deletes a project and everything under it in one
    transaction.
  * `sessionInUse` reports whether an active project uses a session.
* `src/research/ResearchProjects.ts`: creates draft projects.
  * Checks the title, the question, and 1–10 rounds.
  * Needs 1–8 researchers, all enabled, plus the enabled coordinator, which
    cannot also be a researcher.
  * Saves a snapshot of the session names, so history stays readable after a
    session is renamed or deleted.
  * Deleting a running project is refused.
* `src/research/delegation.ts`: `parseDelegation(reply, researchers, limits)`.
* Background routes: `researchProjectsList`, `researchProjectCreate`,
  `researchProjectGet` and `researchProjectDelete`. The session registry's
  `inUse` hook is now wired, so a session used by an active project cannot
  be deleted.

How the delegation parser treats the coordinator's reply:

* **Finding the JSON.** It looks at the whole reply, then at fenced code
  blocks, then at bare `{…}` objects (braces inside strings are skipped).
  More than one delegation object is ambiguous and the reply is rejected; the
  parser does not guess.
* **Assignments.** Only `assignments[].session`, `assignments[].prompt`,
  `done` and `report` are read. Other fields are ignored and listed as
  warnings; they are never acted on.
* **Sessions.** A session is matched by id, or by name ignoring case, among
  the project's enabled researchers only. An assignment to anything else,
  the coordinator included, is dropped with a warning.
* **Prompts.** Control characters are removed; otherwise the text is kept as
  is. A prompt over the limit (20 000 characters) is dropped with a warning,
  never truncated.
* **Limits.** Duplicates are dropped. At most 3 assignments per session and
  10 per round. Replies over 1 MB and reports over 200 000 characters are
  rejected.
* **Finishing.** `done: true` needs a report and no new assignments. A
  `done: false` reply with no usable assignments is rejected, along with the
  warnings that explain why.

## 10. Phase 6.3: adapters and dispatch

Files:

* `src/research/adapters/ApiAdapter.ts`: official OpenAI-compatible chat API.
* `src/research/adapters/ManualAdapter.ts`: manual relay, and checks on
  pasted answers.
* `src/research/adapters/SessionGate.ts`: request pacing.
* `src/research/prompts.ts`: the researcher system prompt, and the replay of
  earlier exchanges with the same session (API calls are stateless).
* `src/research/AssignmentDispatcher.ts`: sends assignments and records the
  outcome.
* The background worker creates the dispatcher and runs `recover()` at
  startup.

Why a separate API adapter? The agent's provider (M2) retries timeouts and
dropped connections automatically. For research prompts that would break the
rule against blindly re-sending a prompt whose first result is unknown. The
adapter reuses the provider's error-message parsing but has its own retry
policy.

How API results are classified:

| What happened | Outcome | Retried automatically? |
|---|---|---|
| `finish_reason: stop` with text | `completed` (with citations from `citations` / `search_results`, and usage) | — |
| `length`, `content_filter`, empty text, missing or unknown finish reason | `incomplete` (text kept, never treated as complete) | no |
| 429 or 503 (the server did not process it) | wait (`retry-after`, capped at 30 s), then `failed` (retryable) | up to 2 times |
| 401 or 403; 402 or a quota/billing error | `needs_user` | no |
| Timeout, dropped connection, cancel while waiting, 502/504, unreadable reply | `uncertain` | **never** |
| 400/413/422 saying the request is too long for the model's context (#6) | `context_overflow` → assignment `needs_user` with an explicit `overflow` | no |
| Cancelled before the request left | `failed` (not sent) | no |
| 404, other 4xx, 500 | `failed` | no |

The dispatcher's rules:

* **Write-ahead.** The assignment is saved as `sending`, with its attempt
  counted, *before* the request leaves. The answer and the assignment are
  then saved together in one transaction.
* **After a restart.** An assignment still in `sending` becomes `uncertain`,
  with a message explaining why.
* **Re-sending.** An `uncertain` assignment is sent again only with
  `confirmDuplicate`. `failed`, `incomplete` and `needs_user` assignments can
  be re-sent on request. Every attempt reuses the assignment's idempotency
  key, so attempts can be traced.
* **Pasting an answer.** The user can paste an answer for a pending,
  uncertain, failed, cut-off or waiting assignment. It is stored with
  `finishReason: 'manual'`, never cut, and refused above 2 million
  characters.
* **One attempt at a time.** While an assignment is being sent, a second send,
  a paste or a skip is refused. `cancel()` stops waiting, and the result is
  recorded as `uncertain`.
* **Pacing.** One request at a time per session, at least 1 s between
  requests to the same session, and at most 3 simultaneous requests overall.
* **Manual sessions.** Nothing is sent. The assignment waits (`needs_user`)
  for the user to relay it through the configured conversation URL.

## 11. Phase 6.4: research rounds

Files:

* `src/research/ResearchOrchestrator.ts`: drives a project from start to
  report.
* `src/research/prompts.ts`: the coordinator's system prompt, opening,
  hand-off and correction prompts.
* `src/background/researchRoutes.ts`: start, stop, approve, retry
  coordinator, and per-assignment re-send, paste, skip and cancel.
* Background events: `{type: 'research', project}`.
* The mock model server (`tests/e2e/server.mjs`) plays the coordinator and a
  researcher.

**Coordinator turns are assignments.** Each message to the coordinator is an
assignment with `kind: 'coordinate'`. So it gets the same handling as
researcher calls:

* "sending" is saved before the request leaves;
* a send interrupted by a restart becomes uncertain;
* it is never re-sent blindly;
* a manual coordinator works the same way: the user pastes its reply.

The coordinator conversation is replayed turn by turn, just like a
researcher's.

**A run is one coordinator turn.** Run *n* (round *n*) holds the coordinator's
reply, its delegation, and the research assignments it produced. Once every
assignment in run *n* is completed or skipped, the answers are handed back
in run *n + 1*'s coordinator turn. After the last research round
(`maxRounds`), the next run is marked `final`: its reply must be
`done: true` with a report, and anything else counts as an unusable reply.

**`advance()` is idempotent.** It reads the stored state and takes the next
step. It runs after every assignment change, after user actions, and for
every running project after a restart. Steps are serialised per project, and
sending happens outside the lock.

How each situation is handled:

| Situation | What happens |
|---|---|
| Coordinator reply unusable (no JSON, unknown researchers only, a final run with assignments) | One automatic correction prompt that names the error. After that, the project waits for the user (`researchCoordinatorRetry`, or stop). |
| Delegation accepted, `autoDispatch` off (the default) | The run waits for approval. The user can skip assignments or reword their prompts (same limits as the parser). Nothing is sent before approval. |
| A research answer is uncertain, failed, cut off or needs the user | No hand-off. The project waits for the user, who can re-send (uncertain needs confirmation), paste the answer, or skip. |
| All answers in (or skipped) | Hand-off: each answer in its own `<untrusted_research_response>` block. Any closing tag inside an answer is escaped, so an answer cannot end its own block early. Skipped requests are listed as skipped, and citations are listed with their answer. |
| `done: true` with a report | A `report` artifact is saved and the project is completed. Since 6.6 the artifact is the full report (§14), with the coordinator's Markdown as its summary. |
| Stop | In-flight requests are cancelled and recorded as uncertain. The current run is stopped and nothing more is sent. The coordinator's turn cannot be skipped; stop the project instead. |
| Worker restart | Assignments still in "sending" become uncertain, and every running project is advanced from its stored state. Pending assignments (never sent) are sent; nothing uncertain is re-sent. |

A project can be deleted only when it is not running and not waiting for the
user, so stop it first.

## 12. Phase 6.5: pause, budget and usage

Files:

* `src/research/usage.ts`: the usage tally and budget checks.
* `src/research/ResearchOrchestrator.ts`: `pause`, `resume`, `setBudget`,
  `remove` and `view`, and a budget check before every send.
* `src/research/AssignmentDispatcher.ts`: a `mayStart` check, made in the
  gate slot.
* Routes: `researchProjectPause`, `researchProjectResume` and
  `researchProjectSetBudget`. `researchProjectGet` now returns usage, and
  `researchProjectDelete` goes through the orchestrator.

**Pause** sends nothing new until resume. Requests already on their way are
left to finish and their answers are recorded; cancelling them would only
make their outcome uncertain. While paused:

* answers can be pasted and assignments skipped, because neither sends
  anything;
* re-sending and approving a round are refused.

**Write-ahead now happens inside the per-session gate slot.** A request
waiting in the queue is checked again just before it leaves: if the project
was paused or stopped, or the request was cancelled, it stays `pending` with
no attempt counted. Before this change, a request queued behind another one
to the same session would still go out after a pause. A stop also leaves
queued requests unsent, rather than recording them as uncertain.

**Usage** is computed from stored records:

* **Requests:** the sum of attempts. This includes uncertain attempts, which
  may have been billed.
* **Tokens:** the prompt and completion tokens the platforms reported, per
  session and in total.
* **Unreported:** the number of answers without usage figures (manual relays,
  and platforms that do not report them).

**Budget:** every project has `{maxRequests?, maxTokens?}`.

* New projects default to **60 API requests** and no token cap. Projects
  created before this phase get the same default.
* The budget is checked before each automatic API send. Requests started in
  the same step are counted, so a round cannot overshoot.
* When the budget blocks a send, the project waits for the user
  (`blockedReason` says why). Raising the budget lets it continue.
* Manual relays cost nothing and are never blocked.
* A re-send the user asks for explicitly is not blocked, but it is counted.
* The token cap can only count reported usage.

**Delete** is refused while the project is running or waiting for the user
(stop or pause it first), and while any of its requests is still in flight,
so a late answer cannot be written into a deleted project.

## 13. Phase 6.7: the Research page

Files: `src/ui/pages/ResearchPage.tsx` and `src/ui/components/research/`
(`ProjectForm`, `ProjectView`, `ApprovalPanel`, `AssignmentCard`, `labels`).
The **Research** tab sits between Data and Browser, and shows a dot when a
project needs you. The page reloads on every `research` background event.

* **New project.** Title, question, coordinator, researchers (all enabled ones
  are ticked by default), rounds, request and token budget, and "Send each
  round without asking" (off by default). Before starting, the form lists
  every API host the question and answers will go to, and the sessions you
  relay yourself.
* **Project view.**
  * Status, and the controls that apply: Start, Pause/Resume, Stop (with a
    confirmation), Delete.
  * Requests and tokens against the budget, with Change budget.
  * The reason when the budget blocks the project, and "Ask again" when the
    coordinator's reply could not be used.
  * The report, with Copy and Download .md.
  * Every round, newest first, and usage per session.
* **Approval.** Each proposed request has a send/skip checkbox and an editable
  prompt. Parts of the coordinator's reply that were not used are listed.
  Nothing is sent before "Approve & send".
* **Assignment cards.** The prompt (a coordinator message is collapsed), the
  full answer (scrollable, never shortened), how it finished, its tokens, and
  its sources. Source links open only when clicked, with
  `rel="noopener noreferrer"`. The actions follow the assignment's state:
  * **Open conversation:** the configured conversation URL.
  * **Copy prompt:** for manual relay, from `researchAssignmentRelayText`.
    The first message to a session includes its instructions, because a web
    chat has no system prompt; later ones are the request only, unless the
    chat has not seen some earlier exchanges (#23): then those exchanges are
    included in full, oldest first, ahead of the request (and the
    instructions too if the chat has seen nothing of the project). See
    [RESEARCH-ARCHITECTURE.md](RESEARCH-ARCHITECTURE.md#coordinator-context-across-rounds-23).
  * **Paste answer.**
  * **Send again:** for an unknown result, a confirmation warns that the
    request may be answered and billed twice.
  * **Skip:** researcher requests only.
  * **Stop waiting:** while an answer is awaited.

Researcher and coordinator text in assignment cards is shown as plain text.
React escapes it, and no HTML from a model is rendered. The report is shown
through the safe Markdown renderer described in §14.

## 14. Phase 6.6: the report

Files: `src/research/report.ts`, `src/ui/components/Markdown.tsx`.

When the coordinator says it is done, the orchestrator saves the run, then
builds the report from the stored project (`buildReport`). The report is
Markdown with these parts:

1. **Title and question.** The question is quoted.
2. **Facts:** coordinator, researchers, research rounds used out of the
   maximum, status, and generation time.
3. **Summary.** The coordinator's report, quoted and attributed. If there is
   none yet, the report says so and gives the project's status.
4. **Sources.** A numbered list made of two parts: citations returned by the
   platforms, marked "returned by", and http(s) links mentioned in research
   answers, marked "mentioned by". Each source names the sessions that gave it.
   Links in coordinator replies are not counted. URLs with a user name or
   password, and non-http(s) URLs, are dropped. Sources are listed, not
   checked: the report doesn't claim that a page exists or supports a claim.
5. **Research log.** For each round and each request: the session, the
   request (quoted), and the answer (quoted). An answer that was cut off,
   filtered or pasted by the user is labelled. A request with no answer gets a
   note: skipped, not sent, unknown result, failed, and so on.
6. **Notes.** Parts of the coordinator's replies that were not used, the
   requests and reported tokens, and a reminder that the text was written by
   AI models and should be checked against the sources.

**All model text is quoted.** Every line of a model's answer is put in a
blockquote. So a heading, rule or list inside an answer stays inside its
quote: the report's own sections are the only top-level headings, and a test
checks that. Nothing is shortened; a 250,000-character answer appears whole.

**Research log on demand.** `researchReportBuild {projectId}` builds the same
document for any project, at any time, from what is stored. The project view
offers "Download research log" once any researcher has answered, so a stopped
or failed project can still be exported.

**Showing the report.** The Report card shows the formatted report by
default, with a "Plain text" toggle, Copy and Download .md. The Markdown
renderer:

* builds React elements only. It never uses `dangerouslySetInnerHTML`, and
  HTML in the text is shown as text;
* supports headings (shifted down one level under the card), paragraphs,
  bullet and numbered lists, blockquotes (nested at most four deep; deeper
  levels are shown as text), code blocks, inline code, bold, italic, links
  and bare URLs;
* renders no images: `![…](…)` stays text;
* allows only http(s) links without a user name or password; any other link
  is shown as its text. Links open in a new tab with
  `rel="noopener noreferrer"`, and a link whose text differs from its address
  shows the real host next to it, so `[docs](https://other.example)` reads
  "docs (other.example)".

Tests: 4 report tests and 4 renderer tests (`research-report.test.tsx`); the
orchestrator and both end-to-end tests check the assembled report, the
Plain text toggle and the research log download.


## 15. Phase 6.8: publishing to Google Drive

Files: `src/integrations/google-drive/DriveClient.ts`,
`src/research/ReportPublisher.ts`, `src/ui/components/research/PublishPanel.tsx`.
Routes: `researchPublishPrepare`, `researchPublishConfirm`,
`researchPublishCheck`.

**Decision: `drive.file` scope, no Picker.** The `drive.file` scope lets the
extension create files and see only the files it created. Choosing an
existing folder would need the Google Picker, which loads remote script and
needs an API key; the extension's content security policy forbids remote
script. So the destinations are **My Drive** or a folder the extension
creates, **My Drive › Browser Agent research** (the default). The folder is
found again by a hidden app property, so it is created once. The user can
move the file anywhere afterwards.

**Flow.**

1. **Publish to Google Drive…** asks Chrome for the identity permission and
   Google API access (inside the click), then `prepare`: sign-in with the
   `drive.file` scope if needed, then the signed-in account from Drive's
   `about` endpoint. Nothing is uploaded. If Google doesn't name the account,
   publication stops.
2. The confirmation shows the **account** (name and email), the **file
   name**, the **folder**, the **format** and the **size**. It also says how
   many times the report was published before, since publishing again makes
   another copy. The format is a Markdown file or, only if Drive's
   `importFormats` says it can, a Google Doc converted by Google.
3. **Publish** calls `confirm`, which refuses if:
   * the confirmation is used twice or is older than 10 minutes;
   * the report changed since the preview (SHA-256 of the Markdown);
   * the signed-in account is no longer the one shown;
   * a Google Doc was chosen and conversion is no longer offered;
   * an earlier upload of this report has an unknown result.
4. The publication is written first with state `sending` (write-ahead). Then
   the folder is found or created, and the file is uploaded in **one**
   multipart request carrying a random key as an app property.
5. **Verification.** A created file is read back by id; the record notes
   whether that worked. The "Open in Google Drive" link is used only if it
   points to drive.google.com or docs.google.com; otherwise the standard file
   address is used.

**Unknown results.** Uploads are never retried, and nothing is re-uploaded
automatically. A timeout, a lost connection, a 5xx reply or an unreadable
reply sets the publication to **Result unknown**. Publishing is then disabled
for that report until **Check Google Drive** searches for the upload's key:

* **found:** Published (verified);
* **not found:** Not published, with "you can publish again".

The check must use the same account. After a restart, an upload still
`sending` becomes unknown. Folder creation is the same: an unclear reply is
followed by one search, and if the folder isn't found the file is not
uploaded.

**Audit.** Each upload and each check adds an audit entry (`publish`,
initiated by the user, risk `sensitive`). It records the outcome,
verification, the account, folder and file name, and the format, size and
ids. The report text is not recorded.

**Limits.**

* Multipart uploads are limited to 5 MB. Since #7, a report too large for
  one file is split into linked parts (§17); a report that cannot be split
  is refused before sign-in, with a pointer to the Markdown download.
* The OAuth client's consent screen must include the `drive.file` scope, and
  the Drive API must be enabled.
* Chromium may resend a request by itself when a reused connection closes
  before any reply byte arrives. That is outside the extension's control. The
  upload key makes such a duplicate findable in Drive, and the mock server
  simulates a reply cut off midway instead.

**Tests.**

* 6 Drive client tests: the multipart body, writes never repeated, 401
  renewal, read retries, query escaping.
* 8 publisher tests: preview without upload, single-use confirmation,
  changed report, switched account, size limit, unknown result then check
  (found and not found), folder failure, recovery.
* The Research page end-to-end test publishes to the mock Drive. It checks
  that nothing is uploaded before the confirmation, then the folder and file,
  a lost reply leading to Result unknown and a check, no duplicate file, and
  the audit entries.

## 16. M6-HARDEN (#6): timeouts, context budget and restart reconciliation

Three limits, kept separate and typed in
[`src/research/limits.ts`](../src/research/limits.ts):

| Limit | Where | Range | When it is reached |
|---|---|---|---|
| Request timeout | `SessionApiConfig.timeoutMs`, per session (Settings → Research sessions → *Request timeout (s)*) | 5–600 s, default 120 s | That attempt becomes `uncertain` with `uncertainCause: 'timeout'`. Never re-sent automatically. |
| Round deadline | `ResearchProject.roundDeadlineMs`, per project (New project → *Round deadline (min)*; changed or cleared later from the project's *Change deadline*), optional | 1 min – 7 days | Counted from `ResearchRun.collectingAt` (when the round was approved, or auto-dispatched), time paused excluded. Requests still in flight are cancelled once and become `uncertain` with `uncertainCause: 'round_deadline'`; pending requests are not sent automatically; `ResearchRun.deadlinePassedAt` is set and the project waits for the user (`blockedReason`). Requests the user sends again afterwards are not cancelled. |
| Context budget | `SessionApiConfig.contextBudgetChars`, per session (*Context budget (characters)*), optional | 1,000 – 50,000,000 | Measured over the whole request, replayed conversation included. Over budget: nothing is sent (no attempt counted) and the assignment becomes `needs_user` with `overflow: { source: 'budget', measuredChars, budgetChars, messages, at }`. |
| Token budget (#133) | `SessionApiConfig.contextBudgetTokens`, per session (*Context budget (tokens, estimated)*), optional; refused for the `custom` platform | 500 – 20,000,000 | Estimated locally over the whole request (see below). Enforced alongside the character budget when both are set. Over budget: as above, with `measuredTokens`, `budgetTokens` and `tokenEstimator` added to `overflow`. |

**Token estimates (#133).** [`src/research/tokens.ts`](../src/research/tokens.ts)
gives each configured platform a deterministic, local estimator; no
tokenizer is downloaded or bundled. Each is a conservative
characters-per-token heuristic, set below the family's typical English
average so that it over-counts (blocks a little early) rather than
under-counts:

| Platform | Family | ASCII characters per token | Other code points | Framing |
|---|---|---|---|---|
| `chatgpt` | `openai` | 3 | 1 token each | 4 per message + 3 per request |
| `gemini` | `gemini` | 3 | 1 token each | 4 per message + 3 per request |
| `perplexity` | `perplexity` | 3 | 1 token each | 4 per message + 3 per request |
| `grok` | `grok` | 3 | 1 token each | 4 per message + 3 per request |
| `deepseek` | `deepseek` | 2.5 | 1 token each | 4 per message + 3 per request |
| `custom` | none | — | — | — |

A message counts `ceil(asciiChars / ratio)` plus one token per other code
point (accented letters, CJK, emoji). `custom` has no known tokenizer, so its
budget stays in characters: the registry refuses a token budget for it (also
when a session's platform is changed to `custom`), and a token budget found on
such a record anyway is refused at dispatch with `tokenEstimator: 'none'`
rather than sent unmeasured. The estimate is not the provider's own count;
provider "context too long" refusals are still recognised as below.

**Context overflow is explicit, never a silent cut.** Besides the local
budget, an API refusal that says the request is too long for the model's
context (`context_length_exceeded`, "maximum context length", "prompt is too
long", …; only on 400/413/422) is the outcome `context_overflow`, stored as
`overflow.source: 'provider'`. In both cases the prompt and earlier answers
stay exactly as they were. The user raises the budget, pastes an answer,
skips, or uses a model with a larger context.

**The full original reply is kept locally.** When a provider reply is not a
usable answer (an error, an overflow refusal, a non-JSON or empty body), the
whole body (secrets scrubbed) is kept on the assignment as `providerReply`
and shown in the assignment card. The user-facing error stays a short
summary. Answers themselves were already stored in full.

**Uncertain work is labelled and reconciled, never blindly re-sent.** Every
`uncertain` assignment carries an `uncertainCause`: `timeout`, `cancelled`,
`round_deadline`, `connection`, `gateway`, `unreadable`, `restart` or
`unexpected`. After a worker restart, `AssignmentDispatcher.recover()` marks
interrupted sends `uncertain` (`restart`), and `ResearchOrchestrator.recover()`
advances each driven project from its stored state and the clock: a round
whose deadline passed while the worker was stopped is blocked; one still
within its deadline re-arms its wake-up for the time left.

**Paused time does not count (follow-up).** Pausing a project while a round
collects stores `ResearchRun.pausedAt` and disarms the wake-up; resuming adds
the pause to `ResearchRun.pausedMs`. `roundDeadlineRemaining` excludes both,
so the time left is frozen while paused, also across a restart. A pause
before the round is approved changes nothing (the deadline has not started).

**Changing the deadline (follow-up).** Route
`researchProjectSetRoundDeadline { id, roundDeadlineMs: number | null }`
(`ResearchOrchestrator.setRoundDeadline`; `null` clears it), shown as
*Round deadline … Change deadline* on the project. Same 1 min – 7 days
validation; refused on completed, stopped or failed projects. It applies to
the current round too, counted from its approval. Extending or clearing a
deadline that had passed clears `deadlinePassedAt`: requests it cancelled stay
`uncertain` for the user, approved requests not yet sent go out. Shortening it
below the time already spent ends the round's wait at once, as at expiry.

**Wake-up that survives the worker stopping (follow-up).**
[`src/research/deadlineAlarms.ts`](../src/research/deadlineAlarms.ts)
`deadlineScheduler` arms both a `setTimeout` and a one-shot `chrome.alarms`
alarm `bia-research-deadline:<projectId>`; whichever fires first wakes the
project (`ResearchOrchestrator.wake`), after research recovery has run. The
step is idempotent and the deadline is judged from the clock, so a second or
late alarm (Chrome may deliver up to ~30 s late) is harmless. Clearing,
pausing, stopping or settling the round clears both. Without `chrome.alarms`
(unit tests) only `setTimeout` is used.

Tests (synthetic fixtures, fake clock and fake timers):
`tests/unit/research-limits.test.ts` (policy, settings, request timeout to
the millisecond, cancel, provider overflow, full reply kept and scrubbed) and
`tests/integration/research-limits.test.ts` (budget overflow not sent and
not shortened, provider overflow, round deadline to the millisecond, no
cancel of a user re-send, restart past and before the deadline).

Follow-up tests: `tests/unit/research-deadline-alarms.test.ts` (paused-time
arithmetic, alarm naming, alarm plus timeout armed and cleared together, an
alarm outliving the worker's timeouts, fallback without `chrome.alarms`);
`tests/integration/research-limits.test.ts` (paused time excluded to the
millisecond, pause before approval, change/extend/clear/refuse, shortening
below elapsed time, alarm wake-up after a restart); and
`tests/e2e/research.spec.ts` (Change deadline in the real extension, with
the `chrome.alarms` alarm moved and then removed).

Token budget tests (#133): `tests/unit/research-tokens.test.ts` (estimator
arithmetic, validation, the n-1 / n / n+1 boundary for every platform with an
estimator and the character fallback for `custom`, both budgets together) and
`tests/integration/research-token-budget.test.ts` (the dispatcher sends at
n-1 and n estimated tokens and sends nothing at n+1, per platform; `custom` at
the character boundary).

Not done yet: token estimates are heuristics, not certified against each
provider's real tokenizer or usage counts (#5); the context budget is not
applied to manual relays (the platform's own chat holds the context
there); no automatic summarising (only ever with a visible notice, if
added); provider overflow formats are not certified against real services
(#5).

## 17. Hardening (#7): source provenance, project search and archive

**Module paths and contracts.**

* `src/research/sources.ts`: the source URL policy (`checkSourceUrl`,
  `isPrivateHost`), evidence derivation (`deriveEvidence`), stable IDs
  (`sourceEvidenceId`), effective state (`sourceState`, `groupSources`).
* `src/research/types.ts`: `SourceEvidence`, `SourceVerification`,
  `SourceRejection`; optional `ResearchResponse.sources`,
  `ResearchResponse.rejectedSources` and `ResearchProject.archivedAt`
  (additive; older records stay valid and need no migration).
* `src/research/ResearchProjects.ts`: `search`, `archive`, `unarchive`,
  `sources`, `verifySource`.
* `src/research/sourceCheck.ts` (pure: quotes next to a link, matching,
  sites, verdict rules) and `src/research/SourceVerifier.ts` (approved
  fetching: `SourceVerifier`, `BrowserSourceReader`, `chromePageStatus`);
  `ResearchProjects.sourceCheckCandidates` and `recordSourceCheck`.
* Routes `researchProjectsSearch`, `researchProjectArchive`,
  `researchSourcesList`, `researchSourceVerify`, `researchSourcesCheck`,
  `researchSourcesCheckStatus`, `researchSourcesCheckCancel`; UI `SourcesPanel`, the
  search box and "Show archived" on the Research page, and Archive/Unarchive
  on finished projects.

**Source URL policy.** Every platform citation and every link in a
completed research answer is checked before it is stored or shown:

* only `http:` and `https:`; no user name or password in the URL;
* no loopback, private-network, CGNAT, link-local, multicast or
  local-only hosts (`localhost`, single-label names, `.local`, `.internal`,
  `.lan`, `.corp`, `.home.arpa`…, IPv4 in any notation the URL parser
  normalises, IPv6 `::1`, `fc00::/7`, `fe80::/10`, IPv4-mapped). A
  `ResearchProjects` option (`sourcePolicy.allowPrivateHosts`) allows them;
  the extension does not set it. `sourcePolicy.allowOrigins` accepts exact
  origins; only the e2e build sets it, to the local fixture server
  (`http://127.0.0.1:4173`), so fixture pages can be cited and checked in
  tests. Production builds pass no exception;
* at most 2,048 characters.

The canonical URL drops the fragment and click-tracking parameters
(`utm_*`, `fbclid`, `gclid`…), and lower-cases the host. Refused links are
counted by reason on the answer (`rejectedSources`) but never stored, linked
or opened. The answer text itself is never changed. The report's source list
applies the same policy.

**Evidence record.** The first time a project's sources are read, each
completed research answer gets `sources`: one `SourceEvidence` per canonical
URL with

* `evidenceId`: `src-` + 16 hex, stable per project and canonical URL (a
  non-cryptographic hash; an identifier, not a security boundary);
* `canonicalUrl`, `fromPlatform` (citation vs. mentioned in text);
* `retrievedAt`: when the answer carrying it was received;
* `fingerprint`: SHA-256 of canonical URL, answer ID and the SHA-256 of the
  answer text;
* `verification`: `unverified` until the user decides.

Evidence is written once per answer; answers are otherwise never rewritten.
Coordinator turns, cut-off and failed answers are not evidence.

**Verification and staleness.** Nothing is fetched unless the user asks for
a check and approves it (below). A source is `verified` or `disputed` when
the user says so (Mark checked / Dispute / Clear on the Sources card) or when
an approved automatic check decided it (`by: 'auto'`, shown as "Checked
(auto)" / "Disputed (auto)"). The verdict stores the time and the source's aggregate
fingerprint (SHA-256 over the sorted per-answer fingerprints). The effective
state is **stale** ("Check again") when:

* the verdict is older than 30 days (`SOURCE_MAX_AGE_MS`, configurable), or
* a newer answer cites the source after the verdict, or
* the aggregate fingerprint no longer matches the one the verdict was made
  against.

**Checking sources by fetching them (owner decision 2026-12-19: with
approval).** "Verify sources" on the Sources card:

1. Takes the project's sources the user has not judged (a `verified` or
   `disputed` verdict without `by: 'auto'`, including verdicts stored before
   this change, is the user's and is skipped, never opened). Each URL is
   re-checked with the source URL policy and the user's site policy
   (blocklist / allowlist); at most 20 sources per run (`maxSources`), the
   rest are listed as over the limit.
2. Raises **one** approval (the normal approval bar) listing every distinct
   site (`Site: host`). Reject, expiry (5 minutes) or Cancel check skip the
   run: nothing is opened.
3. After approval, opens each URL in an inactive tab that never becomes the
   agent's working tab, waits for it to load (20 s per page), refuses to read
   a page that redirected to another site (other than `www.`) or to an
   address the URL policy refuses, reads the HTTP status (Navigation Timing
   `responseStatus`) and the page text with the existing `extractText`
   extractor, then closes the tab. Read only: nothing is clicked, typed or
   submitted. Cancel closes the open tab and stops the run.
4. Page text is untrusted: it goes through `sanitizeUntrusted`, is only
   compared, and is never sent to a model. The claim compared is what the
   citing answer quotes in the paragraph carrying the link ("…", “…”, «…» or
   `>` lines, at least 12 characters, up to 5 per source). Matching
   normalises case, Unicode (NFKC), punctuation and whitespace; an exact
   normalised match, or a window of the page's words holding at least 85% of
   the quote's words (`matchThreshold`), counts as found.
5. Verdicts: HTTP status ≥ 400 or a browser error page → `disputed` (page
   missing); every quote found → `verified`, storing `fetchedAt` and the
   matching (normalised) page text as `evidence`; any quote not found →
   `disputed` with the missing quote as the note. A reachable page with
   nothing quoted next to the link, a timeout, no site access or a refused
   redirect give **no** verdict. A verdict the user gives while a check runs
   wins: the automatic one is not written (checked under the same lock).

Runs live in the service worker's memory: the card polls their progress;
if the worker stops, the run ends and verdicts already written stay. The
extension needs site access to read a page (the optional `<all_urls>` host
permission); without it the source is reported as "no site access" with no
verdict.

The report's source lines carry the evidence ID and state:
`1. <url> — returned by Gemini · src-… · unverified`.

**Search and archive.** Search matches every word of the query against the
title, question and session names (case-insensitive, newest first, at most
200 characters). Only completed, stopped or failed projects can be archived,
so the orchestrator never writes an archived project. Archiving sets
`archivedAt` and hides the project from the default list and search unless
"Show archived" is on. It deletes nothing: runs, assignments, answers,
evidence, reports and publications stay as they were and remain readable,
downloadable and publishable. Delete remains a separate, confirmed action.

**Failed publication.** A refused or failed upload (Drive error, sign-in
failure, folder failure) is recorded as a `failed` publication and the
report draft is kept byte-for-byte; it can be published again.

**Oversize reports: linked parts (owner decision 2026-12-19).** Files:
`src/research/reportParts.ts` (pure splitter, navigation, part gate and
reconciliation), `src/research/ReportPublisher.ts` (`publishSplit`, `retry`,
`runSplit`, `putPart`), `DriveClient.generateIds`, route
`researchPublishRetry`, and the parts list and Retry button in
`PublishPanel`.

* *When.* A report is split when it does not fit one file:
  `DEFAULT_PART_LIMIT` is 5 MB (UTF-8 bytes) and 1,000,000 characters (code
  points; Google Docs hold about 1.02 million), each with a 10 % margin.
  The limit is a `ReportPublisher` option (`partLimit`, validated: at most
  5 MB, margin 0–0.5). Smaller reports publish as one file, as before.
* *Splitter.* `splitReport(markdown, title, limit)` is deterministic. It
  packs whole sections (a heading and what follows it) greedily; a section
  larger than a part is cut between blocks (blank lines), then between
  lines, and an over-long line between words. A Markdown link, autolink or
  bare URL is one word, so a citation is never cut; cuts fall only after
  whitespace, so no code point or grapheme cluster is broken. Table rows and
  code lines are never cut: a table that continues repeats its header and
  separator rows, a code block that continues is closed and reopened with
  its fence. Quoted answers (`> …`) are handled the same way. The room the
  navigation needs is reserved first (worst case: part 19 of 20, 64-character
  ids). Without continued tables or code blocks, the parts joined are the
  report byte-for-byte. A report needing more than 20 parts, or containing
  one word larger than a part, is refused before sign-in ("cannot be split
  into parts (…). Download it as Markdown instead.").
* *Preview.* The confirmation shows the number of parts, the first and last
  part names and the index name. Nothing is uploaded before Publish.
* *Files.* `<title> — Part i of N` (plus `.md` for Markdown) and
  `<title> — Index`, in the chosen folder and format. Each part starts and
  ends with links to the index and the previous and next part; the index
  lists every part with the heading it starts at.
* *Reserved ids and write-ahead.* On Publish, N + 1 file ids are reserved
  from Drive (`files/generateIds`, a read that creates nothing), so every
  link is known before upload. The whole ledger (`ReportPublication.split`:
  series key, reserved ids, per-file keys, file names, URLs, sizes and
  SHA-256 of each exact text) is stored before the first upload. Each file
  is created with its reserved id in one request, never repeated in the
  same attempt; a second create of the same id is refused by Drive, so a
  part can never exist twice.
* *Per-part delivery gate.* After each upload (whatever Drive answered) the
  reserved id is read back. The part passes only if it is that file and
  carries its own key, the report's identity (project, report, round,
  coordinator assignment, as in #22) and this series, part number and part
  count (`checkPartFile`). Parts go in order and stop at the first that
  does not pass; the index is written only after every part passed.
* *Reconciliation.* With every file verified, each file's key is searched
  in Drive (`reconcileParts`): each must be found exactly once and be the
  recorded file, and the ledger must number the parts 1..N with distinct
  keys and ids. A duplicate, a missing file or another file holding a key
  blocks delivery; nothing is deleted.
* *Nothing is delivered unless all pass.* Only then is the publication
  `published`, linking to the index. Otherwise it is `incomplete` (some
  files are or may be in Drive) or `failed` (none are), with no link; the
  message names the part that failed and lists the files already in Drive,
  which stay recorded for Retry or for removal by the user. Nothing is
  deleted automatically.
* *Idempotent Retry.* `retry` (button "Retry", route `researchPublishRetry`)
  needs the same account, the report unchanged (SHA-256) and still current,
  and a re-split that gives the same texts (each SHA-256 must match the
  ledger). Each unfinished file is first read back by its reserved id: a
  file already in Drive is checked by the gate and adopted, never uploaded
  again; only a file that is not there is uploaded, with the same id, key
  and text. A part whose read-back failed stays "result unknown" and is
  checked first next time. After a restart, a split upload in progress
  becomes `uncertain`, which blocks a new publication until Retry resolves
  it. "Check Google Drive" is refused for split uploads (Retry does it).
* *Audit.* Each upload and retry is one `publish` audit entry with the part
  count, parts verified, the file ids made so far and the attempt number;
  no report text.
* *Not the research-loop gate.* `src/research/loop/deliveryGate.ts` and
  `registerReconciliation.ts` are typed to research-loop assignments
  (Perplexity/Gemini rosters, delivery receipts, a Sheets register keyed by
  research id and agent); a published report has none of these, so they are
  not called. The part gate and the ledger reconciliation apply the same
  rules (bound to the exact file and identity, unique file, no duplicates,
  ledger matches Drive, unreadable is a block, never a pass).
* *Limits.* Creating a converted Google Doc with a reserved id is not yet
  certified against the real service (#5); the mock and the client follow
  the Drive v3 documentation. A reserved id that Drive ignores is detected
  (the created file is reported for removal and the part fails). The parent
  folder of a part is not read back (`getFile` does not return parents).

**Tests (source checks).** `tests/unit/research-source-check.test.ts`
(quotes next to a link, matching and threshold, verdict rules, manual
verdicts, sites, the test-only origin exception) and
`tests/integration/research-source-verifier.test.ts` (mock tabs: one
approval listing distinct sites, reject opens nothing, background tabs opened
inactive and always closed, verified/disputed/no verdict, user verdict kept
before and during a run, per-run limit, site policy, timeout, cancel while
pending and while reading, redirects to private addresses or other sites not
read, error pages, untrusted page text sanitised, routes).
`tests/e2e/research-source-check.spec.ts` drives the real extension: a
pasted answer cites fixture pages on the local test server; Reject opens no
tab; Approve reads them and the badges show "Checked (auto)" (quote found),
"Disputed (auto)" (quote not found; HTTP 404) and the user's "Disputed"
unchanged; all tabs are closed afterwards.

**Tests.** `tests/unit/research-sources.test.ts` (URL policy, evidence,
staleness, report lines) and `tests/integration/research-sources.test.ts`
(search, archive keeping evidence, provenance storage, verdicts and stale
sources, private-host option, routes, failed publication retaining the draft,
UTF-8 size refusal of an unsplittable report).
`tests/unit/research-report-parts.test.ts` (section, block, line and word
boundaries; citations, table rows and code fences never cut; quoted answers;
UTF-8 bytes, code points and grapheme clusters; character limit; refusals;
navigation and index; part gate; ledger reconciliation),
`tests/integration/research-publish-split.test.ts` (preview, parts and
index with links, a refused part then Retry reusing the parts already made,
a lost reply adopted by reserved id, a lost upload re-sent under the same
id, an unreadable result kept unknown, a part failing the gate, a duplicate
blocking reconciliation, folder failure, changed report and switched
account refused, restart recovery, unsplittable refusal, `generateIds` in the
client) and `tests/unit/research-publish-panel.test.tsx` (parts list and
Retry). `tests/e2e/research-sources.spec.ts` drives the real
extension against the mock model API:
* a pasted answer with two public and two private-network links gives two
  sources and "Links left out: 2 pointed to a private or local network";
* Mark checked, Dispute and Clear each change the badge and the buttons;
* search matches title, question and session names (every word) and shows
  "No matching projects.";
* Archive hides the project from the default list and from search until
  "Show archived" is on, keeps its sources and verdicts, and is refused for
  a draft;
* Unarchive brings the project back with its verdicts.

**Not done here.** Source checks do not request site access themselves (a
page the extension cannot read gets no verdict), compare quoted text only (no
paraphrase or semantic matching), and are not re-run automatically when a
verdict goes stale. Real-service checks of platform citation formats and of
reserved-id Google Doc creation belong to #5.
