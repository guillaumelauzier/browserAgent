# Roadmap

Each milestone ends with: tests green, extension builds, docs updated,
outstanding issues listed here.

## Milestone 0 — Architecture ✅

* Repository assessed (empty), project initialised (Vite, React, TS strict,
  Vitest, Playwright).
* `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/DEVELOPMENT.md`.
* Interface definitions for later milestones (`src/agent`, `src/vision`,
  `src/workflows`, `src/integrations/google-sheets`).

## Milestone 1 — Working Chrome extension ✅

Delivered:

* Manifest V3 with minimum permissions (`sidePanel`, `tabs`, `scripting`,
  `storage`, `activeTab`; per-origin `optional_host_permissions`).
* Background service worker with a typed message router and event port.
* `BrowserController.executeAction()` facade with explicit timeouts, structured
  `ActionResult`s and post-action verification for every action.
* Tab management (list/open/close/switch), navigation (go/back/forward/reload
  with load-completion waits).
* DOM inspection: interactive-element snapshot with roles, accessible names,
  visibility and stable per-document refs; page text extraction.
* Element locator with scoring and explicit ambiguity refusal.
* Click, type (React/Vue-safe), key press, scroll, select, checkbox, wait-for.
* Page state observer (mutations, URL changes, focus) used for verification.
* Screenshot capture of the visible tab.
* Security baseline: domain allow/block rules, sensitive-action classification,
  approval queue, password-field typing block, audit log in IndexedDB.
* Side panel: manual control console, element inspector, timeline, approval
  bar, settings (mode, domain rules, privacy consent), permission grant flow.
* Unit, integration and Playwright end-to-end tests (real extension in Chromium).

Test status at the end of M1: 126 unit/integration tests and 13 Playwright
e2e tests pass. The e2e tests load the real extension into Chromium. Typecheck
and production build are clean.

Problems found and fixed through real-browser testing:

* `<button>` without `type` defaults to `submit`. Every plain button was
  wrongly flagged as "submits a form". Now this applies only inside a `<form>`.
* `chrome.tabs.goBack` skips entries for pages with no user activation (Chrome's
  history-manipulation intervention), so Back jumped to `about:blank`. Back and
  forward now use in-page `history.go(±1)`.
* Clicking a button moves focus to it, which counted as proof the click worked.
  Focus on the target now counts only for editable fields.
* Screenshots need `<all_urls>` or `activeTab`. "All sites" now requests
  `<all_urls>`.

Outstanding / known gaps (carried forward):

* ~~Main frame only. Iframes are listed as opaque in snapshots.~~ Frames are
  read and acted in since M4 phase 4.3 ([VISION.md](VISION.md) §5).
* Synthetic events only, with no CDP trusted-input fallback yet. They carry no
  user activation, so sites that require it (popups, some file and clipboard
  flows) will not respond.
* No agent yet: actions are issued manually from the panel (M2).
* Screenshots capture the visible viewport only, and need all-sites access or
  an icon click.
* Pending approvals live in memory. If the service worker is terminated
  mid-approval, the action is dropped (never executed). M2 persists task state.
* Sensitive-action detection is keyword- and structure-based (English labels).
  M2 adds model-assisted classification on top, never replacing the rules.
* The side panel tracks the active tab of its window. Explicit multi-tab
  targeting from the UI arrives with M5 orchestration.

## Milestone 2 — Agent intelligence ✅

Delivered:

* `ModelProvider` abstraction with an OpenAI-compatible implementation (tool
  calling, timeouts, cancellation, retries). Provider settings UI with presets,
  a key stored only on the device, connection test, and a host-permission
  request for the provider origin.
* Explicit consent gate: no task starts, and nothing is sent to a model, until
  "Send page text to my model provider" is on.
* `TaskInterpreter` (instruction → `TaskSpec`) and `TaskPlanner` (→ validated
  plan with subgoals, conditions, loops and questions for the user).
* `ActionSelector` with 13 browser tools and control tools (`remember`,
  `step_done`, `ask_user`, `give_up`, `evaluate_condition`), each validated.
* `ContextManager` with an untrusted-content boundary and size limits.
* `ResultVerifier` and `ErrorRecoveryManager`, both idempotency-aware.
* `ExecutionOrchestrator`: plan approval (assisted and supervised modes),
  pause, resume, stop, answering questions, checkpoints in IndexedDB,
  recovery after a service-worker restart with confirmation for uncertain
  actions, and decision and action budgets.
* Approvals: the M1 `ApprovalManager` gates every sensitive action the agent
  requests, in every mode. Stopping a task cancels its pending approvals.
* UI: Agent page (instruction, consent, plan review, live plan progress,
  activity log, questions, result summary), History page (tasks plus audit
  log), Settings (model provider, agent limits).

Test status at the end of M2:

* 167 unit and integration tests pass, 41 of them new. They cover tool parsing,
  plan validation, context rendering and injection containment, the verifier,
  recovery, the provider (with fake fetch), the provider store, and orchestrator
  scenarios with a scripted model: happy path, plan approval and rejection,
  questions, loops, conditions, budgets, model-error pause and resume, stop,
  restart recovery with and without an uncertain in-flight action, and a
  rejected injected action.
* 16 Playwright e2e tests pass, 3 of them new. They run the real extension
  against a mock OpenAI-compatible endpoint in `tests/e2e/server.mjs`: a full
  task through plan approval with a verified result; a page-induced "Delete
  account" click stopped at the approval gate, then the user is asked; and
  Stop during a model call.
* Typecheck and production build are clean.

Outstanding / known gaps:

* No streaming of model output. Decisions are short tool calls, so this was
  deprioritised.
* Rejecting a plan stops the task. There is no "re-plan with feedback" yet:
  the planner supports feedback, but the UI does not expose it.
* Answers to questions reach the model through the history. Long tasks can
  push an early answer out of the 14-entry window. Plan-level answers are kept
  as variables (`answer_<step>`).
* Not tested against real hosted models in CI (needs keys). The mock covers the
  protocol. Tool-calling quality varies by model, and small local models may
  stall and then hit the decision budget.
* Sensitive-action detection is still rule-based (English labels). No
  model-assisted classification was added; the rules remain the authority.
* The approval queue is still in memory. After a worker restart, the task is
  paused and the action never ran, or it is the in-flight action and handled
  as uncertain.
* Prompt-injection tests cover the context boundary (unit) and the approval
  gate (e2e). A larger adversarial page corpus is still to do.

## Milestone 3 — Google Sheets ✅

Delivered:

* Google sign-in with two strategies: `chrome.identity.getAuthToken` with a
  manifest client set at build time, or `launchWebAuthFlow` with a client ID
  entered in Settings. Scopes are incremental, and the token is held in
  session memory only. Disconnect revokes it.
* Sheets REST client: metadata, values and RAW `values:batchUpdate`, plus Drive
  listing. Timeouts, retries on 429/5xx, a token refresh on 401, and clear
  403/404 errors. Renamed worksheets are followed by ID.
* Local tables: CSV import (RFC 4180; `,` `;` and tab delimiters; BOM), storage
  in IndexedDB, and CSV export that guards against formula injection.
* Data tab: pick a source (paste a Sheets link, browse Drive, or import a CSV),
  worksheet picker, header-row detection, column → variable mapping
  (input/output/ignore), status, URL and duplicate columns, overwrite and
  reprocess options, row limit, preview counts.
* `TableJobRunner`: one plan for all rows (approved once), per-row tasks,
  manual review mode, LinkedIn rows always manual, read-back verification of
  writes, existing values kept, status column, duplicate detection, a pause
  after three consecutive failures, pause/resume/stop, and recovery after a
  worker restart that settles with the row task's real state.
* Every table write is audited (location and cell count, never values).
* Navigation now groups Control, Inspector and Timeline under **Browser**.

Test status at the end of M3:

* 207 unit and integration tests pass, 40 of them new. They cover CSV, A1
  notation, header detection, row selection and dedupe, output planning,
  Google auth (implicit-flow parsing and the CSRF state check, caching,
  incremental scopes, revoke), the Sheets client (with fake fetch), and job
  runs against a real orchestrator with a scripted model.
* 18 Playwright e2e tests pass, 2 of them new: CSV import, manual review,
  duplicate skipping and export; and a Google Sheets agent job against a mock
  Sheets API, from the Data tab through plan approval to verified writes.
* Typecheck and production build are clean. The production bundle contains no
  e2e mock code.

Outstanding / known gaps:

* The real Google OAuth flows are not covered by automated tests, which use a
  test token strategy against a mock API. Both strategies need a manual check
  with a real Google Cloud client.
* Web-flow tokens expire after about an hour. Silent renewal needs an active
  Google session; otherwise the job pauses with "Reconnect Google".
* Rows run one at a time, because the orchestrator runs one task at a time.
* ~~Column positions are fixed when a job starts. Inserting or moving columns
  during a job writes to the old positions.~~ Fixed in #14: before every
  table write (and before reading a row's inputs) the runner re-reads the
  header row and compares it with the job's column snapshot
  (`src/jobs/columns.ts`). An inserted, moved, renamed or removed column that
  the job uses pauses the job with nothing written (the blocked write is
  audited as `blocked`), records `columnDrift` with a suggested column per
  binding, and requires the user to confirm a mapping (`jobRemap`, the
  "Confirm columns" form on the job card) before Resume. An in-flight row is
  held and written after remapping; typed manual values are kept. Remaining
  limits: the check and the write are separate API calls, so a change in the
  window between them is not detected (Sheets has no conditional write);
  inserted or deleted *rows* are not detected; renames that only change case
  or whitespace are treated as the same column; each checked operation costs
  one extra header read.
* Reads are limited to 5 000 rows × 52 columns. All values are written as
  text (RAW).
* A job cannot be paused while it is planning (Stop works). Rejecting the plan
  stops the job.

## Milestone 4 — Visual intelligence ✅

Design: [VISION.md](VISION.md). Vision helps the agent choose; actions still
go through the DOM by ref.

* ✅ **4.1 Set-of-marks screenshots**: a `look_at_page` tool, offered only
  with screenshot consent and a vision-capable model. It captures the
  viewport (re-taken or refused if the page changes), blacks out sensitive
  fields and cross-origin frames, labels each element with its ref, and
  attaches the image to the next decision only, never storing it (the
  in-memory timeline drops the agent's raw capture). Tests: 7 unit, 8
  integration and 1 end-to-end test that checks the masked pixels of a real
  capture.
* ✅ **4.2 Point clicks**: a `click_at` tool, offered only in the decision
  that has a look attached, for targets without refs (canvas). Points in
  blacked-out areas are refused.
  * The page must still be the view in the screenshot (same document,
    scroll and size).
  * Every point click is approved by the user, in every mode, with a zoomed
    preview and a crosshair. It is blocked on sensitive fields.
  * It is verified by the page's changes plus a before/after pixel
    comparison around the point.
  * Tests: 14 unit, 7 integration and 1 end-to-end test (a canvas that only
    repaints).
* ✅ **4.3 Embedded frames**: snapshots read every frame whose site the
  user granted and the policy allows, up to 3 deep and 10 frames.
  * Elements get refs like `f5:e3`, and actions are routed to their frame.
    A frame that navigated refuses its old refs, and both the page's and the
    frame's sites must pass the domain rules.
  * Frames are tied to their `<iframe>` by a token handshake that fails
    closed.
  * Unread frames, same-origin included, are blacked out in screenshots.
  * The panel offers access to frames from sites the user hasn't allowed.
  * Tests: 13 unit, 7 integration, 4 end-to-end on three origins.
* ✅ **4.4 Visual checks**: `step_done` and `evaluate_condition` can cite
  the screenshot attached to the same decision (`from_screenshot`).
  * Such claims are logged as the model's judgement, with a "Visual check"
    badge, never as a page verification.
  * They can only stand in for an action whose change the page did not
    show, never for one that failed.
  * Point clicks now count as actions with side effects.
  * The panel shows the last screenshot sent for a task. It is kept in
    memory only and dropped when screenshot sharing is turned off.
  * Tests: 3 unit, 5 integration, 1 end-to-end.
* Deferred: CDP (see VISION.md §1). The local OCR engine was delivered
  in #3 (Tesseract.js, below).

Delivered (#17; wired into `click_at` by #3, below): `src/vision/screenshotFrame.ts`
reads the image size from the PNG/JPEG header (`ScreenshotController` now
records it with the tab id), derives one image-to-CSS scale that both axes and
`devicePixelRatio` must agree on, refuses stale frames (age over 15 s, other
tab, other document or URL, zoom, resize, scroll) with a retryable
`STALE_REF`, and maps points without clamping (outside points are refused).
Any coordinate action must still pass the normal policy and approval checks.

Delivered (#3): `src/vision/visualTarget.ts`
resolves OCR or vision candidates DOM-first. A unique element named like the
query is used by ref; otherwise the screenshot is used only with screenshot
consent, a matching capture and a fresh frame, and the element under the
target is used by ref. Near ties, overlapping unrelated elements, masked
areas, disabled targets and stale captures are refused; a point (`clickAt`,
still approved) is built only when no element is there and the caller allows
it. The agent's `click_at` goes through it: an element under the point is
clicked by ref, and only a point on no element (or on a canvas, image or video)
stays a `clickAt`. `look_at_page` now enforces #15's origin-bound screenshot
consent and redacts the raw capture through `prepareScreenshotTransfer` before
annotating it. See [VISION-CONTRACTS.md](VISION-CONTRACTS.md).

Delivered (#3, owner decision 2026-12-19): local OCR with **Tesseract.js**,
bundled in the package (worker, WASM core, English data; no CDN), run in an
offscreen document, behind a separate local-only consent
(`privacy.allowLocalOcr`, off by default). The agent's `click_text` finds text
drawn in canvases or images on the look_at_page capture, with sensitive fields
blacked out first; OCR candidates go through `resolveVisualTarget`. The CSP
adds only `'wasm-unsafe-eval'`; the `offscreen` permission is justified in
CHROME-WEB-STORE.md. See [VISION.md §9](VISION.md#9-local-ocr-with-tesseractjs-3).
Calibrated (#136): OCR thresholds, label matching and low-density enlargement
measured on a fixed synthetic corpus checked into tests, with no wrong target
through the resolver ([OCR-CALIBRATION.md](OCR-CALIBRATION.md)); languages
other than English stay unbundled ([ADR-015](ARCHITECTURE-DECISIONS.md#adr-015--local-ocr-language-data), proposed).
Open: validation on real sites (not live-certified).

## Milestone 5 — Advanced workflows ✅

#4 closed on 2026-12-19 (PR #121); 5.1–5.4 are implemented with unit, integration and Chromium E2E tests.

Design: [WORKFLOWS.md](WORKFLOWS.md).

* ✅ **5.1 Engine** (`WorkflowRunner`): runs a pinned definition version in
  one tab.
  * Action steps fill in their inputs and go through the browser controller
    (policy, approvals, verification, audit) without the model.
  * Agent steps and `if` conditions are handed to the agent as one-step
    tasks, held to the run's tab and the workflow's allowed sites.
  * `forEach` loops over list inputs; `pauseForUser` waits for the person.
  * Every step records its intent before it runs and its outcome after.
    Completed steps never run again.
  * A step that may or may not have happened pauses the run until a person
    marks it done, repeats it or stops the run.
  * Restart recovery, export, and `wf*` routes.
  * Tests: 9 unit, 17 integration, 2 end-to-end.
* ✅ **5.4 Budgets and permission profiles**: per-workflow `budget`
  (`maxActions`, `maxPages`, `maxMinutes`), checked before each step's intent
  so a limit never leaves a step half-done; per-domain `domainProfiles`
  (`read_only`, `approve_changes`) applied by the security policy
  (`classifyAction`) to every action of the run, its agent steps included.
  Profiles only tighten the global policy.
* ✅ **5.2 Workflows page** (side panel, first version, PR #92): library, JSON publish with every
  validation problem shown, run form from the parameters, run list and view
  with budget use, steps and log, the uncertain-step decisions, pause,
  resume, stop, export and delete.
* ✅ **5.3 Authoring**: save a finished agent task as a draft workflow
  (its successful actions with role/name targets instead of refs; typed
  values become parameters; never published automatically), a JSON editor
  with validation and four built-in examples. Agent steps get what is left
  of the workflow's action and page budget as their own limits. A form
  editor (metadata, parameters, sites, budget, profiles and every step kind,
  with add, remove and keyboard reorder) shares one definition with a JSON
  tab, keeps unknown fields read-only, and shows the publish validator's
  problems inline; drafts and examples open in it.

* Workflow definitions (id, inputs, steps, conditions, retry rules, checkpoints,
  completion criteria), template library, editor.
* Multi-tab orchestration, per-domain permission profiles, configurable
  autonomy budgets (max actions, max pages, time limits).
  * ✅ Partial (#20): per-task tab ownership (start tab + opened tabs; other
    tabs refused, tab list filtered, no sharing with unfinished tasks), a
    `close_tab` tool, and per-task budgets for actions, model calls, running
    minutes and open tabs (Settings → Agent limits). Per-domain permission
    profiles, page-count budgets and workflow-level budgets were delivered
    later in 5.4 (#4, PR #92; #18 and #19 closed). See [SECURITY.md](SECURITY.md#tab-ownership-and-execution-budgets-20).
* Workflow run history and export.

Delivered before the engine:
* #18 — `src/workflows/schema.ts` validates definitions strictly (unknown
  fields, every action type, template scope, `allowedDomains` against literal
  URLs, no snapshot refs or tab ids, depth/size limits; only idempotent action
  steps may retry, never on approval, policy, consent or permission outcomes).
  `WorkflowDefinitionRepository` stores immutable `(id, version)` records in
  the `workflows` store, with monotonic versions and re-validation on read.
* #19 — `src/workflows/checkpoints.ts` and `WorkflowRunRepository` persist a
  run and its append-only step checkpoints (intent before the side effect,
  outcome after) in the `checkpoints` store, atomically. `WorkflowRunLedger.reconcileAll`
  pauses interrupted runs; an interrupted idempotent step is repeated on
  resume, a non-idempotent one becomes `uncertain` and blocks resume until a
  person marks it done, repeats it or stops the run. Completed steps never run
  again. The engine calls `reconcileAll` at worker start (5.1).

## Milestone 6 — Multi-model research orchestration (complete)

API-first design: a coordinator model hands research questions to researcher
models through their official APIs, or through a manual relay via the
configured conversation URL. Design, data model, limitations and phases are in
[RESEARCH.md](RESEARCH.md).

* ✅ **6.1 Session registry**: CRUD for research sessions (platform, role,
  transport, conversation URL, API base URL and model). Platform catalogue for
  ChatGPT, Gemini, Perplexity, Grok, DeepSeek and custom endpoints. URL
  validation per platform. Per-origin consent, required before an API
  session is enabled. API keys stored separately and never sent to the UI.
  At most one enabled coordinator. Connection test. UI in Settings → Research
  sessions. Tests: 14 unit tests and 1 end-to-end test.
* ✅ **6.2 Storage and delegation parser**: IndexedDB schema v3 with the
  research stores, a repository with cascade delete, draft project creation
  with session checks, and a parser for the coordinator's JSON that never
  truncates or acts on extra fields. Tests: 13 parser tests, 10 storage
  tests (including the v2 → v3 upgrade) and 1 end-to-end test.
* ✅ **6.3 Adapters and dispatch**: an API adapter with strict outcome
  classification (timeouts and dropped connections are uncertain and never
  retried; only 429/503 are retried), Perplexity citations, a manual-relay
  adapter, per-session pacing, and a dispatcher that saves "sending" before
  each request, marks interrupted sends uncertain after a restart, and
  re-sends an uncertain prompt only when the user confirms. Tests: 20
  adapter/gate tests and 13 dispatcher tests.
* ✅ **6.4 Research rounds**: an orchestrator that runs coordinator turns
  (as assignments, so they get the same uncertain/no-blind-resend handling),
  waits for approval (with skip and reword) unless automatic sending is on,
  collects answers, hands them back in untrusted blocks, corrects an unusable
  coordinator reply once, demands the report after the last round, and
  saves the report. Includes stop, recovery after a restart, and routes for
  every user action. Tests: 10 orchestrator tests and 1 end-to-end round
  against the mock model server.
* ✅ **6.5 Pause, budget and usage**: pause and resume (requests in flight
  finish; queued ones are held), a per-project usage tally (requests and
  reported tokens per session), a budget (default 60 API requests, optional
  token cap) checked before every send and raisable mid-project, and a delete
  that waits for requests in flight to finish. Tests: 3 usage tests, 7
  orchestrator tests and 1 end-to-end test.
* ✅ **6.7 Research page**: a Research tab with a project list, a
  new-project form (which shows where the data will be sent), and a project
  view with controls, budget and usage, round approval (skip and reword),
  assignment cards (copy the prompt for manual relay, paste an answer, send
  again with a confirmation, skip, stop waiting), and the report with Copy
  and Download .md. Tests: 1 relay-text test and 1 end-to-end test that
  drives the page.
* ✅ **6.6 Report**: the saved report now holds the coordinator's summary,
  a numbered source list (platform citations and links in answers, with who
  gave each), and the full research log by round, with every model text
  quoted and nothing shortened. A research log can be downloaded for any
  project. The Research page shows the report through a safe Markdown
  renderer (React elements only, http(s) links with their real host, no
  images or HTML), with a Plain text toggle. Tests: 8 unit tests, plus
  updated orchestrator and end-to-end checks.
* ✅ **6.8 Publication**: "Publish to Google Drive" with the `drive.file`
  scope. A confirmation names the account, file, folder, format and size;
  the upload is one request, never repeated, and checked by reading the file
  back. An unclear result is held as "Result unknown" until the user checks
  Drive for the upload's key. Every upload and check is audited. Tests: 14
  integration tests and an end-to-end publish against a mock Drive.
* Report: [MILESTONE-6-REPORT.md](MILESTONE-6-REPORT.md).

## Milestone 7 — Continuous ChatGPT-coordinated research loop (initial implementation; live validation outstanding)

A ChatGPT conversation coordinates; the extension types assignments into
fixed Perplexity and Gemini conversations, verifies each published document
through the Drive API (read-only scopes) and sends `Next` only when both are
verified. This adds browser automation of chat sites, which Milestone 6
avoided; the risks and safeguards are in [RESEARCH-LOOP.md](RESEARCH-LOOP.md).

* ✅ **7.1 Initialisation**: IndexedDB v4 stores, conversation identity per
  platform, one-time setup message, `research_config` parsing, user
  confirmation of coordinator-proposed URLs and folder.
* ✅ **7.2 Delegation protocol**: `research_delegation` JSON with a text
  fallback, strict validation (agents, URLs, folder, ids, rounds, limits),
  one automatic correction.
* ✅ **7.3 Chat pages**: inspect, type (verified) and send (confirmed) for
  ChatGPT, Perplexity and Gemini, with login, CAPTCHA and rate-limit
  detection. Selectors isolated in one profile file.
* ✅ **7.4 Dispatch and monitoring**: write-ahead turns with markers,
  parallel agents, reply completion detection.
* ✅ **7.5 Drive verification**: `drive.metadata.readonly` (optional
  `drive.readonly`), folder, date, name, claim and size checks.
* ✅ **7.6 Barrier and rounds**: `Next` only after every document of the
  round is verified; completion; optional manual `Next`.
* ✅ **7.7 Dashboard**: side panel → Loop.
* ✅ **7.8 Failures and recovery**: scenarios A–I, restart recovery,
  end-to-end demonstration against local mock chat pages and Drive.
* Report: [MILESTONE-7-REPORT.md](MILESTONE-7-REPORT.md).

The initial two-researcher loop does not complete the expanded M7 acceptance contract; see #28–#44 and [research orchestration specification](RESEARCH-ORCHESTRATION.md).

## Technical risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| Service-worker termination mid-task | High | Checkpoint every step; keep-alive via open port; idempotency-aware resume |
| Sites ignoring synthetic events | Medium | Verification detects "no change"; CDP fallback (M4) |
| LLM picks wrong element / hallucinates success | High | Refs from snapshots only, ambiguity refusal, verifier-backed summaries |
| Prompt injection from page content | High | Content delimited as data; policy enforced outside the model; sensitive actions need approval |
| Google OAuth client tied to extension ID | Medium | Pinned dev key; documented setup |
| Large DOMs blow model context | High | Compact snapshots: interactive elements only, viewport-first, text truncated |
| Chrome API changes (side panel, MV3) | Low | Thin wrappers around chrome.* APIs |


## Current release gates and successor milestones

Historical completion markers above refer to milestone implementation and reported tests, not current independent certification. M6 real-service verification is outstanding. Issue state on 2026-12-19 (main `f41a3fa`): #3, #4, #6, #7, #8, #9, #10 and #11 are closed with mock/fixture evidence; #5 and the expanded M7 issues (#28–#38, #42, #44, #46, #66) are open. Closed does not mean live-certified: see [component inventory](COMPONENT-INVENTORY.md) and [backlog reconciliation](BACKLOG-RECONCILIATION.md).

| Milestone | Scope and dependencies | Acceptance and security gate | Issues |
|---|---|---|---|
| M4 | Vision/OCR; existing screenshot and locator contracts | Consent, redaction, freshness, ambiguity refusal, coordinate verification; unit and Chromium tests | #3, #15–#17 |
| M5 | Versioned workflows; existing agent and storage | Validated definitions, bounded loops, tab ownership, durable checkpoints, uncertain-write reconciliation | #4, #18–#20 |
| M6-HARDEN | Existing research and Google integrations | Real-service smoke evidence, context overflow handling, timeout configuration, source provenance and safe publication. Merged slices: opt-in smoke matrix harness, provider/OAuth error classification and sanitized evidence (#5, PR #85; real-service runs still outstanding); separate request timeout, round deadline and context budget with explicit overflow and restart reconciliation (#6, PR #93; follow-up for paused time, editable deadline and `chrome.alarms` wake-up in PR #103); source provenance, safe URL policy, project search and archive (#7, PR #91, with Sources/search/archive E2E); source checks with approval (#7, PR #114); oversize reports split into linked Drive parts (#7, PR #116). Open: real-service certification (#5). Token-based context budget: #133 (per-provider local estimate, characters as the fallback; in review) | #5–#7 |
| M7 | Extend M6; M6 hardening first; M5 for generalized scheduling | Required researcher barrier (implemented, #21), stable IDs, current-round report identity on Drive (implemented, #22), no premature advance or blind resend; researcher deliverables and real-service checks open; API/manual context replay implemented (#23), browser coordinator rollover remains open (#31). #8 closed (PR #100, #123, #124); the expanded contract is tracked in #28–#38, #42, #44, #66 | #8, #21–#23, #28–#44, #66 |
| M8 | Extend agent recovery; provider and security gates | Deterministic failure taxonomy, local provider evaluation, bounded recovery, user escalation and regression tests. Implemented with synthetic tests ([RECOVERY.md](RECOVERY.md)); live Ollama/llama.cpp validation outstanding (#9 closed; no open issue, proposed in [backlog reconciliation](BACKLOG-RECONCILIATION.md)) | #9 |
| M9 | Durable memory; storage and recovery contracts | Provenance, verified vs hypothetical records, retention, deletion, isolation and migration tests; local record store, trust rule, opt-in `memory.enabled` setting (default off), per-site project scope, hypothesis writes from completed tasks, user verification, verified-only agent context, purge at worker start and Settings → Memory review/export/delete implemented ([memory](MEMORY.md)); explicit project choice and import open (#10 closed; no open issue, proposed in [backlog reconciliation](BACKLOG-RECONCILIATION.md)) | #10 |
| M10 | Specialized orchestration; M5/M7/M8/M9 | Approved architecture, shared state, budgets, conflict handling, evaluation and fault-injection tests before rollout. Accepted design (ADR-014) and contracts in `src/agent/multi/`, wired into the runtime behind the experimental `agent.delegation.enabled` setting (off by default), with a side panel tree and fault-injection and E2E suites (all rollout gates done, mock providers only): [MULTI-AGENT-ORCHESTRATION.md](MULTI-AGENT-ORCHESTRATION.md) | #11 |

Cross-cutting gates: governance #2, CI #12, security #13 and #24–#27, spreadsheet safety #14. Each milestone requires a linked implementation inventory, acceptance evidence, exact test results, documentation and handoff. No milestone may be closed on roadmap text alone.
